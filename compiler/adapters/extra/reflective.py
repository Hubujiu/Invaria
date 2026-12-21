"""Small closed families of recognisable reflective source forms.

Resolve against the ordinary project catalog, never by looking up a bare
method name across the repository. Only the dispatch syntax is consumed.
All actual arguments remain in the normal walk for effect classification.
"""

from syntax import field, first, text


def children(n):
    return [c for c in n.named_children if 'comment' not in c.type] if n else []


def single(n):
    parts = children(n)
    return parts[0] if len(parts) == 1 else None


def literal(n):
    if not n:
        return
    if n.type == 'simple_symbol':
        value = text(n)[1:]
    elif n.type in ('string', 'string_literal', 'encapsed_string') and single(n):
        value = text(single(n))
        if text(n) not in ('"' + value + '"', "'" + value + "'"):
            return
    else:
        return
    if value.isidentifier():
        return value


def args(n):
    return children(field(n, 'arguments'))


def csharp(n):
    selector = field(n, 'function')
    if not selector or selector.type != 'member_access_expression' or text(field(selector, 'name')) != 'Invoke':
        return
    lookup = field(selector, 'expression')
    if not lookup or lookup.type != 'invocation_expression' or len(args(lookup)) != 1:
        return
    operation = field(lookup, 'function')
    if (
        not operation
        or operation.type != 'member_access_expression'
        or text(field(operation, 'name')) != 'GetMethod'
    ):
        return
    kind = field(operation, 'expression')
    if not kind or kind.type != 'typeof_expression':
        return
    cls = field(kind, 'type')
    if not cls or cls.type != 'identifier':
        return
    params = args(n)
    if len(params) != 2 or text(single(params[0])) != 'null':
        return
    array = single(params[1])
    if not array or array.type != 'array_creation_expression' or text(field(array, 'type')) != 'object[]':
        return
    entries = first(array, 'initializer_expression')
    if entries and (name := literal(single(args(lookup)[0]))):
        return (text(cls), name), children(entries), [selector], 'Type.GetMethod'


def php(n):
    func = field(n, 'function')
    if text(func).lower() not in ('call_user_func', '\\call_user_func') or not args(n):
        return
    callback = single(args(n)[0])
    if not callback or callback.type != 'array_creation_expression':
        return
    items = children(callback)
    if len(items) != 2 or not all(c.type == 'array_element_initializer' for c in items):
        return
    cls = single(items[0])
    if not cls or cls.type != 'class_constant_access_expression' or len(children(cls)) != 2:
        return
    obj, constant = children(cls)
    if obj.type != 'name' or text(constant).lower() != 'class':
        return
    if name := literal(single(items[1])):
        return (text(obj), name), [single(arg) for arg in args(n)[1:]], [func, callback], 'call_user_func'


def ruby(n):
    recv, func = field(n, 'receiver'), field(n, 'method')
    if (
        not recv
        or recv.type not in ('constant', 'self')
        or text(func) not in ('public_send', 'send', '__send__')
    ):
        return
    params = args(n)
    if not params or field(n, 'block'):
        return
    if name := literal(params[0]):
        return (text(recv), name), params[1:], [recv, func], text(func)


def signature(lang, definition, caller, actual):
    parameters = children(field(definition, 'parameters'))
    if len(parameters) != len(actual) or not caller:
        return False
    if lang == 'ruby':
        return (
            definition.type == 'singleton_method'
            and text(field(definition, 'object')) == 'self'
            and all(p.type == 'identifier' for p in parameters)
            and all(a and a.type in ('identifier', 'integer', 'string', 'true', 'false') for a in actual)
        )
    flags = {text(k).lower() for k in definition.named_children if 'modifier' in k.type}
    container = definition.parent.parent
    class_flags = {text(k).lower() for k in container.named_children if 'modifier' in k.type}
    if (
        'static' not in flags
        or 'public' not in flags
        or container.type != 'class_declaration'
        or ('static' if lang == 'csharp' else 'final') not in class_flags
    ):
        return False
    types = {text(field(p, 'name')): text(field(p, 'type')) for p in children(field(caller.node, 'parameters'))}
    for param, arg in zip(parameters, actual):
        if not arg or any('modifier' in k.type for k in param.named_children):
            return False
        expected = text(field(param, 'type'))
        if expected not in ('int', 'bool', 'string') or arg.type not in ('identifier', 'variable_name'):
            return False
        if types.get(text(arg)) != expected:
            return False
    return True


patterns = {
    'csharp': ('invocation_expression', csharp),
    'php': ('function_call_expression', php),
    'ruby': ('call', ruby),
}


def bind(resolver, fn, body, context, skip, definitions):
    u = resolver.u
    if u.lang not in patterns or not fn or (u.lang == 'php' and 'call_user_func' in u.imports):
        return
    kind, parse = patterns[u.lang]
    stack = [body]
    while stack:
        n = stack.pop()
        if n in skip:
            continue
        if n.type == kind and (matched := parse(n)):
            path, params, consumed, method = matched
            where = u.site(n)
            target, _ = resolver.find(path, context, where)
            definition = definitions.get(target) if isinstance(target, str) else None
            if definition and signature(u.lang, definition, fn, params):
                where['proof'] = dict(kind='reflection', detail=method + ' · ' + '.'.join(path))
                resolver.g.ref(where, fn.symbol, target, 'call')
                skip.update(consumed)
        stack.extend(reversed(n.named_children))
