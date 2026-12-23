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
INTERFACES = {'System.Collections.Generic.' + name for name in (
    'IList', 'IReadOnlyList', 'ICollection', 'IReadOnlyCollection', 'ISet', 'IReadOnlySet',
    'IDictionary', 'IReadOnlyDictionary')}
CONTAINERS = set(COLLECTIONS.values()) | {'array'}
INDEXED = {'list', 'readonly_list', 'array', 'map', 'concurrent_map', 'readonly_map'}
DELEGATES = {'System.Action': 0, 'System.Func': -1, 'System.Predicate': 0,
             'System.Comparison': 1, 'System.Converter': -1}
HANDLES = {'System.IO.' + name for name in ('FileStream', 'StreamReader', 'StreamWriter', 'FileInfo')}
ENUMERABLES = {
    'System.Collections.IEnumerable': ('GetEnumerator', 'System.Collections.IEnumerator'),
    'System.Collections.Generic.IEnumerable': ('GetEnumerator', 'System.Collections.Generic.IEnumerator'),
    'System.Collections.Generic.IAsyncEnumerable': ('GetAsyncEnumerator', 'System.Collections.Generic.IAsyncEnumerator')
}
ITERATORS = {
    'System.Collections.IEnumerator': 'MoveNext',
    'System.Collections.Generic.IEnumerator': 'MoveNext',
    'System.Collections.Generic.IAsyncEnumerator': 'MoveNextAsync'
}
TASKS = {'System.Threading.Tasks.Task', 'System.Threading.Tasks.ValueTask'}
LIBRARY = set(COLLECTIONS) | HANDLES | set(DELEGATES) | set(ENUMERABLES) | set(ITERATORS) | TASKS | {
    'System.String', 'System.Int32', 'System.Boolean', 'System.Array', 'System.IO.File', 'System.IO.Path', 'System.IO.Directory',
    'System.IO.FileMode', 'System.IO.FileAccess', 'System.IO.SearchOption'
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

# These are public instance signatures. In particular, IList<T> inherits
# ICollection<T>.CopyTo but does not expose the two other List<T> overloads.
LIST_SIGNATURES = {
    ('Add', 1): ('item',),
    ('Remove', 1): ('item',),
    ('Contains', 1): ('item',),
    ('IndexOf', 1): ('item',),
    ('Insert', 2): ('index', 'item'),
    ('RemoveAt', 1): ('index',),
    ('RemoveRange', 2): ('index', 'count'),
    ('CopyTo', 1): ('array',),
    ('CopyTo', 2): ('array', 'arrayIndex'),
    ('CopyTo', 4): ('index', 'array', 'arrayIndex', 'count'),
}
BULK_SIGNATURES = {
    'AddRange': ('collection',), 'InsertRange': ('index', 'collection'),
    'ExceptWith': ('other',), 'IntersectWith': ('other',),
    'UnionWith': ('other',), 'SymmetricExceptWith': ('other',)
}


class Shape(NamedTuple):
    category: str
    name: str = ''
    arity: int | None = None
    element: object = None
    arguments: tuple = ()

    @property
    def slot(self):
        return 'collection' if self.category in CONTAINERS else 'file' if self.category == 'file' else 'value'


UNKNOWN = Shape('reference')
STRING = Shape('string', 'System.String')
INT = Shape('value', 'int')
BOOL = Shape('value', 'bool')


def known_type(shape, *, lexical=False):
    """Unresolved names can support an open operation, never overload selection."""
    if shape.category == 'reference' and not (lexical and shape.name) or shape.category == 'dynamic' or \
            shape.category == 'callback' and not shape.name:
        return False
    return (not shape.element or known_type(shape.element, lexical=lexical)) and \
        all(known_type(arg, lexical=lexical) for arg in shape.arguments)


def incompatible_scalar(expected, actual):
    """Only reject conversions ruled out by the built-in operand types."""
    if expected.category not in ('value', 'string') or actual.category not in ('value', 'string'):
        return False
    source, target = actual.name.removesuffix('?'), expected.name.removesuffix('?')
    if target == 'object':
        return False
    if 'string' in (expected.category, actual.category):
        return expected.category != actual.category
    return (source == 'bool') != (target == 'bool')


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
        self.hidden, self.aliases, self.namespaces, self.static = {}, {}, set(), set()
        self.primary = set()
        paths = list(reversed(list(ancestors(decl)))) + [decl]
        imports = list(globals_)
        for path in paths:
            if path.type in TYPES:
                for param in type_parameters(path):
                    self.hidden[param] = owner_name(unit, path) + '.' + param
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
                self.static.add(self.import_name(dest))
            else:
                self.namespaces.add(self.import_name(dest))
        # An edit to an alias can retype a field or parameter without changing
        # its declaration. Include the visible import tokens in scope proofs.
        self.imports = structural_digest(sorted(cst_fingerprint(n).encode() for n in imports)) if imports else ''

    def import_name(self, dest):
        # A relative using is resolved at its directive, not at the use.
        # A namespace can itself contain a namespace named System.
        name = qualified(dest)
        if not name or name.startswith('global::') or any(c.type == 'global' for c in dest.parent.children):
            return name.removeprefix('global::')
        scopes = [qualified(field(p, 'name')) for p in ancestors(dest) if p.type == 'namespace_declaration']
        if self.unit.namespace and first(self.unit.root, 'file_scoped_namespace_declaration').end_byte <= dest.start_byte:
            scopes.extend(reversed(self.unit.namespace))
        return self.relative(name, '.'.join(reversed(scopes))) or name

    def relative(self, name, owner):
        root = name.partition('.')[0]
        while owner:
            base = owner + '.' + root
            if base in self.index.types or base in self.index.prefixes:
                return owner + '.' + name
            owner = owner.rpartition('.')[0]

    def bind(self, symbol):
        if self.imports:
            scopes = self.unit.g.data['scopes'][self.unit.file]
            scopes[symbol] = structural_digest([scopes[symbol].encode(), self.imports.encode()])

    def resolve(self, name, hidden=(), arity=None):
        if not name:
            return ''
        if name.startswith('global::'):
            return name[8:]
        root, _, rest = name.partition('.')
        if root in self.hidden or root in hidden:
            return ''
        if local := self.relative(name, self.owner):
            return local
        if root in self.aliases:
            dest = self.import_name(self.aliases[root])
            return dest + ('.' + rest if rest else '') if dest else ''
        if name in self.index.types:
            return name
        if root in self.index.types:
            return ''
        choices = {ns + '.' + name for ns in self.namespaces
                   if ns + '.' + name in LIBRARY or ns + '.' + name in self.index.types}
        choices.update(ns + '.' + name for ns in self.static if ns + '.' + name in self.index.types)
        if arity is not None and name in ('IEnumerable', 'IEnumerator'):
            # Both System.Collections namespaces are commonly imported.
            choices.discard(('System.Collections.' if arity else 'System.Collections.Generic.') + name)
        if len(choices) == 1:
            return choices.pop()
        return name if not choices and name in LIBRARY else ''

    def shape(self, n, hidden=(), depth=0):
        if not n or depth > 8:
            return UNKNOWN
        if n.type == 'nullable_type':
            inner = self.shape(field(n, 'type'), hidden, depth+1)
            return inner._replace(name=inner.name + '?') if inner.category in ('value', 'parameter') else inner
        if n.type == 'array_type':
            rank = field(n, 'rank')
            dimensions = 1 + sum(c.type == ',' for c in rank.children) if rank else None
            return Shape('array', arity=dimensions, element=self.shape(field(n, 'type'), hidden, depth+1))
        if n.type == 'predefined_type':
            return STRING if text(n) == 'string' else Shape('value', text(n))
        raw = qualified(n)
        if raw == 'dynamic':
            return Shape('dynamic')
        if isinstance(hidden, dict) and raw in hidden:
            return Shape('parameter', hidden[raw])
        if raw in self.hidden and raw not in hidden:
            return Shape('parameter', self.hidden[raw])
        alias = self.aliases.get(raw)
        args = generic_args(alias or n)
        name = self.resolve(raw, hidden, len(args))

        def shapes():
            # Sibling using aliases are not in scope within a using itself.
            # This also bounds expansion of malformed recursive aliases.
            blocked = (*hidden, *self.aliases) if alias else hidden
            return tuple(self.shape(a, blocked, depth+1) for a in args)

        if not name:
            if not raw or raw.partition('.')[0] in hidden or raw in self.aliases:
                return UNKNOWN
            return Shape('reference', raw, arguments=shapes())
        if name in self.index.types:
            if name in self.index.delegates:
                return Shape('callback', name, self.index.delegates[name], arguments=shapes())
            return Shape('instance', name, arguments=shapes())
        if name == 'System.String':
            return STRING
        if name == 'System.Int32':
            return INT
        if name == 'System.Boolean':
            return BOOL
        if name in ENUMERABLES or name in ITERATORS:
            if len(args) == (1 if '.Generic.' in name else 0):
                return Shape('enumerable' if name in ENUMERABLES else 'iterator', name, arguments=shapes())
            return UNKNOWN
        if name in COLLECTIONS:
            category = COLLECTIONS[name]
            if len(args) == (2 if category.endswith('map') else 1):
                types = shapes()
                return Shape(category, name, element=types[-1], arguments=types[:-1])
        if name in DELEGATES and len(args) + DELEGATES[name] >= 0:
            return Shape('callback', name, len(args) + DELEGATES[name], arguments=shapes())
        if name in HANDLES:
            return Shape('file', name)
        return Shape('reference', name, arguments=shapes())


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
    # Concrete collection enumerators capture collection state at creation.
    # No iteration or callback execution follows just from this operation.
    if (method, count) == ('GetEnumerator', 0) and shape.name in {
            'System.Collections.Generic.List', 'System.Collections.Generic.Queue',
            'System.Collections.Generic.Stack', 'System.Collections.Generic.HashSet',
            'System.Collections.Generic.Dictionary'}:
        return 'read'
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


def collection_result(shape, method, args, values):
    """After matching a write signature, distinguish previous values from presence tests."""
    if method in ('Pop', 'Dequeue'):
        return 'previous'
    if method in ('TryPop', 'TryDequeue'):
        names = ('result',)
    elif shape.category.endswith('map'):
        names = {'TryAdd': ('key', 'value'), 'TryUpdate': ('key', 'newValue', 'comparisonValue'),
                 'TryRemove': ('key', 'value'), 'Remove': ('key', 'value')}.get(method)
        if not names:
            return
        names = names[:len(args)]
    elif method == 'Remove' or method == 'Add' and shape.category == 'set':
        names = ('item',)
    else:
        return
    order = positions(names, args)
    if not order:
        return
    for i, arg, value in zip(order, args, values):
        name = names[i]
        if name == 'result' or name == 'value' and method in ('Remove', 'TryRemove'):
            if not any(c.type == 'out' for c in arg.children):
                return
        else:
            expected = shape.arguments[0] if name == 'key' else shape.element
            if by_reference(arg) or incompatible_scalar(expected, value.shape):
                return
    return 'membership'
