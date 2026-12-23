"""C# lexical type names and a bounded set of BCL contracts.

A short type name needs an applicable using directive. Do not assume SDK
implicit imports, resolve assemblies or infer a protocol from a member use.
"""
from typing import NamedTuple

from declarations import ancestors
from graph import cst_fingerprint, structural_digest
from syntax import field, first, text


TYPES = {'class_declaration', 'struct_declaration', 'record_declaration',
         'interface_declaration', 'enum_declaration', 'delegate_declaration'}
COLLECTIONS = {
    'System.Collections.Generic.' + name: category
    for category, names in (
        ('list', ('List', 'IList')), ('readonly_list', ('IReadOnlyList',)),
        ('collection', ('ICollection',)), ('readonly', ('IReadOnlyCollection',)),
        ('set', ('HashSet', 'ISet', 'SortedSet')), ('readonly_set', ('IReadOnlySet',)),
        ('map', ('Dictionary', 'IDictionary', 'SortedDictionary', 'SortedList')),
        ('readonly_map', ('IReadOnlyDictionary',)), ('queue', ('Queue',)), ('stack', ('Stack',))
    ) for name in names
}
COLLECTIONS['System.Collections.Concurrent.ConcurrentDictionary'] = 'concurrent_map'
CONTAINERS = set(COLLECTIONS.values()) | {'array'}
INDEXED = {'list', 'readonly_list', 'array', 'map', 'concurrent_map', 'readonly_map'}
DELEGATES = {'System.Action': 0, 'System.Func': -1, 'System.Predicate': 0,
             'System.Comparison': 1, 'System.Converter': -1}
HANDLES = {'System.IO.' + name for name in ('FileStream', 'StreamReader', 'StreamWriter', 'FileInfo')}
ENUMERABLES = {
    'System.Collections.Generic.IEnumerable': 'GetEnumerator',
    'System.Collections.Generic.IAsyncEnumerable': 'GetAsyncEnumerator'
}
LIBRARY = set(COLLECTIONS) | HANDLES | set(DELEGATES) | set(ENUMERABLES) | {
    'System.String', 'System.Array', 'System.IO.File', 'System.IO.Path', 'System.IO.Directory',
    'System.IO.FileMode', 'System.IO.FileAccess'
}

# Only named BCL overloads with unambiguous array roles. In particular the
# destination of Copy depends on the overload, not the order of named args.
ARRAY_SIGNATURES = {
    ('Clear', 1): ('array',),
    ('Clear', 3): ('array', 'index', 'length'),
    ('Copy', 3): ('sourceArray', 'destinationArray', 'length'),
    ('Copy', 5): ('sourceArray', 'sourceIndex', 'destinationArray', 'destinationIndex', 'length'),
    ('ConstrainedCopy', 5): ('sourceArray', 'sourceIndex', 'destinationArray', 'destinationIndex', 'length'),
    ('Fill', 2): ('array', 'value'),
    ('Fill', 4): ('array', 'value', 'startIndex', 'count'),
}
ARRAY_ROLES = {'array': 'write', 'sourceArray': 'read', 'destinationArray': 'write'}


class Shape(NamedTuple):
    category: str
    name: str = ''
    arity: int | None = None
    element: object = None

    @property
    def slot(self):
        return 'collection' if self.category in CONTAINERS else 'file' if self.category == 'file' else 'value'


UNKNOWN = Shape('reference')
STRING = Shape('string', 'System.String')


def modifiers(decl):
    return {text(c) for c in decl.named_children if c.type == 'modifier'}


def type_parameters(n):
    params = first(n, 'type_parameter_list')
    return {text(field(p, 'name')) for p in params.named_children if p.type == 'type_parameter'} if params else set()


def last_name(n):
    return text(first(n, 'identifier') if n and n.type == 'generic_name' else n).removeprefix('@')


def positions(names, args):
    result = []
    reordered = False
    for i, arg in enumerate(args):
        name = last_name(field(arg, 'name'))
        if name and name not in names or not name and reordered:
            return
        pos = names.index(name) if name else i
        if pos in result:
            return
        reordered |= pos != i
        result.append(pos)
    return result


