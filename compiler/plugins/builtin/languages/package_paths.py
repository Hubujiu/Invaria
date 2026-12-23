"""Recognized filesystem operations and path constructors. Never resolve path text."""
from package_flow import unwrap
from package_go import arguments
from package_types import GO_FILE, JAVA_FILES, Origin
from resource_operands import entry_transfer, joined, operand, project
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
# io/fs names are relative to a virtual file system. Never identify them
# as local OS paths. The FS itself (or the root of os.DirFS) is the carrier.
GO_FS = {'io/fs.' + method: 2 for method in ('Stat', 'Lstat', 'ReadDir', 'ReadFile', 'ReadLink', 'Glob')}
GO_FS['io/fs.WalkDir'] = 3
FS_METHODS = {
    'ReadDirFS': ('ReadDir',), 'ReadFileFS': ('ReadFile',), 'StatFS': ('Stat',),
    'GlobFS': ('Glob',), 'ReadLinkFS': ('Lstat', 'ReadLink')
}
GO_LIST = ('ReadDir', 'Readdir', 'Readdirnames')
GO_FLAGS = {'os.O_RDONLY', 'os.O_WRONLY', 'os.O_RDWR', 'os.O_APPEND', 'os.O_CREATE',
            'os.O_EXCL', 'os.O_SYNC', 'os.O_TRUNC'}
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


def derived(origin, category, domain=None, relation=None):
    if not origin:
        return
    def tag(value):
        return project(value, domain, relation)

    return Origin(tag(origin.value), (category,), alternatives=tuple(map(tag, origin.alternatives)))


def go_call(uses, n, obj, method):
    if obj:
        return qualified_call(uses, obj, method)
    if field(n, 'function').type == 'identifier':
        return uses.go.api_alias(uses, n, method)


def filesystem(origin):
    if origin and origin.category == 'path' and len(origin.shape) == 2:
        return origin.shape[1]


def path_origin(uses, n, depth):
    """Recognize the result of a constructor or open call, with no effects here."""
    if uses.java:
        obj, method = field(n, 'object'), text(field(n, 'name'))
        name = qualified_call(uses, obj, method)
    else:
        fn = field(n, 'function')
        if fn.type == 'selector_expression':
            obj, method = field(fn, 'operand'), text(field(fn, 'field'))
        elif fn.type == 'identifier':
            obj, method = None, text(fn)
        else:
            return
        name = go_call(uses, n, obj, method)
    args = arguments(n)
    relation = None
    if uses.java and obj and method in ('resolve', 'normalize', 'toAbsolutePath', 'getParent') and \
            len(args) == int(method == 'resolve'):
        base = uses.operand(obj, depth+1)
        if base and base.category in ('file', 'path'):
            if method == 'resolve':
                return derived(base, 'path', 'directory', joined(args, resets=True))
            if method == 'getParent':
                return derived(base, 'path', 'directory', 'parent')
            return derived(base, base.category)
    if not args:
        return
    if not uses.java:
        if name == 'os.DirFS' and len(args) == 1:
            root = uses.operand(args[0], depth+1)
            if root and root.category == 'string':
                return derived(root, 'path', 'directory').project(('path', 'FS'))
            return
        if name == 'io/fs.Sub' and len(args) == 2:
            root = uses.operand(args[0], depth+1)
            if filesystem(root):
                return derived(root, 'path', 'directory', joined(args[1:])).project(('path', 'FS'))
            return
        if not name and obj and len(args) == 1 and method in ('Open', 'Sub'):
            root = uses.operand(obj, depth+1)
            if method == 'Open' and filesystem(root):
                return derived(root, 'stream', 'directory', joined(args)).project(('stream', 'File'))
            if method == 'Sub' and filesystem(root) == 'SubFS':
                return derived(root, 'path', 'directory', joined(args)).project(('path', 'FS'))
            return
    if name in ('java.nio.file.Paths.get', 'java.nio.file.Path.of'):
        category, domain = 'path', 'directory' if len(args) > 1 else 'file'
        relation = joined(args[1:])
    elif name in ('path/filepath.Join', 'path.Join'):
        category, domain = 'string', 'directory' if len(args) > 1 else None
        relation = joined(args[1:])
    elif name in ('path/filepath.Dir', 'path.Dir') and len(args) == 1:
        category, domain = 'string', 'directory'
        relation = 'parent'
    elif name in ('path/filepath.Clean', 'path/filepath.Abs', 'path.Clean') and len(args) == 1:
        category, domain = 'string', None
    elif name in ('os.Open', 'os.Create', 'os.OpenFile', 'os.CreateTemp', 'io/ioutil.TempFile') and \
            len(args) == (GO_PATHS.get(name) or GO_DIRS[name])[1]:
        category, domain = 'stream', 'directory' if name in GO_DIRS else 'file'
        if domain == 'directory':
            relation = 'child'  # A generated temporary file, not its parent.
    else:
        return
    base = uses.operand(args[0], depth+1)
    if base and base.category == 'string':
        result = derived(base, category, domain, relation)
        if uses.java:
            return result
        if category == 'stream':
            flags = open_options(uses, args[1]) if name == 'os.OpenFile' else \
                {'os.O_RDONLY'} if name == 'os.Open' else {'os.O_RDWR'}
            # Keep the path as it was evaluated at open time. Assigning the
            # returned handle to a mutable local does not rebind that path.
            path = base._replace(value=result.value) if relation else base
            return result._replace(producer=(path, frozenset(flags) if flags else None))
        return result._replace(producer=base.producer)


