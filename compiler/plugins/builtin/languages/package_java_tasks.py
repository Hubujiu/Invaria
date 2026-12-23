"""Executor submissions may run a task. Capturing or storing a task does not."""
from graph import cst_fingerprint
from package_flow import emit, unwrap
from package_go import arguments
from package_types import java_name, modifiers
from syntax import field, first, text


POOLS = {
    'java.util.concurrent.ThreadPoolExecutor': (5, 6, 7),
    'java.util.concurrent.ScheduledThreadPoolExecutor': (1, 2, 3),
}
CALLABLE, RUNNABLE = 'java.util.concurrent.Callable', 'java.lang.Runnable'


def initialized(uses, scope, expr):
    node = unwrap(expr)
    if not node:
        return None, None
    if node.type in ('object_creation_expression', 'lambda_expression'):
        return node, None
    lexical = uses.java_scope
    if node.type == 'identifier' and (binding := uses.local(text(node), node)):
        if scope.changed is None or text(node) in scope.changed:
            return None, None
        var = lexical.locals.get((None, binding.offset, text(node)))
        if var and var.type == 'variable_declarator':
            return unwrap(field(var, 'value')), None
        return None, None
    owner, var = lexical.member(node)
    if owner and lexical.known(owner) and 'final' in modifiers(var.parent):
        target = lexical.index.members[owner].get(text(field(var, 'name')))
        if target:
            return unwrap(field(var, 'value')), target
    return None, None


def allocated(uses, node):
    if node and node.type == 'object_creation_expression':
        typ = field(node, 'type')
        head = typ.named_children[0] if typ.type == 'generic_type' else typ
        if not uses.local(text(head).partition('.')[0], node):
            return java_name(typ, uses.imports, uses.hidden)


def submitted(uses, scope, n, obj, method, arities, at):
    if not obj or method not in ('execute', 'submit', 'schedule'):
        return
    args = arguments(n)
    if len(args) not in {'execute': (1,), 'submit': (1, 2), 'schedule': (3,)}[method]:
        return
    pool, owner = initialized(uses, scope, obj)
    kind = allocated(uses, pool)
    if kind not in POOLS or first(pool, 'class_body') or len(arguments(pool)) not in POOLS[kind]:
        return
    if method == 'schedule' and kind != 'java.util.concurrent.ScheduledThreadPoolExecutor':
        return
    task, carrier = initialized(uses, scope, args[0])
    if not task:
        return
    if task.type == 'lambda_expression':
        params = field(task, 'parameters')
        if not params or params.type == 'identifier' or any('comment' not in c.type for c in params.named_children):
            return
        target = scope.closures.get(task)
    else:
        interface = allocated(uses, task)
        if interface not in (CALLABLE, RUNNABLE) or arguments(task):
            return
        if interface == CALLABLE and (method == 'execute' or len(args) == 2):
            return
        operation = 'call' if interface == CALLABLE else 'run'
        matches = uses.anonymous.get(task, {}).get(operation, ())
        if len(matches) != 1 or arities.get(matches[0]) != 0:
            return
        target = matches[0]
    if not target:
        return
    for dependency in (owner, carrier, target):
        if dependency:
            uses.g.depend(uses.caller, dependency)
    # The pool's arguments are not the task's parameters. Emit only a
    # possible invocation; cancellation and rejection remain possible.
    fingerprint = cst_fingerprint(n)
    emit(uses.g, at, uses.caller, 'invoke', dict(symbol=target, declared=True), expressionHash=fingerprint)
    uses.g.problem({**at, 'from': uses.caller, 'expressionHash': fingerprint},
                   'Submitted task may run via ' + kind + '.' + method, 'dynamic-dispatch')
    return True
