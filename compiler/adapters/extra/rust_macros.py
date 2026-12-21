"""Expand proven Rust macro_rules with rust-analyzer, retaining physical spans."""

from bisect import bisect_right
from collections import Counter
from dataclasses import dataclass
import json
import os
from pathlib import Path
import subprocess

from syntax import field, first, text, walk
from rust_cfg import select
from rust_items import ITEMS, at_module, generated_items, local_types
from rust_names import driver_imports, param_macros, uses

HERE = Path(__file__).resolve().parent / 'mbe'
# Only standard macros which do not introduce project bindings. Their actual
# arguments are still visited by the Rust adapter, never treated as inert text.
STANDARD = frozenset(
    'assert assert_eq assert_ne debug_assert debug_assert_eq debug_assert_ne '
    'panic unreachable todo unimplemented format format_args print println '
    'eprint eprintln write writeln dbg vec matches concat stringify line column file '
    'module_path cfg option_env env compile_error'.split()
)
# Parse executable arguments with rust-analyzer's expression matcher. Do not
# emulate printing, collection allocation or the expansion of a built-in.
# The tuple/block carries only the expression subtrees into the ordinary walk.
ARGUMENTS = '($($v:expr),+ $(,)?) => { ($($v,)*) };'
BUILTINS = dict.fromkeys(
    'assert assert_eq assert_ne format format_args print println eprint eprintln panic unreachable '
    'write writeln todo unimplemented'.split(),
    ARGUMENTS,
)
BUILTINS['dbg'] = '($v:expr $(,)?) => { $v }; ' + ARGUMENTS
BUILTINS['vec'] = '($v:expr; $n:expr) => { ($v, $n) }; ' + ARGUMENTS
PARAMS = {'params': ARGUMENTS,
          'named_params': '($($k:literal : $v:expr),+ $(,)?) => { ($($v,)*) };'}


def executable_arguments(node):
    for group in walk(node):
        if group.type != 'token_tree':
            continue
        children = [c for c in group.children if 'comment' not in c.type]
        for i in range(1, len(children) - 1):
            if children[i].type != 'token_tree':
                continue
            before = children[i - 1].type
            if before == '!' and i > 1 and children[i - 2].type == 'identifier':
                return True
            # A turbofish ends in > or >>, as in stmt.execute::<()>(()).
            if before in ('identifier', 'token_tree', '>', '>>') and children[i].text.startswith((b'(', b'[')):
                return True
    return False


def macro_shadows(root):
    # A bare standard name can denote an imported project/plugin macro.
    result = set()
    for n in walk(root):
        if n.type == 'use_declaration' and field(n, 'argument'):
            for path, key in uses(field(n, 'argument')):
                if not path or path[0] not in ('std', 'core', 'alloc') or path[-1] != key:
                    if key == '*':
                        result.update(STANDARD)
                    elif key in STANDARD:
                        result.add(key)
    return result


# Closed lists of inert compiler attributes and built-in derives. Procedural
# macros are never loaded. In particular, an attribute on an expression or
# impl can change the body as easily as an attribute on a function can.
INERT = frozenset(
    'allow warn deny expect forbid deprecated must_use doc inline cold naked '
    'repr non_exhaustive track_caller no_mangle link link_name link_section '
    'export_name used no_std no_main crate_name crate_type recursion_limit type_length_limit panic_handler '
    'test ignore should_panic automatically_derived default target_feature'.split()
)
DERIVES = frozenset('Clone Copy Debug Default Eq Hash Ord PartialEq PartialOrd'.split())