def open_options(uses, flags):
    # Do not guess the mode of a runtime integer or a same-named user flag.
    stack, names = [flags], set()
    while stack:
        n = unwrap(stack.pop())
        if n.type == 'binary_expression' and text(field(n, 'operator')) == '|':
            stack.extend((field(n, 'left'), field(n, 'right')))
        elif n.type == 'selector_expression':
            name = qualified_call(uses, field(n, 'operand'), text(field(n, 'field')))
            if name not in GO_FLAGS:
                return
            names.add(name)
        elif n.type == 'int_literal' and text(n) == '0':
            names.add('os.O_RDONLY')
        else:
            return
    if {'os.O_WRONLY', 'os.O_RDWR'} <= names:
        return
    # O_RDONLY is zero. Creation and truncation affect the path at open
    # time but do not grant the returned descriptor permission to write.
    if not names & {'os.O_WRONLY', 'os.O_RDWR'}:
        names.add('os.O_RDONLY')
    elif 'os.O_WRONLY' in names:
        names.discard('os.O_RDONLY')
    return frozenset(names)


def open_flags(uses, flags):
    names = open_options(uses, flags)
    if not names:
        return ()
    effects = []
    if names & {'os.O_RDONLY', 'os.O_RDWR'}:
        effects.append('read')
    if names & {'os.O_WRONLY', 'os.O_RDWR', 'os.O_CREATE', 'os.O_TRUNC'}:
        effects.append('write')
    return effects


def nio_operand(method, role):
    if method in ('list', 'newDirectoryStream'):
        return operand('directory', 'entries')
    if method in ('walk', 'find', 'walkFileTree'):
        return operand('path', 'subtree')
    if method in JAVA_DIRS:
        return operand('directory', 'ancestors' if method == 'createDirectories' else 'node')
    if method in ('exists', 'readAttributes', 'delete', 'deleteIfExists', 'move', 'size'):
        return operand('path', 'node', role)
    if method == 'copy':
        return operand('path', 'contents', role)
    return operand('file', 'node' if method in ('createFile', 'isRegularFile') else 'contents')


def go_operand(name, role=None):
    method = name.rpartition('.')[2]
    if method in GO_LIST or method == 'Glob':
        return operand('directory', 'entries')
    if method in ('Walk', 'WalkDir', 'RemoveAll'):
        return operand('path', 'subtree')
    if method in ('Mkdir', 'MkdirAll', 'MkdirTemp', 'TempDir'):
        return operand('directory', 'ancestors' if method == 'MkdirAll' else 'node')
    if method in ('TempFile', 'CreateTemp'):
        return operand('file')
    if method in ('Stat', 'Lstat', 'Readlink', 'ReadLink', 'Remove', 'Rename', 'Chtimes', 'Chmod',
                  'Chown', 'Open', 'OpenFile'):
        return operand('path', 'node', role)
    return operand('file', 'contents', role)


