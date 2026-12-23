"""Open resource observations at resolved Python path APIs."""
import ast
from .bindings import binding, member_change, origin, standard, unchanged
from .local_paths import choices
from . import path_roles
from .path_roles import PATH


OPEN = {'builtins.open', 'io.open'}
OS_PATH = {
    'os.makedirs': ('name','directory','write'),
    'os.mkdir': ('path','directory','write'),
    'os.rmdir': ('path','directory','write'),
    'os.listdir': ('path','directory','read'),
    'os.scandir': ('path','directory','read'),
    'os.remove': ('path','file','write'),
    'os.unlink': ('path','file','write'),
    'os.path.isfile': ('path','file','read'),
    'os.path.isdir': ('s','directory','read'),
}
MEMBERS = {'open','read_text','read_bytes','write_text','write_bytes','mkdir','rmdir','iterdir','unlink',
           'is_file','is_dir','touch'}
PATH_METADATA = {'stat','lstat','exists','rename','replace'}
METADATA = {'os.path.exists','os.path.lexists','os.stat','os.lstat'}
MOVES = {'os.rename','os.replace','shutil.move'}


def argument(call, index, name):
    if any(isinstance(arg, ast.Starred) for arg in call.args) or any(not kw.arg for kw in call.keywords):
        return
    values = [kw.value for kw in call.keywords if kw.arg == name]
    if index < len(call.args):
        values.append(call.args[index])
    return values[0] if len(values) == 1 else None


def accepts(call, positional=(), keywords=()):
    """Reject dynamic unpacking and invalid or conflicting argument slots."""
    if len(call.args) > len(positional) or any(isinstance(arg,ast.Starred) for arg in call.args):
        return False
    allowed = set(positional[len(call.args):]) | set(keywords)
    for key in call.keywords:
        if key.arg not in allowed:
            return False
        allowed.remove(key.arg)
    return True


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
            return not node.keywords and not any(value_kind(scope,arg) for arg in node.args)
        if isinstance(node.func, ast.Attribute) and node.func.attr in ('joinpath','expanduser','absolute','resolve'):
            return path_method(scope.flow,node.func,depth+1)
    if isinstance(node, ast.Attribute):
        item = scope.flow.uses.field(node)
        return bool(item and item.path)
    return False


def path_method(flow, method, depth=0):
    """The receiver must be an actual pathlib value with an intact method."""
    if not path_object(flow,method.value,depth):
        return False
    scope = flow.scope
    if not all(unchanged(scope,cls+'.'+method.attr) for cls in PATH):
        return False
    key = path_roles.identity(flow,method.value)
    if key is not None:
        while scope:
            for change in scope.scope.member_changes:
                base, member = member_change(scope,change)
                if member in (None,method.attr) and path_roles.identity(scope.flow,base) == key:
                    return False
            scope = scope.parent
    return True


def bound(flow, call, methods):
    """Follow a simple bound-method alias in the current lexical scope."""
    scope, attr = origin(flow.scope,call.func)
    if (scope is flow.scope and isinstance(attr,ast.Attribute) and attr.attr in methods
            and path_method(flow,attr)):
        return attr


def absolute(scope, node):
    """Look through path constructors without evaluating their arguments."""
    pending, seen = [(scope,node)], set()
    while pending:
        scope, value = origin(*pending.pop())
        if value in seen:
            continue
        if len(seen) >= 64:
            return None
        seen.add(value)
        if isinstance(value,ast.Constant) and isinstance(value.value,(str,bytes)):
            text = value.value.decode('latin-1') if isinstance(value.value,bytes) else value.value
            if text.startswith(('/','\\')) or text[1:2] == ':':
                return True
            if '..' in text.replace('\\','/').split('/'):
                # The logical root may no longer contain this child.
                return None
        elif isinstance(value,ast.Call):
            name = standard(scope,value.func)
            if name in ('os.path.abspath','os.path.realpath') and value.args:
                return True
            if name in PATH or name in ('os.fspath','os.path.join'):
                pending.extend((scope,arg) for arg in value.args)
            elif (isinstance(value.func,ast.Attribute) and value.func.attr in ('joinpath','absolute','resolve')
                  and path_method(scope.flow,value.func)):
                if value.func.attr != 'joinpath':
                    return True
                pending.extend((scope,arg) for arg in (value.func.value,*value.args))
        elif (isinstance(value,ast.BinOp) and isinstance(value.op,ast.Div)
              and path_object(scope.flow,value.left)):
            pending.extend(((scope,value.left),(scope,value.right)))
    return False