def by_reference(n):
    return any(c.type in ('ref', 'out', 'in') for c in n.children)


def qualified(node):
    """Read a syntactic name. Never treat a call or an index as a qualifier."""
    parts = []
    while node and node.type in ('qualified_name', 'alias_qualified_name', 'member_access_expression'):
        parts.append(last_name(field(node, 'name')))
        node = field(node, 'qualifier') or field(node, 'alias') or field(node, 'expression')
    if node and node.type in ('identifier', 'generic_name'):
        root = last_name(node)
        if root == 'global' and node.parent.type == 'alias_qualified_name':
            return 'global::' + '.'.join(reversed(parts))
        return '.'.join([root, *reversed(parts)])
    return ''


def owner_name(unit, decl, with_namespace=True):
    names = [last_name(field(decl, 'name'))]
    for node in ancestors(decl):
        if node.type in TYPES:
            names.append(last_name(field(node, 'name')))
        elif with_namespace and node.type == 'namespace_declaration':
            names.append(qualified(field(node, 'name')))
    return '.'.join([*(unit.namespace if with_namespace else ()), *reversed(names)])


def generic_args(n):
    while n and n.type in ('qualified_name', 'alias_qualified_name'):
        n = field(n, 'name')
    args = first(n, 'type_argument_list') if n else None
    return [c for c in args.named_children if 'comment' not in c.type] if args else []


class Context:
    def __init__(self, index, unit, decl, globals_):
        self.index, self.unit = index, unit
        self.owner, self.short = owner_name(unit, decl), owner_name(unit, decl, False)
        self.hidden, self.aliases, self.namespaces, self.static = set(), {}, set(), set()
        self.primary = set()
        paths = list(reversed(list(ancestors(decl)))) + [decl]
        imports = list(globals_)
        for path in paths:
            if path.type in TYPES:
                self.hidden.update(type_parameters(path))
                params = first(path, 'parameter_list')
                if params:
                    self.primary.update(last_name(field(p, 'name')) for p in params.named_children)
            elif path.type in ('compilation_unit', 'declaration_list'):
                imports.extend(n for n in path.named_children if n.type == 'using_directive' and
                               not any(c.type == 'global' for c in n.children))
        for directive in imports:
            alias = field(directive, 'name')
            dest = next((n for n in reversed(directive.named_children) if 'comment' not in n.type), None)
            if alias:
                key = last_name(alias)
                self.aliases[key] = dest if key not in self.aliases else None
            elif any(c.type == 'static' for c in directive.children):
                self.static.add(qualified(dest).removeprefix('global::'))
            else:
                self.namespaces.add(qualified(dest).removeprefix('global::'))
        # An edit to an alias can retype a field or parameter without changing
        # its declaration. Include the visible import tokens in scope proofs.
        self.imports = structural_digest(sorted(cst_fingerprint(n).encode() for n in imports)) if imports else ''

    def bind(self, symbol):
        if self.imports:
            scopes = self.unit.g.data['scopes'][self.unit.file]
            scopes[symbol] = structural_digest([scopes[symbol].encode(), self.imports.encode()])

    def resolve(self, name, hidden=()):
        if not name:
            return ''
        if name.startswith('global::'):
            return name[8:]
        root, _, rest = name.partition('.')
        if root in self.hidden or root in hidden:
            return ''
        if root in self.aliases:
            dest = qualified(self.aliases[root]).removeprefix('global::')
            return dest + ('.' + rest if rest else '') if dest else ''
        owner = self.owner
        while owner:
            base = owner + '.' + root
            if base in self.index.types or base in self.index.prefixes:
                return owner + '.' + name
            owner = owner.rpartition('.')[0]
        if name in self.index.types:
            return name
        if root in self.index.types:
            return ''
        choices = {ns + '.' + name for ns in self.namespaces
                   if ns + '.' + name in LIBRARY or ns + '.' + name in self.index.types}
        if len(choices) == 1:
            return choices.pop()
        return name if not choices and name in LIBRARY else ''

    def shape(self, n, hidden=(), depth=0):
        if not n or depth > 8:
            return UNKNOWN
        if n.type == 'nullable_type':
            return self.shape(field(n, 'type'), hidden, depth+1)
        if n.type == 'array_type':
            return Shape('array', element=self.shape(field(n, 'type'), hidden, depth+1))
        if n.type == 'predefined_type':
            return STRING if text(n) == 'string' else Shape('value', text(n))
        raw = qualified(n)
        if raw == 'dynamic':
            return Shape('dynamic')
        name = self.resolve(raw, hidden)
        if not name:
            return UNKNOWN
        if name in self.index.types:
            if name in self.index.delegates:
                return Shape('callback', name, self.index.delegates[name])
            return Shape('instance', name)
        args = generic_args(self.aliases.get(raw) or n)
        if name == 'System.String':
            return STRING
        if name in ENUMERABLES and len(args) == 1:
            return Shape('enumerable', name)
        if name in COLLECTIONS:
            category = COLLECTIONS[name]
            if len(args) == (2 if category.endswith('map') else 1):
                return Shape(category, name, element=self.shape(args[-1], hidden, depth+1))
        if name in DELEGATES and len(args) + DELEGATES[name] >= 0:
            return Shape('callback', name, len(args) + DELEGATES[name])
        if name in HANDLES:
            return Shape('file', name)
        return UNKNOWN


