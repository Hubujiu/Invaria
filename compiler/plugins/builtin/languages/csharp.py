"""Bind C# declarations before examining bodies, including partial classes."""
from collections import Counter, defaultdict
from dataclasses import dataclass

from csharp_types import TYPES, UNKNOWN, Context, Shape, last_name, modifiers, owner_name, qualified, type_parameters
from declarations import Unit, ancestors
from graph import cst_fingerprint, structural_digest
from syntax import comment, field, first, header, text, walk


def clean(n):
    # 'this' is not a named node in the C# grammar. Wrappers can still
    # contain a valid expression when named_children is empty.
    while n and (n.type == 'parenthesized_expression' or
                 n.type == 'postfix_unary_expression' and n.children[-1].type == '!'):
        n = next((c for c in n.children if 'comment' not in c.type and c.type not in ('(', ')', '!')), None)
    return n


def initializer(node):
    if node.type == 'property_declaration':
        return field(node, 'value')
    # The grammar exposes this as an unnamed token.
    for i, c in enumerate(node.children):
        if c.type == '=':
            return next((v for v in node.children[i+1:] if 'comment' not in v.type), None)


def parameters(fn):
    params = field(fn, 'parameters')
    if not params:
        return []
    if params.type == 'implicit_parameter':
        return [params]
    return [p for p in params.named_children if p.type == 'parameter']


def arg_name(p):
    return last_name(p if p.type == 'implicit_parameter' else field(p, 'name'))


def foreign(unit, node):
    return dict(name=last_name(field(node, 'name')), returnType=text(field(node, 'returns')),
                parameters=[text(field(p, 'type')) for p in parameters(node)],
                annotations=[text(n) for n in node.named_children if n.type == 'attribute_list'],
                imports=[text(n) for n in unit.root.named_children if n.type == 'using_directive'],
                modifiers=[text(n) for n in node.named_children if n.type == 'modifier'])


@dataclass
class Member:
    ctx: Context
    node: object
    container: object
    name: str
    kind: str
    body: object
    shape: Shape
    static: bool
    private: bool
    symbol: str = ''
    external: dict | None = None
    property_decl: object = None

    @property
    def instance_field(self):
        return self.kind == 'state' and not self.static


class Source(Unit):
    # Delay symbol creation until the enclosing type, namesakes and imports
    # are known. Unit still owns parsing diagnostics, externs and #if skips.
    def define(self, n, identifier, kind, body):
        self.defs.append((n, last_name(identifier), kind, body))

    def members(self, contexts):
        for n, name, kind, body in self.defs + [
                (n, last_name(field(n, 'name')), 'function', None) for n in self.foreign]:
            decl = next((p for p in ancestors(n) if p.type in TYPES), None)
            ctx = contexts.get(decl)
            if not ctx:
                continue
            container = n.parent.parent if n.type == 'variable_declarator' else n
            flags = modifiers(container)
            static = bool(flags & {'static', 'const'})
            private = not flags & {'public', 'internal', 'protected'} and decl.type != 'interface_declaration'
            typ = field(n.parent, 'type') if n.type == 'variable_declarator' else field(n, 'type')
            if kind == 'function':
                typ = field(n, 'returns')
            shape = ctx.shape(typ, type_parameters(n))
            if n.type == 'constructor_declaration':
                name = '<cctor>' if static else '<init>'
            if n.type == 'property_declaration':
                group = field(n, 'accessors')
                accessors = [a for a in group.named_children if a.type == 'accessor_declaration'] if group else []
                if not accessors or any(field(a, 'body') for a in accessors):
                    # A computed property has executable accessors. Do not
                    # manufacture backing storage from the property name.
                    for a in accessors or [n]:
                        expr = field(a, 'body') if group else field(a, 'value')
                        if expr:
                            tag = text(field(a, 'name')) if group else 'get'
                            restricted = private or bool((flags | modifiers(a)) & {'private', 'protected'})
                            yield Member(ctx, a, a, tag + '_' + name, 'function', expr, shape, static,
                                         restricted, property_decl=n)
                    continue
                if flags & {'abstract', 'extern'} or decl.type == 'interface_declaration':
                    continue
            if not name:
                continue
            yield Member(ctx, n, container, name, kind, body, shape, static, private,
                         external=foreign(self, n) if n in self.foreign else None)


