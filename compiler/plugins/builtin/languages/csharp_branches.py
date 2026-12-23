"""C# Boolean inputs on resolved calls and lexical guards on stable formals."""
from hashlib import sha256

from csharp import clean, initializer, parameters
from csharp_io import argument
from csharp_types import BOOL, by_reference, known_type, last_name, modifiers, type_parameters
from syntax import field, first, text


LITERALS = {True: sha256(b'b:true').hexdigest(), False: sha256(b'b:false').hexdigest()}


def condition(scope, node, depth=0):
    """Return (slot, polarity). A literal has no source slot."""
    n = clean(node)
    if not n or n.has_error or depth > 24:
        return
    if n.type == 'boolean_literal':
        return None, text(n) == 'true'
    if n.type == 'identifier':
        name = last_name(n)
        binding = scope.lookup(name, n)
        if not binding or binding.offset or binding.block != scope.body or name in scope.unstable:
            return
        ref = binding.ref
        index = ref.value.get('index')
        if index is not None and ref.shape == BOOL and not ref.alternatives and \
                ref.value == dict(owner=scope.caller, index=index, stable=True):
            return index, True
    if n.type == 'prefix_unary_expression' and n.children[0].type == '!':
        part = next((c for c in n.named_children if 'comment' not in c.type), None)
        if inner := condition(scope, part, depth+1):
            return inner[0], not inner[1]
    if n.type == 'binary_expression' and text(field(n, 'operator')) in ('==', '!='):
        left, right = (condition(scope, field(n, side), depth+1) for side in ('left', 'right'))
        if left and right and (left[0] is None or right[0] is None):
            index = left[0] if right[0] is None else right[0]
            return index, (left[1] == right[1]) == (text(field(n, 'operator')) == '==')
    if n.type == 'is_pattern_expression':
        pattern = field(n, 'pattern')
        if pattern and pattern.type == 'constant_pattern' and (value := first(pattern, 'boolean_literal')):
            if inner := condition(scope, field(n, 'expression'), depth+1):
                return inner[0], inner[1] == (text(value) == 'true')


def actuals(scope, n, target, args, order, values):
    """Use the dispatcher's named-argument order, never a member spelling."""
    if not args or n.has_error or target.node.has_error or type_parameters(target.node):
        return
    params = parameters(target.node)
    if any(by_reference(a) for a in args) or any(modifiers(p) or initializer(p) or first(p, 'attribute_list')
                                               for p in params):
        return
    inputs = []
    for a, pos, value in zip(args, order, values):
        expected = target.ctx.shape(field(params[pos], 'type'))
        if expected != BOOL:
            if not known_type(expected) or value.shape != expected:
                return
            continue
        probe = condition(scope, argument(a))
        if not probe:
            if value.shape != BOOL:
                return
            continue
        index, positive = probe
        if index is None:
            inputs.append(dict(index=pos, literal=LITERALS[positive]))
        elif positive:
            # The existing slot protocol expresses unchanged forwarding.
            # An inverted or computed parameter keeps both paths possible.
            inputs.append(dict(index=pos, sourceIndex=index))
    for row in inputs:
        scope.g.data.setdefault('actuals', []).append({**scope.call_site(n), 'from': scope.caller,
                                                      'to': target.symbol, **row})


def abrupt(body):
    if body.type == 'block':
        body = next((c for c in reversed(body.named_children) if 'comment' not in c.type), None)
    return body and body.type in ('return_statement', 'throw_statement')


def required(scope, node, truth, depth=0):
    """Return only necessary conditions. A disjunction has no required true operand."""
    n = clean(node)
    if not n or depth > 24:
        return
    probe = condition(scope, n)
    if probe:
        if probe[0] is not None:
            yield probe[0], truth == probe[1]
    elif n.type == 'prefix_unary_expression' and n.children[0].type == '!':
        part = next((c for c in n.named_children if 'comment' not in c.type), None)
        yield from required(scope, part, not truth, depth+1)
    elif n.type == 'binary_expression' and text(field(n, 'operator')) == ('&&' if truth else '||') and \
            scope.operand(n).shape == BOOL:
        for side in ('left', 'right'):
            yield from required(scope, field(n, side), truth, depth+1)


def guards(scope, n):
    if n.has_error or scope.fn.has_error:
        return

    def guard(test, truth, start, end):
        for index, when in required(scope, test, truth):
            begin = scope.unit.site(start)
            stop = scope.g.loc(scope.unit.file, end.end_byte)
            scope.g.data.setdefault('guards', []).append({**begin, 'end': stop['line'], 'endColumn': stop['column'],
                'from': scope.caller, 'index': index, 'literal': LITERALS[True], 'when': when})

    if n.type == 'binary_expression':
        op = text(field(n, 'operator'))
        if op in ('&&', '||') and scope.operand(n).shape == BOOL:
            right = field(n, 'right')
            guard(field(n, 'left'), op == '&&', right, right)
        return
    test, body, other = field(n, 'condition'), field(n, 'consequence'), field(n, 'alternative')
    if not test or not body:
        return
    guard(test, True, body, body)
    if other:
        guard(test, False, other, other)
    elif n.parent.type == 'block' and n.next_named_sibling and abrupt(body):
        guard(test, False, n.next_named_sibling, n.parent.named_children[-1])
