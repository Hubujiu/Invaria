"""Open resource observations at resolved Python path APIs."""
import ast
from .bindings import binding, origin, standard


OPEN = {'builtins.open', 'io.open'}
PATH = {'pathlib.Path', 'pathlib.PosixPath', 'pathlib.WindowsPath'}
OS_PATH = {
    'os.makedirs': ('name','directory','write'),
    'os.mkdir': ('path','directory','write'),
    'os.rmdir': ('path','directory','write'),
    'os.listdir': ('path','directory','read'),
    'os.scandir': ('path','directory','read'),
    'os.remove': ('path','file','write'),
    'os.unlink': ('path','file','write'),
}
MEMBERS = {'open','read_text','read_bytes','write_text','write_bytes','mkdir','rmdir','iterdir','unlink'}


def argument(call, index, name):
    if any(isinstance(arg, ast.Starred) for arg in call.args) or any(not kw.arg for kw in call.keywords):
        return
    values = [kw.value for kw in call.keywords if kw.arg == name]
    if index < len(call.args):
        values.append(call.args[index])
    return values[0] if len(values) == 1 else None


def mode_flags(scope, call, index=1):
    """A plus permits both operations. 'r+' does not itself create a file."""
    if any(isinstance(arg, ast.Starred) for arg in call.args) or any(not kw.arg for kw in call.keywords):
        return
    if len(call.args) <= index and not any(kw.arg == 'mode' for kw in call.keywords):
        return {'r'}
    _, mode = origin(scope, argument(call, index, 'mode'))
    if mode is not None and not isinstance(mode, ast.Constant):
        return
    if mode is None or not isinstance(mode.value, str):
        return set()
    flags = set(mode.value)
    if (len(flags) != len(mode.value) or not flags <= set('rawx+bt') or
            len(flags & set('rawx')) != 1 or {'b', 't'} <= flags):
        return set()
    return flags


def modes(scope, call, index=1, *, explicit=False):
    flags = mode_flags(scope, call, index)
    # The unknown mode supplies no evidence of a write at open(). A later
    # explicit write on the resulting handle witnesses its own intent.
    if flags is None and explicit:
        return ('read','write')
    if not flags:
        return ()
    if '+' in flags:
        return ('read', 'write')
    return ('read',) if 'r' in flags else ('write',)


def path_object(flow, node, depth=0):
    if depth > 12:
        return False
    scope, node = origin(flow.scope, node)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        return path_object(scope.flow, node.left, depth+1)
    if isinstance(node, ast.Call):
        if standard(scope, node.func) in PATH:
            return True
        if isinstance(node.func, ast.Attribute) and node.func.attr == 'joinpath':
            return path_object(scope.flow, node.func.value, depth+1)
    if isinstance(node, ast.Attribute):
        item = scope.flow.uses.field(node)
        return bool(item and item.path)
    return False


def derived(flow, node):
    """Return the witnessed base of a constructed path and whether it is a directory."""
    def join(parts):
        # A later absolute component discards the previous base. Do not
        # evaluate or concatenate components, including environment values.
        if not parts or any(isinstance(arg,ast.Starred) for arg in parts):
            return
        for index in range(len(parts)-1,0,-1):
            _, value = origin(flow.scope,parts[index])
            if isinstance(value,ast.Constant) and isinstance(value.value,str):
                if value.value.startswith(('/','\\')) or value.value[1:2] == ':':
                    return parts[index], index < len(parts)-1
        return parts[0], len(parts) > 1

    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div) and path_object(flow, node.left):
        return join([node.left,node.right])
    if not isinstance(node, ast.Call):
        return
    name = standard(flow.scope, node.func)
    if name in PATH or name in ('os.path.join', 'os.fspath', 'os.path.abspath', 'os.path.realpath'):
        return join(node.args)
    elif (isinstance(node.func, ast.Attribute) and node.func.attr == 'joinpath' and
          path_object(flow, node.func.value)):
        return join([node.func.value,*node.args])