def review_attribute(node):
    attr = first(node, 'attribute')
    if not attr or not attr.named_child_count:
        return 'Unrecognized Rust attribute'
    name = text(attr.named_children[0])
    if name in INERT:
        return None
    args = field(attr, 'arguments')
    if args:
        items = [x for x in args.named_children if 'comment' not in x.type]
        if name == 'unsafe' and items and text(items[0]) in ('no_mangle', 'export_name', 'link_section'):
            return None
        if (
            name == 'derive'
            and all(text(x) in DERIVES for x in items)
            and not any(x.type == '::' for x in args.children)
        ):
            return None
    if name in ('cfg', 'cfg_attr'):
        return 'Conditional Rust attribute ' + name
    return 'Rust attribute or derive requires review: ' + name


def standard_macro(node):
    name = text(field(node, 'macro'))
    if name in STANDARD:
        # A nested invocation that was not expanded must remain reviewable.
        # stringify! turns its entire input into text without evaluation.
        return name == 'stringify' or not executable_arguments(node)
    if name in ('include_bytes', 'include_str'):
        # A literal data inclusion cannot introduce Rust syntax. Never open
        # the file. include! and nested token trees always require review.
        args = first(node, 'token_tree')
        values = [x for x in args.named_children if 'comment' not in x.type] if args else []
        return len(values) == 1 and values[0].type in ('string_literal', 'raw_string_literal')
    return False


@dataclass
class Definition:
    rules: str
    start: int
    origin: dict
    end: int
    builtin: bool = False


@dataclass
class Edit:
    start: int
    end: int
    delta: int
    call: int
    stop: int
    detail: str
    origin: dict
    offsets: list
    source: list
    builtin: bool
    items: bool


class SourceMap:
    def __init__(self, graph, file):
        self.graph, self.file = graph, file
        self.layers = []

    def lookup(self, pos):
        for starts, changes in reversed(self.layers):
            i = bisect_right(starts, pos) - 1
            if i < 0:
                continue
            e = changes[i]
            if pos < e.end:
                index = max(0, bisect_right(e.offsets, pos) - 1)
                return e, e.source[index]
            pos -= e.delta
        return None, (self.file, pos, 1, None)

    def binding_context(self, pos):
        # A substitution keeps the caller's lexical context, including
        # through nested invocations. A local from the template is private
        # to this expansion. This marker never leaves the analysis process.
        return self.lookup(pos)[1][3]

    def invocation_key(self, pos):
        # Tree-sitter byte offsets move after a neighbouring expansion.
        # Physical token identity stays stable across those reparses.
        outer, token = self.lookup(pos)
        return self.file, outer.call if outer else None, token

    def loc(self, start, end=None):
        item, (spelling, raw, occurrence, _) = self.lookup(start)
        if item:
            site = self.graph.loc(self.file, item.call, item.stop)
            site['proof'] = dict(
                kind='macro', detail=item.detail, origin=item.origin, spelling=self.graph.loc(spelling, raw)
            )
            if occurrence > 1:
                site['proof']['occurrence'] = occurrence
            return site
        last = None
        if end is not None and end > start:
            other, (_, offset, _, _) = self.lookup(end - 1)
            last = other.stop if other else offset + 1
        return self.graph.loc(self.file, raw, last)

    def apply(self, body, calls, results):
        # Split at rust-analyzer's token boundaries. Its lossless syntax tree
        # intentionally omits trivia, so concatenating it would turn 'let x'
        # into the distinct identifier 'letx'. Joint punctuation remains joint.
        cursor, out, edits = 0, bytearray(), []
        occurrences = Counter()
        for (node, args, definition, name), result in zip(calls, results, strict=True):
            out.extend(body[cursor : node.start_byte])
            begin = len(out)
            cursor = node.end_byte
            outer, (_, raw, _, _) = self.lookup(node.start_byte)
            private = len(self.layers), node.start_byte
            origin = outer.origin if outer and not outer.builtin else definition.origin
            call = outer.call if outer else raw
            stop = outer.stop if outer else node.end_byte - (node.start_byte - raw)
            chain = (outer.detail + ' → ' if outer else '') + name + '!'
            indices, source = [], []
            mapping, stream = result.split('\n', 1)
            stream = stream.encode()
            offset = 0
            for block in mapping.split(';'):
                if not block:
                    continue
                end, kind, local = map(int, block.split(','))
                if end <= offset or end > len(stream):
                    raise ValueError('Invalid rust-analyzer token extent')
                context = private
                if kind == 0 and definition.builtin:
                    # No physical source exists for the grouping punctuation.
                    spelling, physical = self.file, call
                elif kind == 0:
                    spelling = definition.origin['file']
                    physical = definition.start + local
                else:
                    _, (spelling, physical, _, context) = self.lookup(args.start_byte + local)
                if physical > len(self.graph.sources[spelling]):
                    raise ValueError('Rust macro source offset out of bounds')
                token = stream[offset:end]
                if token == b'$crate' and kind == 0:
                    token = b'crate'
                occurrences[call, spelling, physical] += 1
                indices.append(len(out))
                source.append((spelling, physical, occurrences[call, spelling, physical], context))
                out.extend(token + b' ')
                offset = end
            if offset != len(stream):
                raise ValueError('Incomplete rust-analyzer source map')
            edits.append(
                Edit(
                    begin,
                    len(out),
                    len(out) - cursor,
                    call,
                    stop,
                    chain,
                    origin,
                    indices,
                    source,
                    definition.builtin and (not outer or outer.builtin),
                    node.parent.type == 'source_file',
                )
            )
        out.extend(body[cursor:])
        self.layers.append(([e.start for e in edits], edits))
        return bytes(out)