def collection_effect(shape, method, count):
    """Properties have count=None. Check arity before accepting an operation."""
    category = shape.category
    if category not in CONTAINERS:
        return
    if count is None:
        if method in (('Length', 'LongLength') if category == 'array' else ('Count',)):
            return 'read'
        if category.endswith('map') and method in ('Keys', 'Values'):
            return 'read'
        return
    if category.endswith('map'):
        if (method, count) in {('ContainsKey', 1), ('TryGetValue', 2)} or \
                method == 'ContainsValue' and count == 1 and shape.name.endswith(('.Dictionary', '.SortedDictionary', '.SortedList')):
            return 'read'
        if category == 'readonly_map':
            return
        if category == 'concurrent_map':
            if (method, count) in {('TryAdd', 2), ('TryUpdate', 3), ('TryRemove', 2), ('Clear', 0),
                                   ('GetOrAdd', 2), ('GetOrAdd', 3), ('AddOrUpdate', 3), ('AddOrUpdate', 4)}:
                return 'write'
        elif (method, count) in {('Add', 2), ('Remove', 1), ('Clear', 0)} or \
                (method, count) in {('TryAdd', 2), ('Remove', 2)} and shape.name.endswith('.Dictionary'):
            return 'write'
        return
    if category in ('array', 'readonly', 'readonly_list'):
        return
    if (method, count) == ('Contains', 1):
        return 'read'
    if category == 'readonly_set':
        return
    if (method, count) == ('Clear', 0):
        return 'write'
    if category in ('stack', 'queue'):
        if (method, count) in {('Peek', 0), ('TryPeek', 1)}:
            return 'read'
        if (method, count) in ({('Push', 1), ('Pop', 0), ('TryPop', 1)} if category == 'stack' else
                               {('Enqueue', 1), ('Dequeue', 0), ('TryDequeue', 1)}):
            return 'write'
        return
    if (method, count) in {('Add', 1), ('Remove', 1)}:
        return 'write'
    if category == 'list':
        if (method, count) == ('IndexOf', 1):
            return 'read'
        if (method, count) in {('RemoveAt', 1), ('Insert', 2)} or shape.name.endswith('.List') and \
                (method, count) in {('AddRange', 1), ('RemoveRange', 2), ('InsertRange', 2), ('RemoveAll', 1),
                                     ('Reverse', 0), ('Sort', 0), ('Sort', 1)}:
            return 'write'
    if category == 'set' and count == 1 and method in ('ExceptWith', 'IntersectWith', 'UnionWith', 'SymmetricExceptWith'):
        return 'write'
