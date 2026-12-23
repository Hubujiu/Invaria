"""Local evidence for paths whose type or persistent name is implicit."""
import ast
from collections import defaultdict
from .bindings import binding, origin, standard


PATH = {'pathlib.Path','pathlib.PosixPath','pathlib.WindowsPath'}


def path_source(scope, path):
    """A single Path(x) or fspath(x) still names x. A join does not."""
    for _ in range(12):
        scope, source = origin(scope,path)
        if not (isinstance(source,ast.Call) and len(source.args)==1 and not source.keywords and
                standard(scope,source.func) in PATH | {'os.fspath'}):
            return scope,source
        path = source.args[0]
    return scope,None


def captured(flow, path):
    """The same constructor input can be stored after its first path use.

    Keep only the final local version. A branch can initialize or replace
    the local before both uses. Neither a previous version nor a nested
    binding can identify the persisted path.
    """
    if not flow.uses.saved_paths:
        return
    scope, source = path_source(flow.scope,path)
    if scope is not flow.scope or not isinstance(source, ast.Name):
        return
    saved = flow.uses.saved_paths.get(source.id)
    if saved and source.id not in scope.masked and source.lineno > saved[0]:
        return saved[1]


def remember(flow, path, slot):
    """Record a unique constructor store, not a write to its contents."""
    scope, source = path_source(flow.scope,path)
    if scope is not flow.scope or not isinstance(source, ast.Name):
        return
    name = source.id
    if scope.scope.star or name in flow.outer_writes or name not in scope.scope.parameters:
        return
    cutoff = 0
    if binding(scope, name) is not scope:
        # Only compare uses after *all* assignments, including the end of
        # an enclosing branch or loop. Unknown writes invalidate the match.
        count = 1
        for stmt in flow.node.body:
            for item in ast.walk(stmt):
                if isinstance(item,ast.Name) and item.id == name and isinstance(item.ctx,ast.Store):
                    count += 1
                    cutoff = stmt.end_lineno
        if count != len(scope.scope.names[name]) or source.lineno <= cutoff:
            return
    # Two persistent names for a single input need independent evidence.
    saved = flow.uses.saved_paths
    saved[name] = (cutoff,slot) if name not in saved else None


def forward(flow, call):
    """An extra path witness never gives the callee an actual stream."""
    if not flow.uses.saved_paths or not flow.uses.handles:
        return
    target = flow.symbol(call.func)
    if not target:
        return
    def send(arg, index):
        slot = captured(flow,arg)
        if slot and slot.handle:
            value = dict(slot.value(),resourceKind='file',pathOnly=True)
            flow.emit(call,'argument',value,index=index,to=target['symbol'],
                      **({'imported':True} if target.get('imported') else {}))
    for index, arg in enumerate(call.args):
        if isinstance(arg,ast.Starred):
            break
        send(arg,index)
    for arg in call.keywords:
        if arg.arg:
            send(arg.value,arg.arg)


def local_calls(node):
    """Exclude other lexical scopes and bindings local to comprehensions."""
    stack = list(node.body)
    while stack:
        item = stack.pop()
        if isinstance(item,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef,ast.Lambda,
                            ast.GeneratorExp,ast.ListComp,ast.SetComp,ast.DictComp)):
            continue
        if isinstance(item,ast.Call):
            yield item
        stack.extend(ast.iter_child_nodes(item))


def identity(flow, path):
    """Use a declaration or its exact initializer, never expression text."""
    if saved := captured(flow,path):
        return saved.ident
    scope, source = path_source(flow.scope,path)
    if isinstance(source,ast.Name):
        if owner := binding(scope,source.id):
            return owner,source.id
    elif isinstance(source,ast.Attribute):
        if slot := scope.flow.uses.field(source):
            return slot.ident
    elif source is not path:
        return source


def stat_test(flow, test):
    """A standard predicate can supply the type of an actual stat result."""
    kind = {'stat.S_ISREG':'file','stat.S_ISDIR':'directory'}.get(standard(flow.scope,test.func))
    if kind and len(test.args) == 1 and not test.keywords:
        scope, mode = origin(flow.scope,test.args[0])
        if isinstance(mode,ast.Attribute) and mode.attr == 'st_mode':
            scope, source = origin(scope,mode.value)
            if scope is flow.scope and isinstance(source,ast.Call):
                return source,kind


def domains(flow, node, path, explicit):
    """An existence check or rename alone cannot tell files from directories.

    A separate, typed operation on the same value in this lexical scope
    can justify a candidate. Conflicting or absent evidence leaves the call
    at the normal unresolved boundary.
    """
    if flow.uses.path_domains is None:
        roles = flow.uses.path_domains = defaultdict(set)
        for call in local_calls(flow.node):
            if test := stat_test(flow,call):
                source, kind = test
                roles[source].add(kind)
            for arg, kind, *_ in explicit(flow,call):
                if (source := identity(flow,arg)) is not None:
                    roles[source].add(kind)
    roles = flow.uses.path_domains
    return roles.get(identity(flow,path),set()) | roles.get(node,set())
