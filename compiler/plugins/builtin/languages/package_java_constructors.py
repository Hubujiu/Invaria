"""Open Java constructor calls, including explicit delegation within a class."""
from graph import cst_fingerprint
from package_go import arguments
from package_java import ITERABLE, ITERATORS
from package_java_iteration import implicit_initialization, local_class, site
from package_java_overloads import select
from syntax import field, first, text


def construct(scope, n, flow):
    lexical = scope.uses.java_scope
    iteration = lexical.index.iteration
    g, caller = scope.uses.g, scope.caller
    iterator = False
    if n.type == 'explicit_constructor_invocation':
        token = field(n, 'constructor')
        if text(token) != 'this' or scope.fn.type != 'constructor_declaration' or \
                n.parent != scope.body or not lexical.frames or not lexical.known(lexical.frames[0].key):
            return
        body = scope.fn.parent
    else:
        # Keep the constructor site distinct from any chained method call.
        token = field(n, 'type')
        if not token:
            return
        if any(c.type == '.' for c in n.children):
            # expr.new Inner(...) needs the expression's enclosing instance.
            g.problem({**site(scope, token), 'from': caller}, 'Qualified inner class constructor', 'dynamic-dispatch')
            return
        anonymous = first(n, 'class_body')
        if anonymous:
            iteration.anonymous[n] = scope
            declaration = iteration.allocation(scope, n)
        else:
            declaration = local_class(scope, token)
        if not declaration:
            return
        body, roles = declaration
        iterator = bool(roles & (ITERATORS | {ITERABLE}))
        if (iterator or first(body, 'constructor_declaration')) and implicit_initialization(body):
            reason = 'Iterator initialization' if iterator else 'Object initialization'
            g.problem({**site(scope, field(n, 'arguments') or n), 'from': caller},
                      reason + ' may execute additional code', 'unmodeled-boundary')
        if anonymous:
            iteration.initializers(scope, body)
            return
    constructors = [m for m in body.named_children if m.type == 'constructor_declaration']
    if not constructors and n.type == 'object_creation_expression':
        return
    target = select(lexical, n, [lexical.index.declarations.members.get(fn) for fn in constructors])
    kind = 'iterator constructor' if iterator else 'constructor'
    at = {**site(scope, token), 'expressionHash': cst_fingerprint(n)}
    if not target or target == caller and n.type == 'explicit_constructor_invocation':
        g.problem({**at, 'from': caller}, 'Unknown ' + kind, 'dynamic-dispatch')
        return
    g.problem({**at, 'from': caller}, 'Declared ' + kind, 'dynamic-dispatch')
    g.depend(caller, target)
    flow.send(at, 'invoke', dict(symbol=target, declared=True))
    flow.arguments(at, arguments(n), dict(to=target, declared=True))
