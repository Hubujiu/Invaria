"""Recognized filesystem operations and path constructors. Never resolve path text."""
from package_flow import unwrap
from package_go import arguments
from package_types import GO_FILE, JAVA_FILES, Origin
from syntax import field, text


# Each contract checks the package binding and argument count as well as
# the role of each path. A joined path only identifies a possible root.
GO_PATHS = {
    'os.ReadFile': ('read', 1), 'os.Open': ('read', 1), 'os.Stat': ('read', 1),
    'os.Lstat': ('read', 1), 'os.Readlink': ('read', 1),
    'os.WriteFile': ('write', 3), 'os.Create': ('write', 1), 'os.Truncate': ('write', 2),
    'os.Remove': ('write', 1), 'os.Chmod': ('write', 2), 'os.Chown': ('write', 3),
    'os.Chtimes': ('write', 3), 'os.Rename': ('write', 2), 'os.OpenFile': ('flags', 3),
    'io/ioutil.ReadFile': ('read', 1), 'io/ioutil.WriteFile': ('write', 3)
}
GO_DIRS = {
    'os.ReadDir': ('read', 1), 'os.Mkdir': ('write', 2), 'os.MkdirAll': ('write', 2),
    'os.MkdirTemp': ('write', 2), 'os.RemoveAll': ('write', 1), 'os.CreateTemp': ('write', 2),
    'io/ioutil.ReadDir': ('read', 1), 'io/ioutil.TempDir': ('write', 2), 'io/ioutil.TempFile': ('write', 2),
    'path/filepath.Walk': ('read', 2), 'path/filepath.WalkDir': ('read', 2)
}
GO_STREAMS = {
    'io.Copy': (2, 'write', 'read'), 'io.CopyN': (3, 'write', 'read'), 'io.CopyBuffer': (3, 'write', 'read'),
    'io.ReadAll': (1, 'read'), 'io.ReadFull': (2, 'read'), 'io.ReadAtLeast': (3, 'read'),
    'io.WriteString': (2, 'write'), 'io/ioutil.ReadAll': (1, 'read')
}
NIO = 'java.nio.file.Files.'
JAVA_DIRS = {
    'list': ('read', 1, 1), 'walk': ('read', 1, None), 'find': ('read', 3, None),
    'walkFileTree': ('read', 2, 4), 'newDirectoryStream': ('read', 1, 2),
    'createDirectory': ('write', 1, None), 'createDirectories': ('write', 1, None),
    'isDirectory': ('read', 1, None)
}


def qualified_call(uses, obj, method):
    if not obj:
        return
    name = text(unwrap(obj))
    root = name.partition('.')[0]
    if root in uses.hidden or root in uses.names or uses.local(root, obj):
        return
    module = uses.imports.get(name, name if uses.java else None)
    if module:
        return module + '.' + method


def derived(origin, category, domain=None):
    if not origin:
        return
    def tag(value):
        if not domain or value.get('literal'):
            return value
        kind = 'directory' if value.get('resourceKind') == 'directory' else domain
        return {**value, 'resourceKind': kind}

    return Origin(tag(origin.value), (category,), alternatives=tuple(map(tag, origin.alternatives)))