def project(value, relation):
    if not relation:
        return value
    inner = value.get('pathRelation')
    if inner == 'reset' or relation == 'reset':
        relation = 'reset'
    elif inner == 'outside' or relation == 'outside':
        relation = 'outside'
    elif inner and inner != relation:
        relation = 'derived'
    return dict(value,resourceKind='directory',pathRelation=relation)


def assigned(flow, expr, site, returned=False):
    path = derived(flow, expr)
    if returned and not path:
        return ()
    root, relation = path or (expr, None)
    return [(source, project(value, relation) if value else None)
            for source, value in choices(flow, root, site, returned)]


def derived(flow, node):
    """Return a witnessed base and the lexical relationship of a suffix."""
    def suffix(parts):
        if not parts:
            return
        depth = 0
        for part in parts:
            _, value = origin(flow.scope,part)
            if not isinstance(value,ast.Constant) or not isinstance(value.value,(str,bytes)):
                return 'derived'
            text = value.value.decode('latin-1') if isinstance(value.value,bytes) else value.value
            if any(c in text for c in ('\\',':','\0')):
                return 'derived'
            for segment in text.split('/'):
                if not segment or segment == '.':
                    continue
                depth += -1 if segment == '..' else 1
                if depth < 0:
                    return 'outside'
        return 'child' if depth else 'derived'

    def join(parts):
        # A later absolute component discards the previous base. Do not
        # evaluate or concatenate components, including environment values.
        if not parts or any(isinstance(arg,ast.Starred) for arg in parts):
            return
        uncertain = False
        for index in range(len(parts)-1,0,-1):
            reset = absolute(flow.scope,parts[index])
            if reset is None:
                uncertain = True
            if reset:
                break
        else:
            index = 0
        # Preserve a named replacement as its own input. With an absolute
        # literal we have only negative evidence about the earlier base.
        if index:
            replacement = parts[index]
            if (isinstance(replacement,ast.Call) and standard(flow.scope,replacement.func) in PATH
                    and len(replacement.args) == 1 and not replacement.keywords):
                replacement = replacement.args[0]
            if isinstance(replacement,ast.Constant):
                return parts[0], 'reset'
        relation = suffix(parts[index+1:])
        if not uncertain or relation == 'outside':
            return parts[index], relation

    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div) and path_object(flow, node.left):
        return join([node.left,node.right])
    if not isinstance(node, ast.Call):
        return
    name = standard(flow.scope, node.func)
    if name in PATH or name in ('os.path.join', 'os.fspath', 'os.path.abspath', 'os.path.realpath','os.path.expanduser'):
        return join(node.args)
    elif (isinstance(node.func, ast.Attribute) and node.func.attr in ('joinpath','expanduser','absolute','resolve')
          and path_method(flow,node.func)):
        if node.func.attr == 'joinpath':
            return join([node.func.value,*node.args])
        return node.func.value, None


def opening(flow, call):
    if isinstance(call, ast.Call):
        if standard(flow.scope,call.func) in OPEN:
            # A custom opener can ignore the supplied path.
            if not accepts(call,('file','mode','buffering','encoding','errors','newline','closefd','opener')):
                return
            _, custom = origin(flow.scope,argument(call,7,'opener'))
            if custom is not None and not (isinstance(custom,ast.Constant) and custom.value is None):
                return
            if (path := argument(call,0,'file')) is not None and not value_kind(flow.scope,path):
                return path, 1
        if method := bound(flow,call,('open',)):
            return method.value, 0