def file_effects(uses, n, obj, method):
    name = qualified_call(uses, obj, method) if uses.java else go_call(uses, n, obj, method)
    args = arguments(n)
    emitted = False
    moving = [] if name in ('os.Rename', NIO + 'move') else None

    def report(arg, kind, categories, domain=None, label=name, ref=None, role=None, relation=None):
        nonlocal emitted
        ref = ref or uses.operand(arg)
        if not ref or ref.category not in categories:
            return
        if ref.alternatives:
            # A branch can join a derived child path and a direct filename.
            # The root designation belongs to each value independently.
            for value in ref.values:
                report(arg, kind, categories, domain, label, ref._replace(value=value, alternatives=()), role, relation)
            return
        if not uses.java and kind == 'write' and len(ref.shape) > 1 and ref.shape[1] in ('File', 'ReadDirFile'):
            return
        # A pre-existing os.File or Java Path field already has a file slot.
        # For a string, track a separate logical resource behind the value.
        if ref.category in ('stream', 'path') and domain != 'directory':
            domain = ref.value.get('resourceKind', 'file')
        elif not uses.java and ref.category == 'file' and domain != 'directory':
            # A named handle already has its own slot. An unsupplied
            # parameter or a factory result still requires a file domain.
            if 'owner' in ref.value or 'result' in ref.value:
                domain = 'file'
            elif uses.g.ids.get(ref.value.get('symbol'), {}).get('slot', {}).get('kind') == 'file':
                domain = None
        if ref.value.get('resourceKind') == 'directory':
            domain = 'directory'
        if relation:
            # io/fs paths are relative to their virtual filesystem, not
            # independent local paths. The handle stays the argument site.
            ref = ref._replace(value=project(ref.value, 'directory', relation))
        description = nio_operand(method, role) if uses.java else go_operand(label, role)
        operation = uses.send(n, ref, kind, label, False, argument=arg, resource=domain, operand=description)
        if moving is not None and ref.value:
            moving.append(operation)
        if not uses.java:
            uses.go.files.consume(uses, n, arg, ref, operation)
        emitted = True

    if uses.java:
        if name != NIO + method or method not in JAVA_FILES and method not in JAVA_DIRS:
            return
        kind, minimum, maximum = JAVA_FILES.get(method) or JAVA_DIRS[method]
        if len(args) < minimum or maximum and len(args) > maximum:
            return
        pair = method in ('copy', 'move')
        report(args[0], kind, ('file', 'path'), 'directory' if method in JAVA_DIRS else 'file',
               role='source' if pair else None)
        if pair:
            report(args[1], 'write', ('file', 'path'), 'file', role='destination')
    elif name in GO_PATHS or name in GO_DIRS:
        kind, count = GO_PATHS.get(name) or GO_DIRS[name]
        if len(args) != count:
            return
        temporary = name in ('os.MkdirTemp', 'os.CreateTemp', 'io/ioutil.TempDir', 'io/ioutil.TempFile')
        for effect in open_flags(uses, args[1]) if kind == 'flags' else (kind,):
            report(args[0], effect, ('string',), 'directory' if name in GO_DIRS else 'file',
                   role='source' if name == 'os.Rename' else None, relation='child' if temporary else None)
        if name == 'os.Rename':
            report(args[1], kind, ('string',), 'file', role='destination')
    elif name in GO_FS:
        if len(args) == GO_FS[name] and filesystem(root := uses.operand(args[0])):
            report(args[0], 'read', ('path',), 'directory', ref=root, relation=joined(args[1:2]))
    elif name in GO_STREAMS:
        count, *effects = GO_STREAMS[name]
        if len(args) == count:
            for arg, kind in zip(args, effects):
                role = ('source' if kind == 'read' else 'destination') if len(effects) > 1 else None
                report(arg, kind, ('file', 'stream'), role=role)
    elif obj and not name:
        if method not in GO_FILE and method not in ('Open', 'ReadFile', 'Glob', 'ReadLink', 'Lstat'):
            return
        ref = uses.operand(obj)
        if filesystem(ref):
            if len(args) == 1 and (method == 'Open' or method in FS_METHODS.get(filesystem(ref), ())):
                report(obj, 'read', ('path',), 'directory', 'io/fs.' + filesystem(ref) + '.' + method,
                       ref, relation=joined(args))
            return emitted
        if not ref or ref.category not in ('file', 'stream') or method not in GO_FILE:
            return
        kind, arity = GO_FILE[method]
        if len(args) != arity:
            return
        label = 'os.File.' + method
        if len(ref.shape) > 1:
            if method not in ('Stat', 'Read') and not (method == 'ReadDir' and ref.shape[1] == 'ReadDirFile'):
                return
            label = 'io/fs.' + ref.shape[1] + '.' + method
        pair = method in ('WriteTo', 'ReadFrom')
        role = ('source' if kind == 'read' else 'destination') if pair else None
        report(obj, kind, ('file', 'stream'), 'directory' if method in GO_LIST else None, label, ref, role)
        if pair:
            report(args[0], 'write' if method == 'WriteTo' else 'read', ('file', 'stream'), label=label,
                   role='destination' if role == 'source' else 'source')
    if moving is not None:
        entry_transfer(moving)
    return emitted