def path_origin(uses, n, depth):
    """Recognize the result of a constructor or open call, with no effects here."""
    if uses.java:
        obj, method = field(n, 'object'), text(field(n, 'name'))
    else:
        fn = field(n, 'function')
        if fn.type != 'selector_expression':
            return
        obj, method = field(fn, 'operand'), text(field(fn, 'field'))
    name = qualified_call(uses, obj, method)
    args = arguments(n)
    if uses.java and obj and method in ('resolve', 'normalize', 'toAbsolutePath') and len(args) == int(method == 'resolve'):
        base = uses.operand(obj, depth+1)
        if base and base.category in ('file', 'path'):
            if method == 'resolve':
                return derived(base, 'path', 'directory')
            return derived(base, base.category)
    if not args:
        return
    if name in ('java.nio.file.Paths.get', 'java.nio.file.Path.of'):
        category, domain = 'path', 'directory' if len(args) > 1 else 'file'
    elif name in ('path/filepath.Join', 'path.Join'):
        category, domain = 'string', 'directory' if len(args) > 1 else None
    elif name in ('path/filepath.Clean', 'path/filepath.Abs', 'path.Clean') and len(args) == 1:
        category, domain = 'string', None
    elif name in ('os.Open', 'os.Create', 'os.OpenFile', 'os.CreateTemp', 'io/ioutil.TempFile') and \
            len(args) == (GO_PATHS.get(name) or GO_DIRS[name])[1]:
        category, domain = 'stream', 'directory' if name in GO_DIRS else 'file'
    else:
        return
    base = uses.operand(args[0], depth+1)
    if base and base.category == 'string':
        return derived(base, category, domain)


def open_flags(uses, flags):
    # Do not guess the mode of a runtime integer or a same-named user flag.
    stack, names = [flags], set()
    while stack:
        n = unwrap(stack.pop())
        if n.type == 'binary_expression' and text(field(n, 'operator')) == '|':
            stack.extend((field(n, 'left'), field(n, 'right')))
        elif n.type == 'selector_expression':
            name = qualified_call(uses, field(n, 'operand'), text(field(n, 'field')))
            if not name or not name.startswith('os.O_'):
                return ()
            names.add(name)
        else:
            return ()
    effects = []
    if names & {'os.O_RDONLY', 'os.O_RDWR'}:
        effects.append('read')
    if names & {'os.O_WRONLY', 'os.O_RDWR', 'os.O_CREATE', 'os.O_TRUNC'}:
        effects.append('write')
    return effects


def file_effects(uses, n, obj, method):
    name = qualified_call(uses, obj, method)
    args = arguments(n)
    emitted = False

    def report(arg, kind, categories, domain=None, label=name):
        nonlocal emitted
        ref = uses.operand(arg)
        if not ref or ref.category not in categories:
            return
        # A pre-existing os.File or Java Path field already has a file slot.
        # For a string, track a separate logical resource behind the value.
        if ref.category in ('stream', 'path') and domain != 'directory':
            domain = ref.value.get('resourceKind', 'file')
        elif ref.category == 'file' and domain == 'file' and \
                ('owner' in ref.value or uses.g.ids.get(ref.value.get('symbol'), {}).get('slot', {}).get('kind') == 'file'):
            domain = None
        if ref.value.get('resourceKind') == 'directory':
            domain = 'directory'
        uses.send(n, ref, kind, label, False, argument=arg, resource=domain)
        emitted = True

    if uses.java:
        if name != NIO + method or method not in JAVA_FILES and method not in JAVA_DIRS:
            return
        kind, minimum, maximum = JAVA_FILES.get(method) or JAVA_DIRS[method]
        if len(args) < minimum or maximum and len(args) > maximum:
            return
        report(args[0], kind, ('file', 'path'), 'directory' if method in JAVA_DIRS else 'file')
        if method in ('copy', 'move'):
            report(args[1], 'write', ('file', 'path'), 'file')
    elif name in GO_PATHS or name in GO_DIRS:
        kind, count = GO_PATHS.get(name) or GO_DIRS[name]
        if len(args) != count:
            return
        for effect in open_flags(uses, args[1]) if kind == 'flags' else (kind,):
            report(args[0], effect, ('string',), 'directory' if name in GO_DIRS else 'file')
        if name == 'os.Rename':
            report(args[1], kind, ('string',), 'file')
    elif name in GO_STREAMS:
        count, *effects = GO_STREAMS[name]
        if len(args) == count:
            for arg, kind in zip(args, effects):
                report(arg, kind, ('file', 'stream'))
    elif method in GO_FILE and obj:
        kind, arity = GO_FILE[method]
        if len(args) == arity:
            report(obj, kind, ('file', 'stream'), label='os.File.' + method)
    return emitted