def value_kind(scope, value):
    """Exclude only known non-path values. bytes and PathLike remain viable."""
    scope, value = origin(scope, value)
    if isinstance(value,ast.Call) and standard(scope,value.func) == 'os.open':
        return 'number'
    if isinstance(value, ast.Constant):
        return {type(None):'null', bool:'boolean', int:'number', float:'number', complex:'number'}.get(type(value.value))
    if (isinstance(value, ast.UnaryOp) and isinstance(value.op,(ast.UAdd,ast.USub))
            and isinstance(value.operand,ast.Constant) and isinstance(value.operand.value,(int,float,complex))):
        return 'number'
    if isinstance(value,(ast.Tuple,ast.List,ast.Dict,ast.Set,ast.ListComp,ast.SetComp,ast.DictComp)):
        return 'collection'


def reference(flow, path, domain='file'):
    if path is None:
        return
    slot = flow.uses.lookup(path)
    if slot and (slot.protocol or slot.nonpath):
        return
    if value_kind(flow.scope, path):
        # Several os functions also accept integer descriptors.
        return
    if (saved := path_roles.captured(flow,path)) and (not saved.handle or domain == 'file'):
        return saved.value()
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
        flow.uses.operation(node,slot.value(),action,method,argumentSite=flow.at(arg),
                            operand=dict(object='file',action='contents'))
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
                                operand=dict(object='file',action='contents'),
                                resourceKind=value.get('resourceKind','file'))
            return True
    elif serializer and isinstance(source,ast.Name) and source.id in scope.scope.parameters:
        # For a parameter, linking must still witness the file operation on
        # the supplied declaration. Passing a string never supplies it.
        flow.emit(node,'receiver',scope.flow.value(source),method=action)
        return True
    return False


def creates(scope, flags, depth=0):
    """An open descriptor alone is not evidence of changing the file."""
    if depth > 12:
        return False
    scope, flags = origin(scope,flags)
    if isinstance(flags,ast.BinOp) and isinstance(flags.op,ast.BitOr):
        return creates(scope,flags.left,depth+1) or creates(scope,flags.right,depth+1)
    return standard(scope,flags) in ('os.O_CREAT','os.O_TRUNC')


def explicit(flow, node, name=None):
    """Yield the path, type, operation and API for each typed endpoint."""
    name = name or standard(flow.scope,node.func)
    if name in OPEN:
        opened = opening(flow,node)
        if opened:
            yield opened[0], 'file', modes(flow.scope,node), 'open'
    elif name in OS_PATH:
        key, domain, action = OS_PATH[name]
        if name in ('os.path.isfile','os.path.isdir') and not accepts(node,(key,)):
            return
        if (path := argument(node,0,key)) is not None:
            yield path, domain, (action,), name
    elif name in ('os.open','os.truncate'):
        opening_fd = name == 'os.open'
        params = ('path','flags','mode') if opening_fd else ('path','length')
        if not accepts(node,params,('dir_fd',) if opening_fd else ()):
            return
        path, option = argument(node,0,'path'), argument(node,1,params[1])
        if path and option and (not opening_fd or creates(flow.scope,option)):
            yield path, 'file', ('write',), name
    elif name == 'shutil.copyfile' and accepts(node,('src','dst'),('follow_symlinks',)):
        src, dst = argument(node,0,'src'), argument(node,1,'dst')
        if src and dst:
            yield src, 'file', ('read',), name
            yield dst, 'file', ('write',), name
    elif attr := bound(flow,node,MEMBERS):
        path, method = attr.value, attr.attr
        if method in ('is_dir','is_file') and not accepts(node,(),('follow_symlinks',)):
            return
        if method == 'touch' and not accepts(node,('mode','exist_ok')):
            return
        domain = 'directory' if method in ('mkdir','rmdir','iterdir','is_dir') else 'file'
        actions = modes(flow.scope,node,0) if method == 'open' else (
            'read' if method in ('read_text','read_bytes','iterdir','is_file','is_dir') else 'write',)
        yield path, domain, actions, method