def run(rows, mode):
    payload = json.dumps([(decl, args, op | mode) for decl, args, op in rows])
    if len(payload) > 8 * 1024 * 1024:
        return [None] * len(rows)
    node = os.getenv('INVARIA_NODE', 'node')
    try:
        run = subprocess.run(
            [node, '--no-addons', '--max-old-space-size=128', str(HERE / 'expand.mjs')],
            input=payload.encode(),
            capture_output=True,
            timeout=10,
            check=True,
        )
    except subprocess.TimeoutExpired as e:
        raise RuntimeError('Rust macro expansion timed out') from e
    except subprocess.CalledProcessError as e:
        if b'Rust macro engine checksum mismatch' in e.stderr:
            raise RuntimeError('Rust macro engine checksum mismatch') from None
        raise RuntimeError('Rust macro expansion failed') from None
    result = json.loads(run.stdout)
    if len(result) != len(rows):
        raise ValueError('Incomplete Rust macro expansion')
    return result


def inside_function(node):
    while node:
        if node.type == 'function_item':
            return True
        node = node.parent
    return False


def attributes(item):
    prev = item.prev_named_sibling
    while prev and (prev.type == 'attribute_item' or 'comment' in prev.type):
        if prev.type == 'attribute_item':
            yield prev
        prev = prev.prev_named_sibling


def module_invocation(n):
    # Consume the call's semicolon as part of a module item. Leaving it
    # after an expanded function would change the parse at the next item.
    item = n.parent if n.parent.type == 'expression_statement' else n
    if item.parent.type == 'source_file' and not any(attributes(item)):
        return item


def crate_members(roots):
    """Only a single, explicit module tree proves a common crate.

    Follow plain out-of-line mod declarations using Rust's two conventional
    paths. Never open Cargo.toml, run build.rs, or resolve a host path.
    """
    pending = [(f, 'src') for f in ('src/lib.rs', 'src/main.rs') if f in roots]
    if len(pending) != 1:
        return set()
    found = set()
    while pending:
        file, directory = pending.pop()
        found.add(file)
        modules = [m for m in roots[file].named_children if m.type == 'mod_item']
        counts = Counter(text(field(m, 'name')) for m in modules)
        for item in modules:
            name = text(field(item, 'name'))
            if not name.isidentifier() or counts[name] != 1 or field(item, 'body') or any(attributes(item)):
                continue
            stem = directory + '/' + name
            files = [f for f in (stem + '.rs', stem + '/mod.rs') if f in roots]
            if len(files) == 1:
                pending.append((files[0], stem))
    return found


