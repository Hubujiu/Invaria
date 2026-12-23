"""Generator creation and advancement are separate Python operations."""
import ast
from .bindings import origin, standard


def defer(scope, declaration, declare, dependencies):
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
    scope.flow.emit(node,'store',dict(symbol=body['id'],declared=True),to=producer,
                    channel='iterator',key='async' if isinstance(node,ast.AsyncFunctionDef) else 'sync')
    scope.caller = body['id']


def consume(flow, expr, *, site=None, asynchronous=False, acquire=True, source_scope=None):
    """Only emit a use. The host still has to find a matching generator result.

    iter(), aiter() and enumerate() construct iterators. Follow the original
    input only when there is an independent operation that asks for an item.
    """
    site = site or expr
    scope = source_scope or flow.scope
    for _ in range(8):
        scope, expr = origin(scope,expr)
        if not isinstance(expr,ast.Call) or not expr.args or isinstance(expr.args[0],ast.Starred):
            break
        name = standard(scope,expr.func)
        if not ((len(expr.args)==1 and not expr.keywords and
                 name == ('builtins.aiter' if asynchronous else 'builtins.iter')) or
                (not asynchronous and name == 'builtins.enumerate' and len(expr.args)<=2)):
            break
        acquire, expr = True, expr.args[0]
    value = scope.flow.value(expr)
    if acquire and (method := scope.instance_method(expr,'__aiter__' if asynchronous else '__iter__')):
        value = dict(result=method)
    if value and ('owner' in value or 'result' in value or 'registry' in value):
        flow.emit(site,'invoke',value,channel='iterator',key='async' if asynchronous else 'sync',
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
    elif (name in COLLECT and len(node.args)==1) or (name == 'builtins.sum' and len(node.args)<=2):
        consume(flow,node.args[0],site=node)


def awaited(flow, node):
    # anext returns an awaitable. Constructing one does not resume the body.
    scope, call = origin(flow.scope,node.value)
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
