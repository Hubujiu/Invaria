"""Known System.IO signatures. A path value never proves a file identity."""
from csharp import clean
from csharp_types import Shape, STRING, by_reference, last_name, positions
from package_types import Origin
from resource_operands import joined, operand, project
from syntax import field, text


# Position, direction and arity are part of the contract. Path constants
# yield an unnamed observation only. No paths are evaluated or opened.
FILE = {
    'ReadAllText': ('read', 1, 2), 'ReadAllLines': ('read', 1, 2), 'ReadLines': ('read', 1, 2),
    'ReadAllBytes': ('read', 1, 1), 'Exists': ('read', 1, 1), 'OpenRead': ('read', 1, 1),
    'OpenText': ('read', 1, 1), 'GetAttributes': ('read', 1, 1), 'GetLastWriteTime': ('read', 1, 1),
    'WriteAllText': ('write', 2, 3), 'AppendAllText': ('write', 2, 3), 'WriteAllBytes': ('write', 2, 2),
    'WriteAllLines': ('write', 2, 3), 'AppendAllLines': ('write', 2, 3), 'AppendAllBytes': ('write', 2, 2),
    'Open': ('mode', 2, 4), 'CreateText': ('write', 1, 1), 'AppendText': ('write', 1, 1), 'OpenWrite': ('write', 1, 1),
    'Delete': ('write', 1, 1), 'Create': ('write', 1, 4), 'SetAttributes': ('write', 2, 2),
    'Copy': ('read', 2, 3), 'Move': ('write', 2, 3), 'Replace': ('write', 3, 4)
}
FILE.update({name+'Async': (kind, minimum, maximum+1)
             for name, (kind, minimum, maximum) in FILE.items()
             if name.startswith(('ReadAll', 'WriteAll', 'AppendAll', 'ReadLines'))})
DIRECTORY = {
    'GetFiles': ('read', 1, 3), 'GetDirectories': ('read', 1, 3), 'GetFileSystemEntries': ('read', 1, 3),
    'EnumerateFiles': ('read', 1, 3), 'EnumerateDirectories': ('read', 1, 3),
    'EnumerateFileSystemEntries': ('read', 1, 3), 'Exists': ('read', 1, 1),
    'CreateDirectory': ('write', 1, 2), 'Delete': ('write', 1, 2), 'Move': ('write', 2, 2)
}
OPEN = {'Open': 'FileStream', 'OpenRead': 'FileStream', 'OpenWrite': 'FileStream', 'Create': 'FileStream',
        'OpenText': 'StreamReader', 'CreateText': 'StreamWriter', 'AppendText': 'StreamWriter'}
HANDLES = {
    'System.IO.FileStream': {
        'Read': ('read', (1, 3)), 'ReadByte': ('read', (0,)), 'ReadAsync': ('read', (1, 2, 3, 4)),
        'Write': ('write', (1, 3)), 'WriteByte': ('write', (1,)), 'WriteAsync': ('write', (1, 2, 3, 4)),
        'SetLength': ('write', (1,)), 'Flush': ('write', (0, 1)), 'FlushAsync': ('write', (0, 1))
    },
    'System.IO.StreamReader': {
        'Read': ('read', (0, 1, 3)), 'ReadLine': ('read', (0,)), 'ReadToEnd': ('read', (0,)),
        'ReadAsync': ('read', (1, 2, 3)), 'ReadBlock': ('read', (1, 3)), 'ReadBlockAsync': ('read', (1, 2, 3)),
        'ReadLineAsync': ('read', (0, 1)), 'ReadToEndAsync': ('read', (0, 1))
    },
    'System.IO.StreamWriter': {
        'Write': ('write', (1, 2, 3, 4)), 'WriteLine': ('write', (0, 1, 2, 3, 4)),
        'WriteAsync': ('write', (1, 2, 3)), 'WriteLineAsync': ('write', (0, 1, 2, 3)),
        'Flush': ('write', (0,)), 'FlushAsync': ('write', (0, 1))
    },
    'System.IO.FileInfo': {
        'Open': ('mode', (1, 2, 3)), 'AppendText': ('write', (0,)),
        'OpenRead': ('read', (0,)), 'OpenText': ('read', (0,)), 'OpenWrite': ('write', (0,)),
        'Create': ('write', (0,)), 'Delete': ('write', (0,)), 'CreateText': ('write', (0,))
    }
}


