"""Lexical type resolution and standard-library operation contracts for Java and Go."""
from typing import NamedTuple
from syntax import field, first, text, walk


class Origin(NamedTuple):
    value: dict
    shape: tuple
    direct: bool = False
    copied: bool = False
    alternatives: tuple = ()
    producer: tuple | None = None

    @property
    def values(self):
        return (self.value, *self.alternatives)

    def project(self, shape):
        return Origin(self.value, shape, alternatives=self.alternatives, producer=self.producer)

    def merge(self, other):
        if not other or self.shape != other.shape:
            return self._replace(producer=None) if self.producer else self
        added = tuple(value for value in other.values if value not in self.values)
        producer = self.producer if self.producer == other.producer and self.value == other.value else None
        return self._replace(direct=False, alternatives=self.alternatives + added, producer=producer)

    @property
    def category(self):
        return self.shape[0]


def result_used(call):
    """A statement, loop update or void expression body can discard a return."""
    n = call
    while n.parent.type == 'parenthesized_expression':
        n = n.parent
    parent = n.parent
    if parent.type in ('expression_statement', 'lambda_expression', 'ERROR'):
        return False
    if parent.type == 'for_statement':
        return field(parent, 'condition') == n
    if parent.type == 'arrow_expression_clause':
        returns = field(parent.parent, 'returns') or field(parent.parent, 'type')
        return bool(returns and text(returns) != 'void')
    if call.type == 'invocation_expression' and parent.type == 'assignment_expression' and \
            text(field(parent, 'left')) == '_':
        return False
    return True


def java_owner(cls):
    """Named top-level and member classes only. Local classes need a scope id."""
    names = []
    while cls and cls.type == 'class_declaration':
        names.append(text(field(cls, 'name')))
        if cls.parent.type == 'program':
            return '.'.join(reversed(names))
        if cls.parent.type != 'class_body':
            return
        cls = cls.parent.parent


def qualified(package, name):
    return package + '.' + name if package else name


def modifiers(decl):
    group = first(decl, 'modifiers')
    return {c.type for c in group.children} if group else set()


def type_parameters(decl):
    params = field(decl, 'type_parameters')
    names = set()
    for param in params.named_children if params else ():
        if param.type == 'type_parameter':
            names.add(text(first(param, 'type_identifier')))
        else:
            names.update(map(text, param.children_by_field_name('name')))
    receiver = field(decl, 'receiver')
    if receiver:
        names.update(text(arg) for arg in walk(receiver) if arg.type == 'type_elem')
    return names


def go_name(typ):
    if typ.type == 'generic_type':
        typ = field(typ, 'type')
    return text(typ) if typ.type == 'type_identifier' else ''


def java_name(typ, imports, hidden):
    raw = text(typ.named_children[0] if typ.type == 'generic_type' else typ)
    if raw.partition('.')[0] not in hidden:
        return imports.get(raw, raw)


def java_family(decl, name, imports, hidden):
    typ = field(decl, 'type')
    if not typ:
        return 'reference'
    if typ.type == 'array_type' or field(name.parent, 'dimensions'):
        return 'array'
    if typ.type in ('integral_type', 'floating_point_type', 'boolean_type'):
        return 'value'
    java_type = java_name(typ, imports, hidden)
    if java_type == 'java.nio.file.Path':
        return 'file'
    if java_type in ('String', 'java.lang.String'):
        return 'string'
    return JAVA_COLLECTIONS.get(java_type, 'reference')


# The declared type and the invoked operation both matter. A user-defined
# method named get, clear or put is not a collection contract.
JAVA_COLLECTIONS = {
    'java.util.' + name: kind
    for kind, names in (
        ('map', ('Map', 'HashMap', 'TreeMap', 'LinkedHashMap', 'SortedMap', 'NavigableMap',
                 'concurrent.ConcurrentMap', 'concurrent.ConcurrentHashMap')),
        ('list', ('List', 'ArrayList', 'LinkedList')),
        ('collection', ('Collection', 'Set', 'HashSet', 'TreeSet', 'LinkedHashSet', 'SortedSet'))
    ) for name in names
}


