"""Generator creation and advancement are separate Python operations."""
import ast
from .bindings import origin, standard
from .facts_python import Scope


def imported_before(scope, node):
    """An import in a class body runs only when that statement is reached.

    A decorator above it can still see a different global of the same name.
    Inside a nested function, module imports may run before the first call
    even if they appear after that function's definition.
    """
    source, root = origin(scope,node)
    while isinstance(root,ast.Attribute):
        source, root = origin(source,root.value)
    if not isinstance(root,ast.Name):
        return False
    while scope is not source:
        if not scope.is_class:
            return True
        scope = scope.parent
    return any(isinstance(stmt,(ast.Import,ast.ImportFrom)) and
               (stmt.lineno,stmt.col_offset) < (root.lineno,root.col_offset) and
               any((alias.asname or alias.name.partition('.')[0])==root.id for alias in stmt.names)
               for stmt in source.scope.direct)


def contexts(scope):
    """Resolve decorators where they execute, including the class namespace.

    Register only a single, matching contextlib decorator on a generator.
    An arbitrary wrapper need not preserve either the protocol or receiver.
    """
    result = {}
    if scope.scope.star:
        return result
    for name, node in scope.implementations.items():
        if len(node.decorator_list)!=1 or len(scope.scope.names[name])!=1 or name in scope.flow.outer_writes:
            continue
        asynchronous = isinstance(node,ast.AsyncFunctionDef)
        api = 'contextlib.asynccontextmanager' if asynchronous else 'contextlib.contextmanager'
        decorator = node.decorator_list[0]
        if (standard(scope,decorator)==api and imported_before(scope,decorator)
                and Scope(scope.scope.src,node).generator):
            result[name] = 'async-enter' if asynchronous else 'enter'
    return result


def defer(scope, declaration, declare, dependencies, context=None):
    """Keep arguments on the producer. Only a consumer can enter the suite."""
    node = scope.flow.node
    if not scope.scope.generator:
        return
    # The first statement can itself be a decorated definition. Its
    # decorators run within the deferred suite and must fit the body span.
    first = node.body[0]
    first = (getattr(first, 'decorator_list', ()) or (first,))[0]
    args = ast.arguments(posonlyargs=[],args=[],kwonlyargs=[],kw_defaults=[],defaults=[])
    suite = ast.copy_location(ast.FunctionDef(name='<generator>',args=args,body=node.body,
                                               decorator_list=[],returns=None,type_comment=None,type_params=[]),node)
    suite.lineno, suite.col_offset = first.lineno, first.col_offset
    body = declare(suite,declaration['name']+'.<generator>','function',False)
    producer = body['inlineIn'] = declaration['id']
    dependencies.setdefault(producer,set()).add(body['id'])
    dependencies.setdefault(body['id'],set()).add(producer)
    protocol = context or ('async' if isinstance(node,ast.AsyncFunctionDef) else 'sync')
    scope.flow.emit(node,'store',dict(symbol=body['id'],declared=True),to=producer,
                    channel='iterator',key=protocol)
    scope.caller = body['id']


def enter(flow, expr, asynchronous):
    """Entering one context consumes that value, never its 'as' binding."""
    source = flow.saved(expr,expr)
    value = flow.deferred_source(source)
    if value:
        flow.emit(expr,'invoke',value,channel='iterator',key='async-enter' if asynchronous else 'enter',
                  **flow.producer(source,value),
                  expression=flow.scope.scope.src.expr(expr)[:360])


def consume(flow, expr, *, site=None, asynchronous=False, acquire=True, source_scope=None):
    """Only emit a use. The host still has to find a matching generator result.

    iter(), aiter() and enumerate() construct iterators. Follow the original
    input only when there is an independent operation that asks for an item.
    """
    site = site or expr
    scope = source_scope or flow.scope
    for _ in range(8):
        scope, expr = origin(scope,scope.flow.saved(expr,site if scope is flow.scope else None))
        if not isinstance(expr,ast.Call) or not expr.args or isinstance(expr.args[0],ast.Starred):
            break
        name = standard(scope,expr.func)
        if not ((len(expr.args)==1 and not expr.keywords and
                 name == ('builtins.aiter' if asynchronous else 'builtins.iter')) or
                (not asynchronous and name == 'builtins.enumerate' and len(expr.args)<=2)):
            break
        acquire, expr = True, expr.args[0]
    value = scope.flow.deferred_source(expr)
    if acquire and (method := scope.instance_method(expr,'__aiter__' if asynchronous else '__iter__')):
        value = dict(result=method)
    if value:
        flow.emit(site,'invoke',value,channel='iterator',key='async' if asynchronous else 'sync',
                  **flow.producer(expr,value,scope),
                  expression=flow.scope.scope.src.expr(site)[:360])


# These builtins consume their iterable argument. Functions returning
# iterators (for example zip and map) are deliberately absent.
COLLECT = {'builtins.'+name for name in ('list','tuple','dict','set','frozenset','sorted','all','any','min','max')}


def call(flow, node):
    if isinstance(node.func,ast.Attribute) and node.func.attr in ('__next__','send'):
        arity = 1 if node.func.attr=='send' else 0
        if not node.keywords and len(node.args)==arity:
            consume(flow,node.func.value,site=node,acquire=False)
        return
    if not node.args or isinstance(node.args[0],ast.Starred):
        return
    name = standard(flow.scope,node.func)
    if name == 'builtins.next' and len(node.args)<=2 and not node.keywords:
        consume(flow,node.args[0],site=node,acquire=False)
    elif name=='collections.OrderedDict' and len(node.args)==1 and imported_before(flow.scope,node.func):
        consume(flow,node.args[0],site=node)
    elif (name in COLLECT and len(node.args)==1) or (name == 'builtins.sum' and len(node.args)<=2):
        consume(flow,node.args[0],site=node)


def awaited(flow, node):
    # anext returns an awaitable. Constructing one does not resume the body.
    scope, call = origin(flow.scope,flow.saved(node.value))
    if not isinstance(call,ast.Call):
        return
    if standard(scope,call.func)=='builtins.anext' and len(call.args) in (1,2) and not call.keywords:
        source = call.args[0]
    elif isinstance(call.func,ast.Attribute) and call.func.attr in ('__anext__','asend'):
        arity = 1 if call.func.attr=='asend' else 0
        if call.keywords or len(call.args)!=arity:
            return
        source = call.func.value
    else:
        return
    consume(flow,source,site=node,asynchronous=True,acquire=False,source_scope=scope)