def argument(arg):
    return next((c for c in reversed(arg.children) if 'comment' not in c.type), None)


def select(args, name, index=0):
    for arg in args:
        if last_name(field(arg, 'name')) == name:
            return argument(arg)
    if index < len(args) and not field(args[index], 'name'):
        return argument(args[index])


# Only path-based construction opens a file. A FileInfo is a descriptor
# and wrapping a stream transfers its origin without opening another file.
PREFIXES = {
    'System.IO.FileStream': (
        ('path', 'mode', 'access', 'share', 'bufferSize', 'useAsync'),
        ('path', 'mode', 'access', 'share', 'bufferSize', 'options'),
        ('path', 'options')),
    'System.IO.StreamReader': (
        ('path', 'encoding', 'detectEncodingFromByteOrderMarks', 'bufferSize'),
        ('path', 'detectEncodingFromByteOrderMarks'), ('path', 'options'),
        ('path', 'encoding', 'detectEncodingFromByteOrderMarks', 'options')),
    'System.IO.StreamWriter': (
        ('path', 'append', 'encoding', 'bufferSize'), ('path', 'encoding', 'options'), ('path', 'options')),
    'System.IO.FileInfo': (('fileName',),),
    'System.IO.File.Open': (('path', 'mode', 'access', 'share'), ('path', 'options')),
    'System.IO.FileInfo.Open': (('mode', 'access', 'share'), ('options',))
}
WRAPPERS = {
    'System.IO.StreamReader': (('stream', 'encoding', 'detectEncodingFromByteOrderMarks', 'bufferSize', 'leaveOpen'),
                               ('stream', 'detectEncodingFromByteOrderMarks')),
    'System.IO.StreamWriter': (('stream', 'encoding', 'bufferSize', 'leaveOpen'),)
}
COPIES = {
    ('System.IO.FileInfo', 'CopyTo'): (('destFileName', 'overwrite'),),
    ('System.IO.FileStream', 'CopyTo'): (('destination', 'bufferSize'),),
    ('System.IO.FileStream', 'CopyToAsync'): (('destination', 'bufferSize', 'cancellationToken'),
                                              ('destination', 'cancellationToken'))
}
MODES = {'Open': 'read', 'Create': 'write', 'CreateNew': 'write', 'Append': 'write',
         'OpenOrCreate': 'write', 'Truncate': 'write'}


def bind_arguments(signatures, args, optional=False):
    if not args or any(by_reference(a) for a in args):
        return
    for names in signatures:
        if len(args) > len(names):
            continue
        order = positions(names if optional else names[:len(args)], args)
        if order and 0 in order:
            return {names[i]: argument(a) for i, a in zip(order, args)}


def enum_member(scope, node, api):
    node = clean(node)
    if node and node.type in ('identifier', 'member_access_expression'):
        obj = field(node, 'expression')
        name = last_name(field(node, 'name') if obj else node)
        if scope.api(obj, name, node) == api:
            return name


def mode_effect(scope, bound):
    # An open of an existing file need not write it. A write-only access
    # cannot explain a read either. Unresolved modes and flags (including
    # the FileOptions overload) still allow a later consumer to use the path.
    mode = enum_member(scope, bound.get('mode'), 'System.IO.FileMode')
    if mode == 'Open':
        if 'access' in bound and enum_member(scope, bound['access'], 'System.IO.FileAccess') not in ('Read', 'ReadWrite'):
            return
        if 'options' in bound or 'useAsync' in bound and bound['useAsync'].type != 'boolean_literal':
            return
    return MODES.get(mode)


def derived(base, shape, domain, relation=None):
    def tag(value):
        return project(value, domain, relation)
    # Combining a path changes its relation, not which invocation supplied
    # the base. A merged or mutable origin has already lost that proof.
    return Origin(tag(base.value), shape, alternatives=tuple(map(tag, base.alternatives)), producer=base.producer)