def collection_imports(imports, wildcards, package_types):
    # Only resolve wildcard namespaces whose contracts are enumerated here.
    # A same-package class takes precedence over any on-demand import.
    if not wildcards or set(wildcards) - {'java.util', 'java.util.concurrent', 'java.nio.file'}:
        return
    for qualified_name in (*JAVA_COLLECTIONS, 'java.nio.file.Path', 'java.nio.file.Paths', 'java.nio.file.Files'):
        namespace, _, name = qualified_name.rpartition('.')
        if namespace in wildcards and name not in package_types:
            imports.setdefault(name, qualified_name)


GO_COLLECTIONS = {'slice_type': 'slice', 'array_type': 'array', 'map_type': 'map'}
COLLECTIONS = {'map', 'array', 'pointer_array', 'slice', 'list', 'collection'}
SHARED = COLLECTIONS | {'file', 'string', 'stream', 'path'}
METHODS = {
    'map': ({'get', 'getOrDefault', 'containsKey', 'containsValue', 'size', 'isEmpty'},
            {'put', 'putAll', 'putIfAbsent', 'remove', 'clear', 'replace', 'replaceAll',
             'compute', 'computeIfAbsent', 'computeIfPresent', 'merge'}),
    'collection': ({'contains', 'containsAll', 'size', 'isEmpty'},
                   {'add', 'addAll', 'remove', 'removeAll', 'removeIf', 'retainAll', 'clear'})
}
METHODS['list'] = (METHODS['collection'][0] | {'get', 'indexOf', 'lastIndexOf'},
                   METHODS['collection'][1] | {'set', 'replaceAll', 'sort'})
GO_FILE = {'Read': ('read', 1), 'ReadAt': ('read', 2), 'WriteTo': ('read', 1), 'Stat': ('read', 0),
           'ReadDir': ('read', 1), 'Readdir': ('read', 1), 'Readdirnames': ('read', 1),
           'Chmod': ('write', 1), 'Chown': ('write', 2),
           'Write': ('write', 1), 'WriteAt': ('write', 2), 'WriteString': ('write', 1),
           'ReadFrom': ('write', 1), 'Truncate': ('write', 1)}
# Path comes first. Vararg options on writes have no fixed upper bound.
JAVA_FILES = {'readAllBytes': ('read', 1, 1), 'readString': ('read', 1, 2), 'readAllLines': ('read', 1, 2),
              'write': ('write', 2, None), 'writeString': ('write', 2, None),
              'delete': ('write', 1, 1), 'deleteIfExists': ('write', 1, 1),
              'copy': ('read', 2, None), 'move': ('write', 2, None), 'createFile': ('write', 1, None),
              'newBufferedReader': ('read', 1, 2), 'newBufferedWriter': ('write', 1, None),
              'newInputStream': ('read', 1, None), 'newOutputStream': ('write', 1, None),
              'lines': ('read', 1, 2), 'size': ('read', 1, 1), 'exists': ('read', 1, None),
              'isRegularFile': ('read', 1, None), 'readAttributes': ('read', 2, None)}


def collection_effect(category, method, call):
    if category not in METHODS:
        return
    reads, writes = METHODS[category]
    if method not in reads | writes:
        return
    if method in ('clear', 'size', 'isEmpty'):
        arities = (0,)
    elif method in ('getOrDefault', 'put', 'putIfAbsent', 'compute', 'computeIfAbsent', 'computeIfPresent', 'set'):
        arities = (2,)
    elif method == 'merge':
        arities = (3,)
    elif method == 'replace':
        arities = (2, 3)
    elif category == 'map' and method == 'remove' or category == 'list' and method in ('add', 'addAll'):
        arities = (1, 2)
    else:
        arities = (1,)
    if sum('comment' not in a.type for a in field(call, 'arguments').named_children) in arities:
        return 'read' if method in reads else 'write'


def collection_result(shape, method, args, scope):
    """Called only after matching the receiver family and the method arity."""
    if shape[0] == 'map':
        if method in ('put', 'putIfAbsent'):
            return 'previous'
        if method in ('remove', 'replace'):
            return 'previous' if len(args) == (1 if method == 'remove' else 2) else 'membership'
    elif shape[0] == 'list' and method == 'set':
        return 'previous'
    elif shape == ('collection', 'set') and method == 'add':
        return 'membership'
    elif method == 'remove':
        if shape[0] == 'list':
            # List.remove(int) and List.remove(Object) return different
            # information. Leave untyped overloads undecided.
            from package_java_overloads import argument_shape
            arg = argument_shape(scope, args[0])
            if not arg:
                return
            if arg.kind in ('int', 'char', 'short', 'byte'):
                return 'previous'
        return 'membership'
