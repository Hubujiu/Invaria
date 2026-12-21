"""Filter only explicit, attached Rust cfg attributes for the current build.

Tree-sitter determines attachment and byte ranges. cfg-expr checks predicates.
Anything outside the closed subset stays in the tree for normal review.
"""

import re
from dataclasses import dataclass
from syntax import first, field, text, walk


SCOPE = {'source_file', 'declaration_list', 'block'}
TARGET = {
    'const_item',
    'enum_item',
    'expression_statement',
    'foreign_mod_item',
    'function_item',
    'function_signature_item',
    'impl_item',
    'let_declaration',
    'macro_definition',
    'macro_invocation',
    'mod_item',
    'static_item',
    'struct_item',
    'trait_item',
    'type_item',
    'use_declaration',
}


@dataclass
class Directive:
    guard: tuple
    predicate: str | None = None
    # A byte range in the original attribute. Materialize it only if
    # all its enclosing cfg_attr guards match.
    # Its contents still need to pass the ordinary Rust attribute checks.
    keep: tuple | None = None
    advisory: bool = False

    def queries(self):
        yield from self.guard
        if self.predicate:
            yield self.predicate

    def select(self, values):
        for expr in self.guard:
            if values[expr] == '0':
                return 'erase'
            if values[expr] != '1':
                return 'unknown'
        if self.predicate:
            return {'0': 'skip', '1': 'erase'}.get(values[self.predicate], 'unknown')
        return 'expose'


def directives(name, args, item, guard=()):
    if not args or args.children[0].type != '(' or args.children[-1].type != ')':
        return
    if name == 'cfg':
        return [Directive(guard, predicate='cfg' + text(args))]
    if len(guard) >= 8:
        return
    # Only direct children delimit attributes. Nested commas in predicates,
    # derives and quoted names belong to the Rust token tree.
    parts = [x for x in args.children[1:-1] if 'comment' not in x.type]
    if parts and parts[-1].type == ',':
        parts.pop()
    commas = [i for i, x in enumerate(parts) if x.type == ',']
    if not commas or len(commas) > 16 or commas[0] == 0:
        return
    i = commas[0]
    start = parts[0].start_byte - args.start_byte
    end = parts[i - 1].end_byte - args.start_byte
    guard += ('cfg(' + args.text[start:end].decode() + ')',)
    terms = []
    for left, right in zip(commas, commas[1:] + [len(parts)], strict=True):
        body = parts[left + 1 : right]
        if not body or not (key := text(body[0])).isidentifier():
            return
        group = len(body) == 2 and body[1].type == 'token_tree'
        if key in ('cfg', 'cfg_attr'):
            nested = directives(key, body[1], item, guard) if group else None
            if not nested:
                return
            terms.extend(nested)
        elif (
            len(body) == 1
            or group
            or (len(body) == 3 and body[1].type == '=' and body[2].type == 'string_literal')
        ):
            # Erasing an advisory attribute never changes symbol identity
            # or linkage. Preserve the physical bytes of anything else.
            advisory = (
                key in ('allow', 'warn', 'deny', 'forbid', 'expect', 'deprecated', 'must_use', 'doc')
                or item in ('function_item', 'function_signature_item')
                and key in ('inline', 'cold', 'track_caller')
            )
            terms.append(Directive(guard, keep=(body[0].start_byte, body[-1].end_byte), advisory=advisory))
        else:
            return
        if len(terms) > 16:
            return
    return terms


def conditions(attached, item):
    terms = []
    for node in attached:
        attr = first(node, 'attribute')
        if not attr or not attr.named_children:
            return
        name = text(attr.named_children[0])
        if name not in ('cfg', 'cfg_attr'):
            continue
        args = field(attr, 'arguments')
        if not args or args.end_byte - args.start_byte > 4096 or len(attr.named_children) != 2:
            return
        payload = directives(name, args, item)
        if not payload:
            return
        terms.extend((node, term) for term in payload)
    return terms


def groups(root):
    for body in walk(root):
        if body.type not in SCOPE:
            continue
        attached = []
        for item in body.named_children:
            if item.type == 'attribute_item':
                attached.append(item)
            elif 'comment' not in item.type and attached:
                # A conditional out-of-line module requires a crate loader.
                if item.type in TARGET and (item.type != 'mod_item' or field(item, 'body')):
                    terms = conditions(attached, item.type)
                    if terms:
                        yield attached[0].start_byte, item.end_byte, terms
                attached = []


def select(g, roots, parser, profile, run):
    target = profile.get('target')
    if 'features' not in profile and 'test' not in profile and not target:
        return {}
    flags = dict(profile.get('features', {}))
    if 'test' in profile:
        flags['@test'] = profile['test']
    settings = '\n'.join(k + '=' + str(int(v)) for k, v in sorted(flags.items()))
    if target:
        settings += '\n@target=' + target
    blocks = {}
    unique = {}
    for file, root in roots.items():
        for start, end, terms in groups(root):
            blocks.setdefault(file, []).append((start, end, terms))
            for _, term in terms:
                for expression in term.queries():
                    if len(unique) >= 512 and expression not in unique:
                        g.problem(g.loc(file, start), 'Rust cfg expression budget exceeded')
                        return {}
                    unique[expression] = None
    if not unique and not target:
        return {}
    rows = [(expr, settings, 3) for expr in unique]
    if target:
        # Never treat an invalid triple as a platform where all predicates
        # are false. Check even when this crate has no conditional attributes.
        rows.insert(0, ('cfg(all())', settings, 3))
    results = run(rows, 0)
    if target and results.pop(0) != '1':
        g.problem(g.loc(min(g.sources), 0), 'Unsupported Rust target ' + target)
        return {}
    flags = dict(zip(unique, results, strict=True))
    prepared = {}
    for file, plans in blocks.items():
        data = bytearray(g.sources[file])

        def mask(begin, end):
            data[begin:end] = re.sub(rb'[^\r\n]', b' ', data[begin:end])

        # An inactive outer item also masks its nested attributes and macro
        # definitions. The skip witness must identify the outer item only.
        covered = 0
        skipped = []
        for start, end, terms in sorted(plans, key=lambda p: p[0]):
            if start < covered:
                continue
            actions = [term.select(flags) for _, term in terms]
            if 'unknown' in actions:
                continue
            if 'skip' in actions:
                mask(start, end)
                covered = end
                skipped.append(g.loc(file, start, end))
            else:
                keep = {node: [] for node, _ in terms}
                for (node, term), action in zip(terms, actions, strict=True):
                    if action == 'expose' and not term.advisory:
                        keep[node].append(term.keep)
                # Multiple remaining attributes would require synthesizing
                # delimiters and shifting spans. Keep the original unresolved.
                if any(len(ranges) > 1 for ranges in keep.values()):
                    continue
                for node, ranges in keep.items():
                    if ranges:
                        # Keep both original brackets and the payload bytes.
                        # Padding preserves physical positions after reparsing.
                        attr = first(node, 'attribute')
                        left, right = ranges[0]
                        mask(attr.start_byte, left)
                        mask(right, attr.end_byte)
                    else:
                        mask(node.start_byte, node.end_byte)
        body = bytes(data)
        filtered = parser.parse(body)
        if filtered.root_node.has_error:
            g.problem(g.loc(file, 0), 'Rust cfg selection could not be parsed')
            continue
        roots[file] = filtered.root_node
        prepared[file] = body
        if skipped:
            g.data.setdefault('skipped', [])
            for site in skipped:
                g.add('skipped', site, unit=file, reason='rust-cfg')
    return prepared