def constructor(scope, shape, args, depth, call=None):
    api = shape.name
    wrapper = bind_arguments(WRAPPERS.get(api, ()), args, optional=True)
    bound = bind_arguments(PREFIXES[api], args)
    if not wrapper and not bound or api == 'System.IO.FileStream' and len(args) < 2:
        return
    first = wrapper['stream'] if wrapper else bound.get('path') or bound['fileName']
    base = scope.operand(first, depth+1)
    if wrapper and base.category == 'file' and base.shape.name == 'System.IO.FileStream':
        return base.project(shape)
    if not bound or base.category != 'string' or not base.value:
        return
    if call and api != 'System.IO.FileInfo':
        if api == 'System.IO.FileStream':
            kind = mode_effect(scope, bound)
        else:
            kind = 'read' if api == 'System.IO.StreamReader' else 'write'
        if kind:
            scope.observe(call, base, kind, api + '.new', argument=first, domain='file',
                          operand=operand('file', 'contents'))
        else:
            scope.problem(call, 'Unresolved C# file opening options')
    return derived(base, shape, 'file')


def open_arguments(api, args):
    if api == 'System.IO.File' and len(args) < 2:
        return
    return bind_arguments(PREFIXES[api + '.Open'], args)


def effect(scope, api, kind, args):
    if kind != 'mode':
        return kind
    bound = open_arguments(api, args)
    if bound:
        return mode_effect(scope, bound)


def path_result(scope, api, method, args, depth, obj=None):
    if any(by_reference(a) for a in args):
        return
    relation = None
    if api == 'System.IO.Path' and method in ('Combine', 'Join') and len(args) >= 2:
        parts = list(map(argument, args))
        if any(field(a, 'name') for a in args):
            if len(args) > 4:
                return
            order = positions(('path1', 'path2', 'path3', 'path4')[:len(args)], args)
            if not order:
                return
            parts = [part for _, part in sorted(zip(order, parts))]
        shape, domain, first = STRING, 'directory', parts[0]
        relation = joined(parts[1:], resets=method == 'Combine')
    elif api == 'System.IO.Path' and method == 'GetDirectoryName' and len(args) == 1:
        shape, domain, first, relation = STRING, 'directory', select(args, 'path'), 'parent'
    elif api == 'System.IO.Path' and method in ('GetFullPath', 'TrimEndingDirectorySeparator') and len(args) == 1:
        shape, domain, first = STRING, None, select(args, 'path')
    elif method == 'CopyTo' and not api and obj:
        source = scope.operand(obj, depth+1)
        if source.category != 'file' or source.shape.name != 'System.IO.FileInfo':
            return
        bound = bind_arguments(COPIES[source.shape.name, method], args)
        if not bound:
            return
        # FileInfo.CopyTo returns the destination, never the original file.
        shape, domain, first = source.shape, 'file', bound['destFileName']
    elif method in OPEN:
        shape = Shape('file', 'System.IO.' + OPEN[method])
        if api == 'System.IO.File':
            if method == 'Open':
                bound = open_arguments(api, args)
                if not bound:
                    return
                first = bound['path']
            else:
                _, minimum, maximum = FILE[method]
                if not minimum <= len(args) <= maximum:
                    return
                first = select(args, 'path')
            domain = 'file'
        elif not api and obj:
            base = scope.operand(obj, depth+1)
            if base.category == 'file' and base.shape.name == 'System.IO.FileInfo' and \
                    len(args) in HANDLES[base.shape.name][method][1] and (
                    method != 'Open' or open_arguments(base.shape.name, args)):
                return base.project(shape)
            return
        else:
            return
    else:
        return
    base = scope.operand(first, depth+1)
    if base.category == 'string' and base.value:
        return derived(base, shape, domain, relation)