def opening(flow, call):
    if isinstance(call, ast.Call):
        if standard(flow.scope,call.func) in OPEN:
            return argument(call,0,'file'), 1
        if isinstance(call.func,ast.Attribute) and call.func.attr == 'open' and path_object(flow,call.func.value):
            return call.func.value, 0


def value_kind(scope, value):
    """Exclude only known non-path values. bytes and PathLike remain viable."""
    _, value = origin(scope, value)
    if isinstance(value, ast.Constant):
        return {type(None):'null', bool:'boolean', int:'number', float:'number', complex:'number'}.get(type(value.value))
    if (isinstance(value, ast.UnaryOp) and isinstance(value.op,(ast.UAdd,ast.USub))
            and isinstance(value.operand,ast.Constant) and isinstance(value.operand.value,(int,float,complex))):
        return 'number'
    if isinstance(value,(ast.Tuple,ast.List,ast.Dict,ast.Set,ast.ListComp,ast.SetComp,ast.DictComp)):
        return 'collection'


def reference(flow, path):
    if path is None:
        return
    slot = flow.uses.lookup(path)
    if slot and slot.protocol:
        return
    _, source = origin(flow.scope, path)
    if isinstance(source, ast.Constant) and not isinstance(source.value, (str, bytes)):
        # open also accepts an integer descriptor, which is not a path.
        return
    return flow.value(path) or dict(literal=True)


def via_handle(flow, node, arg, action, method, *, serializer=False):
    """A path string cannot supply the stream required by a serializer."""
    if arg is None:
        return False
    scope, source = origin(flow.scope,arg)
    if (isinstance(source,ast.Name) and source.id in scope.context_bindings and
            binding(scope,source.id) is scope):
        # Only an actual file context manager is known to return itself.
        scope, source = origin(scope, scope.initializers.get(source.id))
    slot = scope.flow.uses.lookup(source)
    if slot and slot.handle and action in slot.protocol.actions:
        flow.uses.operation(node,slot.value(),action,method,argumentSite=flow.at(arg))
        return True
    opened = opening(scope.flow,source)
    if opened:
        path, index = opened
        if not serializer and scope is flow.scope and modes(scope,source,index):
            # This scope already observes the same access at open().
            return False
        value = reference(scope.flow,path)
        if value and action in modes(scope,source,index,explicit=True):
            flow.uses.operation(node,value,action,method,argumentSite=flow.at(arg),
                                resourceKind=value.get('resourceKind','file'))
            return True
    elif serializer and isinstance(source,ast.Name) and source.id in scope.scope.parameters:
        # For a parameter, linking must still witness the file operation on
        # the supplied declaration. Passing a string never supplies it.
        flow.emit(node,'receiver',scope.flow.value(source),method=action)
        return True
    return False


def observe(flow, node):
    """An unnamed or opaque path still leaves a frontier, never a made-up ID."""
    if node in flow.uses.handles:
        return
    domain = 'file'
    name = standard(flow.scope, node.func)
    if name in ('json.load','json.dump'):
        load = name == 'json.load'
        via_handle(flow,node,argument(node,0 if load else 1,'fp'),
                   'read' if load else 'write',name,serializer=True)
        return
    if name in OPEN:
        path, actions, method = argument(node,0,'file'), modes(flow.scope,node), 'open'
    elif name in OS_PATH:
        key, domain, action = OS_PATH[name]
        path, method, actions = argument(node, 0, key), name, (action,)
    elif (isinstance(node.func, ast.Attribute) and node.func.attr in MEMBERS and
          path_object(flow, node.func.value)):
        path, method = node.func.value, node.func.attr
        if method in ('mkdir','rmdir','iterdir'):
            domain = 'directory'
        actions = modes(flow.scope, node, 0) if method == 'open' else (
            'read' if method in ('read_text','read_bytes','iterdir') else 'write',)
    else:
        return
    if not actions or not (value := reference(flow,path)):
        return
    domain = value.get('resourceKind',domain)
    for action in actions:
        flow.uses.operation(node, value, action, method, resourceKind=domain, argumentSite=flow.at(path))
