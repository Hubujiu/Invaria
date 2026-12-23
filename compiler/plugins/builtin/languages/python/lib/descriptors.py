"""Source-backed descriptor bindings. Every implicit dispatch remains open."""
import ast
from collections import defaultdict
from .bindings import standard


def accepts(fn, count):
    params = fn.args
    positional = len(params.posonlyargs) + len(params.args)
    return (positional - len(params.defaults) <= count <= positional
            and all(x is not None for x in params.kw_defaults))


def property_call(scope, expr):
    if (not isinstance(expr, ast.Call) or len(expr.args) > 4 or
            standard(scope, expr.func) != 'builtins.property'):
        return
    keys = ('fget', 'fset', 'fdel', 'doc')
    args = dict(zip(keys, expr.args))
    for arg in expr.keywords:
        if arg.arg not in keys or arg.arg in args:
            return
        args[arg.arg] = arg.value
    result = {}
    for key, value in args.items():
        if key == 'doc' or isinstance(value, ast.Constant) and value.value is None:
            continue
        fn = isinstance(value, ast.Name) and scope.implementations.get(value.id)
        if (not fn or fn.decorator_list or fn.lineno >= expr.lineno or
                not accepts(fn, 2 if key == 'fset' else 1)):
            return
        result[key[1:]] = scope.defs[fn]['id']
    return result


def decorated_property(scope, members):
    result = {}
    for fn in members:
        if len(fn.decorator_list) != 1:
            return
        dec = fn.decorator_list[0]
        if not result:
            if standard(scope, dec) != 'builtins.property':
                return
            key = 'get'
        elif (isinstance(dec, ast.Attribute) and isinstance(dec.value, ast.Name) and
              dec.value.id == fn.name and dec.attr in ('setter','deleter')):
            key = 'set' if dec.attr == 'setter' else 'del'
        else:
            return
        if key in result or not accepts(fn, 2 if key == 'set' else 1):
            return
        result[key] = scope.defs[fn]['id']
    return result


def prepare(scope, node):
    """Record the binding convention only for an unambiguous local definition."""
    scope.descriptors, scope.static_methods = {}, {}
    if node.decorator_list or node.keywords or scope.scope.star:
        return
    by_name = defaultdict(list)
    for fn in scope.method_scopes:
        by_name[fn.name].append(fn)
    for name, methods in by_name.items():
        if len(methods) != len(scope.scope.names[name]):
            continue
        prop = decorated_property(scope, methods)
        if prop:
            scope.descriptors[name] = prop
            for fn in methods:
                scope.method_scopes[fn].flow.bound_decorator = True
        if len(methods)==1 and len(methods[0].decorator_list)==1:
            fn = methods[0]
            if name in scope.contexts:
                scope.method_scopes[fn].flow.bound_decorator = True
            elif standard(scope, fn.decorator_list[0])=='builtins.staticmethod':
                scope.static_methods[name] = scope.defs[fn]['id']
    for name, expr in scope.initializers.items():
        prop = property_call(scope, expr)
        if prop:
            scope.descriptors[name] = prop


def evaluate(flow, node, problem):
    owner = flow.uses.receiver(node.value)
    if not owner or node.attr not in owner.descriptors:
        return
    entry = owner.descriptors[node.attr]
    parent, value = flow.assignments.get(node, (node, None))
    if isinstance(parent, ast.AnnAssign) and parent.value is None:
        # An annotation evaluates the receiver, but never calls the setter.
        return True

    def invoke(site, key):
        read = key == 'get'
        issue = problem(site, flow.scope.caller, 'dynamic-dispatch', 'Property evaluation can invoke a descriptor')
        issue['subject']['propertyOperation'] = 'read' if read else 'write'
        issue['reason']['code'] = 'ACCESSOR_' + key.upper()
        target = entry.get(key)
        if not target:
            return
        guards = flow.scope.providers.guards(target, member=node.attr, deleting=key=='del')
        if not guards:
            return
        flow.emit(site, 'invoke', dict(symbol=target, declared=True), guards=guards)
        if key == 'set' and value is not None:
            flow.emit(site, 'argument', flow.value(value), index=1, to=target, declared=True, guards=guards)

    if isinstance(node.ctx, ast.Load) or isinstance(parent, ast.AugAssign):
        invoke(node, 'get')
    if isinstance(node.ctx, ast.Store):
        # Different targets on one assignment need distinct evidence sites.
        single = not isinstance(parent, ast.Assign) or parent.targets == [node]
        invoke(parent if single else node, 'set')
    elif isinstance(node.ctx, ast.Del):
        invoke(node, 'del')
    return True