def observe_handle(scope, call, ref, kind, label, argument, role=None):
    for value in ref.values:
        # A parameter or result can lack a concrete slot. The known stream
        # operation still requires a file, even with no incoming caller.
        domain = value.get('resourceKind') or (None if 'symbol' in value else 'file')
        action = 'node' if label == 'System.IO.FileInfo.Delete' else 'contents'
        source = Origin(value, ref.shape, producer=ref.producer if not ref.alternatives else None)
        scope.observe(call, source, kind, label, argument=argument, domain=domain,
                      operand=operand('file', action, role))


def copy_effect(scope, call, receiver, obj, method, args):
    api = receiver.shape.name
    bound = bind_arguments(COPIES[api, method], args)
    if not bound:
        return
    arg = bound.get('destFileName') or bound['destination']
    dest = scope.operand(arg)
    path = api == 'System.IO.FileInfo'
    if path and dest.category != 'string' or not path and (
            dest.category != 'file' or dest.shape.name != 'System.IO.FileStream'):
        return
    label = api + '.' + method
    if receiver.value:
        observe_handle(scope, call, receiver, 'read', label, obj, 'source')
    if dest.value:
        if path:
            scope.observe(call, dest, 'write', label, argument=arg, domain='file',
                          operand=operand('file', 'contents', 'destination'))
        else:
            observe_handle(scope, call, dest, 'write', label, arg, 'destination')
    # Keep an unresolved call alongside any identified side of the copy.
    return bool(receiver.value and dest.value)


def file_operand(scope, directory, method, args, role):
    # The signature selects the object. A Path.Combine input may later
    # identify a directory carrier even for a file operation.
    if directory:
        action = 'node'
        if method == 'CreateDirectory':
            action = 'ancestors'
        elif method == 'Delete' and len(args) == 2:
            recursive = clean(select(args, 'recursive', 1))
            action = {'true': 'subtree', 'false': 'node'}.get(text(recursive), 'unknown')
        elif method.startswith(('Get', 'Enumerate')):
            action = 'entries'
            if len(args) == 3:
                # Both SearchOption and EnumerationOptions are legal.
                # An unknown choice cannot prove a shallow listing.
                option = enum_member(scope, select(args, 'searchOption', 2), 'System.IO.SearchOption')
                action = {'AllDirectories': 'subtree', 'TopDirectoryOnly': 'entries'}.get(option, 'unknown')
        return operand('directory', action, role)
    if method in ('GetAttributes', 'SetAttributes', 'GetLastWriteTime'):
        return operand('path')
    action = 'node' if method in ('Exists', 'Delete', 'Move', 'Replace') else 'contents'
    return operand('file', action, role)


def file_effect(scope, call, api, method, args, receiver, obj):
    if any(by_reference(a) for a in args):
        return
    if api in ('System.IO.File', 'System.IO.Directory'):
        directory = api == 'System.IO.Directory'
        contract = (DIRECTORY if directory else FILE).get(method)
        if not contract or not contract[1] <= len(args) <= contract[2]:
            return
        kind = effect(scope, api, contract[0], args)
        if not kind:
            return
        if method in ('Copy', 'Move', 'Replace'):
            names = ('sourceDirName', 'destDirName') if directory else ('sourceFileName', 'destFileName')
            if method == 'Replace':
                names = ('sourceFileName', 'destinationFileName', 'destinationBackupFileName')
        else:
            names = ('path',)
        reported = False
        for index, name in enumerate(names):
            arg = select(args, name, index)
            ref = scope.operand(arg)
            if ref.category == 'string' and ref.value:
                role = ('source', 'destination', 'backup')[index] if len(names) > 1 else None
                scope.observe(call, ref, kind if not index else 'write', api + '.' + method,
                              argument=arg, domain='directory' if directory else 'file',
                              operand=file_operand(scope, directory, method, args, role))
                reported = True
        return reported
    if receiver.category == 'file' and (receiver.shape.name, method) in COPIES:
        return copy_effect(scope, call, receiver, obj, method, args)
    if receiver.category == 'file' and receiver.value:
        contract = HANDLES.get(receiver.shape.name, {}).get(method)
        if contract and len(args) in contract[1]:
            kind = effect(scope, receiver.shape.name, contract[0], args)
            if not kind:
                return
            observe_handle(scope, call, receiver, kind, receiver.shape.name + '.' + method, obj)
            return True