class Index:
    def __init__(self, g, units, reflection):
        self.g, self.reflection = g, reflection
        self.types, self.prefixes, self.delegates = defaultdict(list), set(), {}
        self.bases = defaultdict(list)
        self.fixed = set()
        self.unmodeled = set()
        self.members, self.initialized, self.names = defaultdict(list), defaultdict(set), defaultdict(set)
        self.getters = defaultdict(list)
        globals_ = []
        for unit in units:
            if head := first(unit.root, 'file_scoped_namespace_declaration'):
                unit.namespace = tuple(qualified(field(head, 'name')).split('.'))
            for n in walk(unit.root):
                if n.type == 'using_directive' and n.parent == unit.root and any(c.type == 'global' for c in n.children):
                    globals_.append(n)
                # Bodyless declarations and conditional overloads do not
                # supply symbols, but still prevent a unique dispatch.
                if n.type in ('method_declaration', 'property_declaration') and n not in unit.foreign and (
                        n.type == 'method_declaration' and not field(n, 'body') or any(p in unit.skip for p in ancestors(n))):
                    owner = next((p for p in ancestors(n) if p.type in TYPES), None)
                    if owner:
                        key = owner_name(unit, owner), last_name(field(n, 'name'))
                        self.unmodeled.add(key)
                        self.names[key[0]].add(key[1])
                if n.type not in TYPES or any(p in unit.skip for p in ancestors(n)):
                    continue
                name = owner_name(unit, n)
                self.types[name].append((unit, n))
                while '.' in name:
                    name = name.rpartition('.')[0]
                    self.prefixes.add(name)
        contexts = {}
        for name, rows in self.types.items():
            if len(rows) > 1 and not (all('partial' in modifiers(n) for _, n in rows) and
                                      len({(n.type, len(type_parameters(n))) for _, n in rows}) == 1):
                for unit, n in rows:
                    g.problem(unit.site(n), 'Ambiguous C# type ' + name)
                continue
            for unit, n in rows:
                if n.type == 'delegate_declaration':
                    self.delegates[name] = len(parameters(n))
                if body := field(n, 'body'):
                    self.names[name].update(last_name(field(d, 'name')) for d in body.named_children
                                            if d.type in ('method_declaration', 'property_declaration', 'event_declaration'))
                contexts[n] = Context(self, unit, n, globals_)
        for decl, ctx in contexts.items():
            if bases := first(decl, 'base_list'):
                proof = structural_digest([ctx.unit.file.encode(), ctx.owner.encode(), ctx.imports.encode(),
                                           cst_fingerprint(bases).encode()])
                for base in bases.named_children:
                    typ = field(base, 'type') if base.type == 'primary_constructor_base_type' else base
                    shape = ctx.shape(typ)
                    if shape.name and shape.category in ('reference', 'instance'):
                        self.bases[ctx.owner].append((shape, proof))
        self.work = []
        for unit in units:
            members = list(unit.members(contexts))
            if first(unit.root, 'global_statement'):
                ctx = Context(self, unit, unit.root, globals_)
                self.work.append(Member(ctx, unit.root, unit.root, '<module>', 'module', unit.root,
                                        UNKNOWN, True, True, unit.file + '#<module>'))
            self.work.extend(members)
            for member in members:
                self.members[member.ctx.owner, member.name].append(member)
                self.names[member.ctx.owner].add(member.name)
                prop = member.property_decl
                if prop and (member.node == prop or text(field(member.node, 'name')) == 'get') and \
                        not first(prop, 'explicit_interface_specifier') and not prop.has_error:
                    self.getters[member.ctx.owner, last_name(field(prop, 'name'))].append(member)
        self.getter_names = {name for _, name in self.getters}
        # Preserve the public identifiers of unambiguous static declarations
        # and methods. Instance state is identified by its declaring type.
        def key(m):
            return (m.ctx.unit.file, m.name)
        simple = Counter(key(m) for m in self.work if not m.instance_field)
        owners = defaultdict(set)
        for m in self.work:
            owners[m.ctx.unit.file, m.ctx.short].add(m.ctx.owner)
        for m in self.work:
            if m.external or m.kind == 'module':
                continue
            ctx, unit = m.ctx, m.ctx.unit
            group = self.members[ctx.owner, m.name]
            if len(group) > 1 and any(d.kind != 'function' for d in group):
                g.problem(unit.site(m.node), 'Ambiguous C# member ' + ctx.owner + '.' + m.name)
                continue
            owner = ctx.owner if len(owners[unit.file, ctx.short]) > 1 else ctx.short
            name = m.name
            if m.instance_field or simple[key(m)] > 1 or name.startswith(('<', 'get_', 'set_', 'init_')):
                name = owner + '.' + name
            if len(group) > 1:
                name += '@' + str(next(i for i, d in enumerate(group, 1) if d is m))
            # Static handles retain their public symbol IDs. Their storage
            # domain is the same as that of an instance handle.
            has_slot = m.instance_field or m.kind == 'state' and m.shape.slot == 'file'
            slot = dict(owner=ctx.owner, member=m.name, kind=m.shape.slot) if has_slot else None
            site = unit.site(field(m.node, 'name'), m.container) if m.instance_field else unit.site(m.container)
            export = not (m.instance_field or m.private or 'protected' in modifiers(m.container))
            m.symbol = g.symbol(site, name, m.kind, export, comment(m.container),
                                node=m.property_decl or m.container, signature=header(m.node, m.body), slot=slot)
            if m.symbol:
                ctx.bind(m.symbol)
                if m.kind == 'state' and (init := initializer(m.node)):
                    self.initialized[ctx.owner].add(m.symbol)
                    accessors = field(m.node, 'accessors')
                    readonly = 'readonly' in modifiers(m.container) or accessors and all(
                        text(field(a, 'name')) == 'get' for a in accessors.named_children if a.type == 'accessor_declaration')
                    if m.static and m.shape.slot == 'collection' and readonly and (
                            init.type in ('implicit_object_creation_expression', 'array_creation_expression') or
                            init.type == 'object_creation_expression' and ctx.shape(field(init, 'type')) == m.shape):
                        self.fixed.add(m.symbol)

    def possible_base(self, caller, source, target):
        """Only walk visible declarations. This never ranks or binds an overload."""
        if source.category != 'instance' or target.category not in ('instance', 'reference'):
            return False
        pending, seen, proofs = [source.name], set(), set()
        while pending and len(seen) < 64:
            owner = pending.pop()
            if owner in seen:
                continue
            seen.add(owner)
            for base, proof in self.bases.get(owner, ()):
                proofs.add(proof.encode())
                if base == target:
                    # A type header has no executable symbol to depend on.
                    # Include only the inspected headers in the lexical proof.
                    scopes = self.g.data['scopes'][caller.partition('#')[0]]
                    scopes[caller] = structural_digest([scopes[caller].encode(), *sorted(proofs)])
                    return True
                if base.category == 'instance':
                    pending.append(base.name)
        return False


def analyze(g, roots, reflection):
    from csharp_flow import Scope
    index = Index(g, [Source(g, file, root, 'csharp') for file, root in roots.items()], reflection)
    for m in index.work:
        if not m.symbol:
            continue
        if m.body:
            Scope(m, m.node, m.body, m.symbol).inspect()
        elif m.kind == 'state' and (expr := initializer(m.node)):
            Scope(m, m.node, expr, m.ctx.unit.file + '#<module>').inspect()