def exported_name(node):
    path = field(node, 'macro')
    if path and path.type == 'scoped_identifier' and text(field(path, 'path')) == 'crate':
        return text(field(path, 'name'))


def crate_imports(g, roots, members, exports, definitions):
    # Only ordinary file-level crate::NAME paths can close the macro
    # namespace. Treat shadowing, re-exports and scoped aliases as open.
    result = {}
    for file in sorted(members):
        root = roots[file]
        aliases, counts = {}, Counter()
        for node in walk(root):
            if node.type != 'use_declaration' or not field(node, 'argument'):
                continue
            for path, key in uses(field(node, 'argument')):
                counts[key] += 1
                if (
                    len(path) == 2
                    and path[0] == 'crate'
                    and exports.get(path[1])
                    and key != '_'
                    and node.parent == root
                    and not first(node, 'visibility_modifier')
                    and not any(attributes(node))
                ):
                    aliases[key] = (path[1], node)
        for name, (export, node) in aliases.items():
            if counts[name] != 1 or counts['*'] or name in definitions.get(file, {}):
                g.problem(g.loc(file, node.start_byte), 'Ambiguous Rust macro import ' + name)
            else:
                result.setdefault(file, {})[name] = export
    return result


def expand(g, roots, parser):
    profile = json.loads(os.getenv('INVARIA_PROFILE', '{}'))
    edition = profile.get('edition', '2021')
    mode = 4 if edition == '2024' else 0
    digest = (HERE / 'engine.sha256').read_text().split()[0][:16]
    bodies = select(g, roots, parser, profile, run)
    if bodies or profile.get('target'):
        g.data['engine'] += '+cfg-expr@0.18.0:' + digest
    if profile.get('target'):
        g.data['platform'] = profile['target']
    maps, definitions, budget, remaining = {}, {}, 256, 2 * 1024 * 1024
    exports, members, failed, inner = {}, None, set(), {}
    for file, root in list(roots.items()):
        data = None
        for n in walk(root):
            if n.type != 'macro_definition':
                continue
            if data is None:
                data = bytearray(bodies.get(file, g.sources[file]))
                maps[file] = SourceMap(g, file)
                definitions[file] = {}
            where = g.loc(file, n.start_byte, n.end_byte)
            name = text(first(n, 'identifier'))
            attrs = list(attributes(n))
            attribute = first(attrs[0], 'attribute') if len(attrs) == 1 else None
            local = text(attribute) == 'macro_export(local_inner_macros)'
            exported = local or text(attribute) == 'macro_export'
            if exported and members is None:
                members = crate_members(roots)
            if (
                n.parent != root
                or not name
                or name in definitions[file]
                or (attrs and not exported)
                or (exported and file not in members)
            ):
                g.problem(where, 'Rust macro definition or exporting crate is ambiguous')
            else:
                opener = next((c for c in n.children if c.type in ('{', '[', '(')), None)
                closing = next((c for c in reversed(n.children) if c.type in ('}', ']', ')')), None)
                if opener and closing and closing.start_byte > opener.end_byte:
                    start = opener.end_byte
                    definition = definitions[file][name] = Definition(
                        g.sources[file][start : closing.start_byte].decode(),
                        start,
                        where,
                        n.end_byte,
                    )
                    if exported:
                        a = attrs[0]
                        data[a.start_byte : a.end_byte] = b' ' * (a.end_byte - a.start_byte)
                        if name in exports:
                            g.problem(where, 'Duplicate Rust macro export ' + name)
                            exports[name] = None
                        else:
                            exports[name] = definition
                            if local:
                                inner.setdefault(file, []).append((definition.start, definition.end))
                else:
                    g.problem(where, 'Incomplete Rust macro definition')
            # Never infer effects from an uncalled macro arm.
            data[n.start_byte : n.end_byte] = b' ' * (n.end_byte - n.start_byte)
        if data is not None:
            bodies[file] = bytes(data)
            roots[file] = parser.parse(bodies[file]).root_node
    scopes = {}
    shadows, builtins = {}, {}
    drivers = driver_imports(roots)
    for file, root in roots.items():
        shadows[file] = macro_shadows(root)
        # rusqlite binds values after evaluating every argument. Use the
        # same expression matcher so nested effects retain physical spans.
        params = param_macros(drivers.get(file, {}))
        builtins[file] = {**BUILTINS, **{k: PARAMS[v] for k, v in params.items()}}
        for n in walk(root):
            if n.type != 'macro_invocation':
                continue
            name = text(field(n, 'macro'))
            if name in builtins[file] and executable_arguments(n):
                if file not in maps:
                    maps[file] = SourceMap(g, file)
                    definitions[file] = {}
                    bodies.setdefault(file, g.sources[file])
                break
    if not maps:
        return g.loc, {}
    g.data['engine'] += '+ra_ap_mbe@0.0.273/' + edition + ':' + digest
    validate = [d for defs in definitions.values() for d in defs.values()]
    if len(validate) > budget:
        g.problem(validate[budget].origin, 'Rust macro definition budget exceeded')
        return g.loc, {}
    if validate:
        for d, result in zip(validate, run([(d.rules, '', 2) for d in validate], mode), strict=True):
            if result is None:
                g.problem(d.origin, 'Invalid or unsupported Rust macro rules')
    imports = {}
    if exports:
        imports = crate_imports(g, roots, members, exports, definitions)
        for file in sorted(members):
            if file not in maps and any(n.type == 'macro_invocation' for n in walk(roots[file])):
                maps[file] = SourceMap(g, file)
                definitions[file] = {}
                bodies.setdefault(file, g.sources[file])
    unmatched = set()
    for depth in range(9):
        by_file, batch = {}, []
        for file, sm in maps.items():
            if file in failed:
                continue
            for n in walk(roots[file]):
                if n.type != 'macro_invocation' or sm.invocation_key(n.start_byte) in unmatched:
                    continue
                outer, (spelling, pos, _, _) = sm.lookup(n.start_byte)
                exported = exported_name(n) if exports and file in members else None
                name = 'crate::' + exported if exported else text(field(n, 'macro'))
                if not exported and field(n, 'macro').type == 'identifier':
                    # local_inner_macros prefixes tokens from the defining
                    # rule with $crate::. Substituted arguments keep the
                    # caller's scope, even through an intermediate expansion.
                    if outer and any(a <= pos < b for a, b in inner.get(spelling, [])):
                        exported = name
                        name = 'crate::' + name
                        if not exports.get(exported):
                            g.problem(sm.loc(n.start_byte), 'Missing Rust inner macro ' + name)
                    elif name in imports.get(file, {}):
                        exported = imports[file][name]
                        name = 'crate::' + exported + (' as ' + name if name != exported else '')
                decl = exports.get(exported) if exported else definitions[file].get(name)
                if (
                    not decl
                    and not exported
                    and name in builtins[file]
                    and name not in shadows[file]
                    and executable_arguments(n)
                    and inside_function(n)
                ):
                    site = sm.loc(n.start_byte, n.end_byte)
                    # The grouping wrapper is attributed to the outer call.
                    # Its captured arguments retain original byte addresses.
                    decl = Definition(
                        builtins[file][name], 0, {k: site[k] for k in ('file', 'line', 'column', 'end')}, 0, True
                    )
                if not decl:
                    continue
                site = sm.loc(n.start_byte, n.end_byte)
                item = module_invocation(n)
                if (not item and not inside_function(n)) or (
                    not exported and decl.end > (outer.call if outer else pos)
                ):
                    g.problem(site, 'Rust macro outside its supported lexical scope')
                    continue
                args = first(n, 'token_tree')
                if not args:
                    g.problem(site, 'Missing Rust macro arguments')
                    continue
                budget -= 1
                if budget < 0 or depth == 8 or remaining < 0:
                    g.problem(site, 'Rust macro expansion budget exceeded')
                    batch = []
                    break
                # syntax_bridge treats a sole delimited subtree as its root.
                # Give it the invocation delimiters too, or m!((x, y)) can
                # incorrectly select the two-argument arm of m!(x, y).
                code = args.text.decode()
                by_file.setdefault(file, []).append((item or n, args, decl, name))
                batch.append(
                    (decl.rules, code, 8 if item else 0 if n.parent.type == 'expression_statement' else 1)
                )
            if budget < 0 or depth == 8 or remaining < 0:
                break
        if not batch:
            break
        output = iter(run(batch, mode))
        for file, calls in by_file.items():
            sm = maps[file]
            results = [next(output) for _ in calls]
            if None in results:
                # Leave failed invocations intact, but never discard confirmed
                # effects from their siblings in the same source file.
                matched = []
                for item, result in zip(calls, results, strict=True):
                    if result is None:
                        n, _, _, name = item
                        unmatched.add(sm.invocation_key(n.start_byte))
                        g.problem(
                            sm.loc(n.start_byte, n.end_byte),
                            'Unmatched or unsupported Rust macro ' + name + '!',
                        )
                    else:
                        matched.append((item, result))
                if not matched:
                    continue
                calls, results = zip(*matched, strict=True)
            remaining -= sum(len(r.encode()) for r in results)
            if remaining < 0:
                g.problem(sm.loc(calls[0][0].start_byte), 'Rust macro output budget exceeded')
                break
            replacement = sm.apply(bodies[file], calls, results)
            invalid, declarations = [], []
            counts = Counter()
            for edit in sm.layers[-1][1]:
                if not edit.items:
                    continue
                if file not in scopes:
                    scopes[file] = local_types(roots[file])
                declared = generated_items(parser, replacement[edit.start : edit.end], scopes[file])
                if not declared:
                    invalid.append(edit)
                    continue
                structs, functions = declared
                declarations.append((edit, structs, functions))
                counts.update(structs | functions)
            # Reject both producers of a conflicting name, regardless of
            # expansion order. No surviving sibling may certify an entry.
            for edit, structs, functions in declarations:
                if any(counts[key] > 1 for key in structs | functions):
                    invalid.append(edit)
                else:
                    _, _, reserved = scopes[file]
                    reserved.update(structs | functions)
            if invalid:
                sanitized = bytearray(replacement)
                for edit in invalid:
                    g.problem(g.loc(file, edit.call, edit.stop), 'Rust item generation requires review')
                    sanitized[edit.start : edit.end] = b' ' * (edit.end - edit.start)
                replacement = bytes(sanitized)
            bodies[file] = replacement
            tree = parser.parse(replacement)
            roots[file] = tree.root_node
            if tree.root_node.has_error:
                g.problem(sm.loc(sm.layers[-1][0][0]), 'Unable to parse expanded Rust macro')
                failed.add(file)
                continue
            generated = []
            for n in walk(tree.root_node):
                if n.type in ITEMS and (edit := sm.lookup(n.start_byte)[0]):
                    if edit.items and at_module(n, tree.root_node):
                        continue
                    g.problem(sm.loc(n.start_byte), 'Rust item generation requires review')
                    generated.append(n)
            if generated:
                # An item whose scope we cannot establish must not become a
                # project definition or silently satisfy an owner's write path.
                clean = bytearray(replacement)
                for n in generated:
                    clean[n.start_byte : n.end_byte] = b' ' * (n.end_byte - n.start_byte)
                bodies[file] = bytes(clean)
                roots[file] = parser.parse(bodies[file]).root_node
        if remaining < 0:
            break

    def loc(file, start, end=None):
        if file in maps:
            return maps[file].loc(start, end)
        return g.loc(file, start, end)

    return loc, imports, maps