def untyped(flow, node, name):
    """Metadata and moves also apply to directories. Never infer the type
    from a path's spelling or assume that two endpoints have the same root.
    """
    if name in METADATA:
        keys = ('dir_fd','follow_symlinks') if name == 'os.stat' else ('dir_fd',) if name == 'os.lstat' else ()
        if accepts(node,('path',),keys):
            yield argument(node,0,'path'), 'read', name
    elif name in MOVES:
        valid = (accepts(node,('src','dst','copy_function')) if name == 'shutil.move' else
                 accepts(node,('src','dst'),('src_dir_fd','dst_dir_fd')))
        if valid:
            src, dst = argument(node,0,'src'), argument(node,1,'dst')
            if src and dst:
                yield src, 'write', name
                yield dst, 'write', name
    elif attr := bound(flow,node,PATH_METADATA):
        method = attr.attr
        if method in ('rename','replace'):
            if accepts(node,('target',)) and (dst := argument(node,0,'target')):
                yield attr.value, 'write', method
                yield dst, 'write', method
        elif accepts(node,(),() if method == 'lstat' else ('follow_symlinks',)):
            yield attr.value, 'read', method


def operand(scope, node, method, domain, role):
    """Describe the operation independently from its possible nominal root."""
    if method in ('open','read_text','read_bytes','write_text','write_bytes',
                  'os.open','os.truncate','shutil.copyfile'):
        action = 'contents'
    elif method in ('iterdir','os.listdir','os.scandir'):
        action = 'entries'
    elif method == 'os.makedirs':
        action = 'ancestors'
    elif method == 'mkdir':
        action = 'unknown'
        if accepts(node,('mode','parents','exist_ok')):
            parents = argument(node,1,'parents')
            if parents is None:
                action = 'node'
            else:
                _, value = origin(scope,parents)
                if isinstance(value,ast.Constant) and isinstance(value.value,bool):
                    action = 'ancestors' if value.value else 'node'
    else:
        action = 'node'
    item = dict(object=domain,action=action)
    if role:
        item['role'] = role
    return item


def observe(flow, node):
    """An unnamed or opaque path still leaves a frontier, never a made-up ID."""
    if node in flow.uses.handles:
        return
    name = standard(flow.scope, node.func)
    if name in ('json.load','json.dump'):
        load = name == 'json.load'
        via_handle(flow,node,argument(node,0 if load else 1,'fp'),
                   'read' if load else 'write',name,serializer=True)
        return

    def emit(path, domain, actions, method, role=None, untyped_path=False):
        if not actions or not (value := reference(flow,path,domain)):
            return
        # For a bound method the earlier receiver is outside the call.
        # Its local alias is the witness at this operation.
        site = path if (path.lineno,path.col_offset) >= (node.lineno,node.col_offset) else node.func
        source = path
        if site is path and value.get('literal'):
            options = assigned(flow,path,node)
            if options and options[0][1]:
                source, value = options[0]
        spec = operand(flow.scope,node,method,'path' if untyped_path else domain,role)
        transfer = dict(transfersEntry=True) if role and untyped_path and method != 'shutil.move' else {}
        for action in actions:
            flow.uses.operation(node,value,action,method,producer=source,
                                operand=spec,
                                resourceKind=value.get('resourceKind',domain),argumentSite=flow.at(site),**transfer)

    roles = ('source','destination')
    for index,endpoint in enumerate(explicit(flow,node,name)):
        emit(*endpoint,role=roles[index] if name == 'shutil.copyfile' else None)
    endpoints = list(untyped(flow,node,name))
    if not endpoints:
        return
    types = [path_roles.domains(flow,node if method in ('stat','lstat','os.stat','os.lstat') else None,path,explicit)
             for path,_,method in endpoints]
    if len(types) == 2 and name != 'shutil.move':
        # A successful rename transfers one entry. shutil.move may instead
        # move the source *into* an existing destination directory.
        types = [types[0] | types[1]] * 2
    for index,((path,action,method), kinds) in enumerate(zip(endpoints,types)):
        role = roles[index] if len(endpoints) == 2 else None
        if len(kinds) == 1:
            emit(path,next(iter(kinds)),(action,),method,role,True)
        elif path is not None:
            # A child operation already refers to its logical directory
            # root even when the entry being inspected has no known type.
            if kind := (flow.value(path) or {}).get('resourceKind'):
                emit(path,kind,(action,),method,role,True)
            elif action == 'write':
                # A move of unknown type can affect either a file or a
                # directory. Do not turn a path argument into a memory write.
                emit(path,'path',(action,),method,role,True)
