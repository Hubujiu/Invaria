"""Known System.IO signatures. A path value never proves a file identity."""
from csharp_types import Shape, STRING, last_name
from package_types import Origin
from syntax import field


# Position, direction and arity are part of the contract. Path constants
# yield an unnamed observation only. No paths are evaluated or opened.
FILE = {
    'ReadAllText': ('read', 1, 2), 'ReadAllLines': ('read', 1, 2), 'ReadLines': ('read', 1, 2),
    'ReadAllBytes': ('read', 1, 1), 'Exists': ('read', 1, 1), 'OpenRead': ('read', 1, 1),
    'OpenText': ('read', 1, 1), 'GetAttributes': ('read', 1, 1), 'GetLastWriteTime': ('read', 1, 1),
    'WriteAllText': ('write', 2, 3), 'AppendAllText': ('write', 2, 3), 'WriteAllBytes': ('write', 2, 2),
    'WriteAllLines': ('write', 2, 3), 'AppendAllLines': ('write', 2, 3), 'AppendAllBytes': ('write', 2, 2),
    'CreateText': ('write', 1, 1), 'AppendText': ('write', 1, 1), 'OpenWrite': ('write', 1, 1),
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
OPEN = {'OpenRead': 'FileStream', 'OpenWrite': 'FileStream', 'Create': 'FileStream',
        'OpenText': 'StreamReader', 'CreateText': 'StreamWriter', 'AppendText': 'StreamWriter'}
HANDLES = {
    'System.IO.FileStream': {
        'Read': ('read', (1, 3)), 'ReadByte': ('read', (0,)), 'ReadAsync': ('read', (1, 2, 3, 4)),
        'Write': ('write', (1, 3)), 'WriteByte': ('write', (1,)), 'WriteAsync': ('write', (1, 2, 3, 4)),
        'SetLength': ('write', (1,)), 'Flush': ('write', (0, 1)), 'FlushAsync': ('write', (0, 1))
    },
    'System.IO.StreamReader': {
        'Read': ('read', (0, 1, 3)), 'ReadLine': ('read', (0,)), 'ReadToEnd': ('read', (0,)),
        'ReadLineAsync': ('read', (0, 1)), 'ReadToEndAsync': ('read', (0, 1))
    },
    'System.IO.StreamWriter': {
        'Write': ('write', (1, 2, 3, 4)), 'WriteLine': ('write', (0, 1, 2, 3, 4)),
        'WriteAsync': ('write', (1, 2, 3)), 'WriteLineAsync': ('write', (0, 1, 2, 3)),
        'Flush': ('write', (0,)), 'FlushAsync': ('write', (0, 1))
    },
    'System.IO.FileInfo': {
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


def path_result(scope, api, method, args, depth):
    if not args:
        return
    if api == 'System.IO.Path' and method in ('Combine', 'Join') and len(args) >= 2:
        shape, domain, first = STRING, 'directory', select(args, 'path1')
    elif api == 'System.IO.Path' and method in ('GetFullPath', 'TrimEndingDirectorySeparator') and len(args) == 1:
        shape, domain, first = STRING, None, select(args, 'path')
    elif api == 'System.IO.File' and method in OPEN and len(args) == 1:
        shape, domain, first = Shape('file', 'System.IO.' + OPEN[method]), 'file', select(args, 'path')
    elif api in HANDLES and method == 'new':
        shape, domain, first = Shape('file', api), 'file', select(args, 'fileName' if api == 'System.IO.FileInfo' else 'path')
    else:
        return
    base = scope.operand(first, depth+1)
    if base.category != 'string' or not base.value:
        return
    value = base.value
    if domain and not value.get('literal'):
        value = {**value, 'resourceKind': value.get('resourceKind', domain)}
    return Origin(value, shape)


def file_effect(scope, call, api, method, args, receiver, obj):
    if api in ('System.IO.File', 'System.IO.Directory'):
        directory = api == 'System.IO.Directory'
        contract = (DIRECTORY if directory else FILE).get(method)
        if not contract or not contract[1] <= len(args) <= contract[2]:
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
                scope.observe(call, ref, contract[0] if not index else 'write', api + '.' + method,
                              argument=arg, domain='directory' if directory else 'file')
                reported = True
        return reported
    if receiver.category == 'file' and receiver.value:
        contract = HANDLES.get(receiver.shape.name, {}).get(method)
        if contract and len(args) in contract[1]:
            domain = receiver.value.get('resourceKind') or ('file' if receiver.value.get('literal') else None)
            scope.observe(call, receiver, contract[0], receiver.shape.name + '.' + method, argument=obj, domain=domain)
            return True
