"""C# method metadata and single-use delegates, resolved against project symbols.

Only a checked invocation contributes a call. Never infer an implementation
from a delegate signature or by searching for matching method names.
"""
from collections import defaultdict
from dataclasses import dataclass
import re

from syntax import field, first, text, walk
from reflective import children, literal, single


SCALARS = {'int', 'bool', 'string'}
METHODS = {'MethodInfo', 'MethodBase', 'System.Reflection.MethodInfo', 'System.Reflection.MethodBase'}


def catalog(units):
    """A delegate can live in a separate file with no method bodies at all."""
    types, delegates, fields = set(), set(), {}
    for unit in units:
        unit.csharp_aliases = {}
        unit.csharp_types, unit.csharp_delegates, unit.csharp_fields = types, delegates, fields
        for n in walk(unit.root):
            if n.type in ('class_declaration', 'struct_declaration', 'interface_declaration', 'delegate_declaration'):
                name = text(field(n, 'name'))
                if name in METHODS | {'Func', 'Action', 'Delegate', 'System', 'Type', 'BindingFlags', 'nameof'}:
                    types.add(name)
                if n.type == 'delegate_declaration':
                    delegates.add(name)
            if n.type == 'using_directive' and (key := field(n, 'name')):
                unit.csharp_aliases[text(key)] = n.named_children[-1]
        for d in unit.defs:
            if d.kind == 'state':
                declaration = d.node.parent if d.node.type == 'variable_declarator' else d.node
                fields[d.symbol] = field(declaration, 'type')


def bare(n):
    while n and n.type == 'parenthesized_expression':
        n = single(n)
    return n


def args(n):
    result = []
    for a in children(field(n, 'arguments')):
        v = single(a)
        if not v or any(c.type in ('ref', 'in', 'out', ':') for c in a.children):
            return
        result.append(bare(v))
    return result


def path(n):
    parts = []
    while n and n.type in ('member_access_expression', 'qualified_name') and len(parts) < 16:
        name = field(n, 'name')
        if not name or name.type != 'identifier':
            return
        parts.append(text(name))
        n = field(n, 'expression') or field(n, 'qualifier')
    if n and n.type == 'identifier':
        return (text(n), *reversed(parts))


def shape(definition):
    """No optional, generic, instance, ref/out, overloaded or variadic methods."""
    if not definition:
        return
    cls = definition.parent.parent
    flags = {text(k) for k in children(definition) if k.type == 'modifier'}
    if not {'public', 'static'} <= flags or cls.type != 'class_declaration' or not any(
        text(k) == 'static' for k in children(cls) if k.type == 'modifier'
    ) or first(definition, 'type_parameter_list') or first(cls, 'type_parameter_list'):
        return
    params = children(field(definition, 'parameters'))
    if any(p.type != 'parameter' or len(children(p)) != 2 or
           any(k.type in ('=', 'params', 'ref', 'in', 'out') for k in p.children) for p in params):
        return
    sig = tuple(text(field(p, 'type')) for p in params)
    result = text(field(definition, 'returns'))
    if set(sig) <= SCALARS and result in SCALARS | {'void'}:
        return sig, result


@dataclass(frozen=True)
class Handle:
    targets: tuple
    signature: tuple
    form: str
    origin: object


class Dispatch:
    def __init__(self, resolver, fn, context, skip):
        self.r, self.fn, self.context, self.skip = resolver, fn, context, skip
        self.u, self.g = resolver.u, resolver.g
        self.locals, self.values, self.uses = {}, {}, defaultdict(list)
        for n in walk(fn.node):
            if n.type == 'identifier':
                self.uses[text(n)].append(n)
            elif n.type in ('parameter', 'variable_declarator', 'local_function_statement', 'type_parameter'):
                name = field(n, 'name')
                parent = n.parent if n.type == 'variable_declarator' else n
                kind = field(parent, 'type')
                self.locals[text(name)] = self.u.csharp_aliases.get(text(kind), kind)
                if n.type == 'variable_declarator' and len(children(n)) == 2:
                    self.values[text(name)] = (name, children(n)[1])
        self.hidden = set(self.locals) | set(self.u.imports) | self.u.csharp_types

    def member_field(self, name):
        target = self.r.defs.get(self.context+(name,))
        if isinstance(target, str):
            return self.u.csharp_fields.get(target)

    def stable(self, n):
        if n and n.type == 'identifier' and (item := self.values.get(text(n))):
            name, value = item
            statement = name.parent.parent.parent
            if (statement.type == 'local_declaration_statement' and statement.parent == self.fn.body and
                    self.uses[text(n)] == [name, n] and value.end_byte < n.start_byte):
                return bare(value)

    def value(self, n, *allowed):
        for _ in range(12):
            origin = self.stable(n)
            if not origin:
                return n
            # Following arbitrary typed assignments would undo conversions:
            # e.g. boxing a long into Object[] does not pass an int to Invoke.
            declared = text(self.locals.get(text(n)))
            if declared not in ('var', *allowed) or declared.removesuffix('[]') in self.hidden:
                return
            n = origin

    def system(self, n, name):
        return ((text(n) == name and name not in self.hidden and ('System',) in self.u.bare)
                or (text(n) == 'System.' + name and 'System' not in self.hidden))

    def delegate(self, n):
        if n and n.type == 'identifier':
            n = self.u.csharp_aliases.get(text(n), n)
        if n and n.type == 'qualified_name' and text(field(n, 'qualifier')) == 'System' and 'System' not in self.hidden:
            n = field(n, 'name')
        elif not n or ('System',) not in self.u.bare or text(first(n, 'identifier')) in self.hidden:
            return
        if n.type != 'generic_name':
            return
        name = text(first(n, 'identifier'))
        types = tuple(map(text, children(first(n, 'type_argument_list'))))
        if types and set(types) <= SCALARS:
            if name == 'Func':
                return types[:-1], types[-1]
            if name == 'Action':
                return types, 'void'

    def target(self, key, node):
        target, _ = self.r.find(key, self.context, self.u.site(node))
        if isinstance(target, str) and (signature := shape(self.r.methods.get(target))):
            return target, signature

    def names(self, n, depth=0):
        n = self.value(n, 'string')
        if not n or depth > 4:
            return
        if name := literal(n):
            return (name,)
        if n.type == 'conditional_expression':
            a, b = (self.names(field(n, side), depth+1) for side in ('consequence', 'alternative'))
            if a and b:
                return a+b
        # A local named nameof is an ordinary function and may return a
        # completely different string. Do not erase its argument or call.
        if (n.type == 'invocation_expression' and text(field(n, 'function')) == 'nameof'
                and 'nameof' not in self.hidden and 'nameof' not in self.r.names):
            operands = args(n)
            if operands and len(operands) == 1 and (key := path(operands[0])) and key[0] not in self.locals:
                if self.target(key, n):
                    self.consumed.add(operands[0])
                    return (key[-1],)

    def array(self, node, types=False):
        n = self.value(node, 'Type[]', 'System.Type[]') if types else self.value(node, 'object[]')
        if not n:
            return
        if n.type == 'initializer_expression' and n.parent.type == 'variable_declarator':
            array = field(n.parent.parent, 'type')
            items = n
        elif n.type == 'array_creation_expression':
            array = field(n, 'type')
            items = first(n, 'initializer_expression')
        elif n.type == 'implicit_array_creation_expression' and types:
            return children(first(n, 'initializer_expression'))
        else:
            return
        if (array and items and array.type == 'array_type' and text(field(array, 'rank')) == '[]'):
            item = field(array, 'type')
            if (self.system(item, 'Type') if types else text(item) == 'object'):
                return children(items)

    def lookup(self, owner, params, origin):
        source = self.value(owner, 'Type', 'System.Type')
        if (not source or source.type != 'typeof_expression' or not (key := path(field(source, 'type')))
                or key[0] in self.locals or not params or len(params) > 2 or not (names := self.names(params[0]))):
            return
        matches = [self.target(key+(k,), origin) for k in names]
        if not all(matches) or len({s for _, s in matches}) != 1:
            return
        signature = matches[0][1]
        if len(params) == 2:
            descriptor = self.value(params[1], 'Type[]', 'System.Type[]', 'BindingFlags')
            types = self.array(descriptor, True)
            if types is not None:
                if (any(t.type != 'typeof_expression' for t in types)
                        or tuple(text(field(t, 'type')) for t in types) != signature[0]):
                    return
            elif not (descriptor and descriptor.type == 'binary_expression' and
                      text(field(descriptor, 'operator')) == '|' and 'BindingFlags' not in self.hidden
                      and ('System', 'Reflection') in self.u.bare and
                      {text(c) for c in children(descriptor)} == {'BindingFlags.Public', 'BindingFlags.Static'}):
                return
        self.consumed.add(field(source, 'type'))
        return Handle(tuple(dict.fromkeys(k for k, _ in matches)), signature, 'method', origin)

    def resolve(self, n, expected=None, depth=0):
        n = bare(n)
        if not n or depth > 12:
            return
        def follow(expr, signature=expected):
            return self.resolve(expr, signature, depth+1)

        if value := self.stable(n):
            declared = self.locals[text(n)]
            sig = self.delegate(declared)
            if not sig and (text(declared) not in METHODS | {'var', 'Delegate', 'System.Delegate'}
                            or text(declared) in self.hidden):
                return
            handle = follow(value, sig)
            if handle and (not sig or (handle.form != 'method' and handle.signature == sig)):
                return handle
        elif n.type == 'conditional_expression':
            a, b = (follow(field(n, side)) for side in ('consequence', 'alternative'))
            if a and b and a.form == b.form and a.signature == b.signature:
                both = tuple(dict.fromkeys(a.targets+b.targets))
                if len(both) <= 16:
                    return Handle(both, a.signature, a.form, n)
        elif n.type in ('cast_expression', 'object_creation_expression'):
            sig = self.delegate(field(n, 'type'))
            parts = [field(n, 'value')] if n.type == 'cast_expression' else args(n)
            if sig and parts and len(parts) == 1:
                handle = follow(parts[0], sig)
                if handle and handle.form != 'method' and handle.signature == sig:
                    return handle
        elif expected and n.type == 'member_access_expression':
            if ((key := path(n)) and key[0] not in self.locals and not self.member_field(key[0])
                    and (target := self.target(key, n))):
                if target[1] == expected:
                    self.consumed.add(n)
                    return Handle((target[0],), expected, 'group', n)
        elif n.type == 'invocation_expression':
            selector = field(n, 'function')
            if selector.type != 'member_access_expression' or not (params := args(n)):
                return
            name, owner = field(selector, 'name'), field(selector, 'expression')
            if text(name) == 'GetMethod':
                handle = self.lookup(owner, params, n)
                if handle:
                    self.consumed.add(name)
                return handle
            if (text(name) != 'CreateDelegate' or params[0].type != 'typeof_expression'
                    or not (sig := self.delegate(field(params[0], 'type')))):
                return
            if len(params) == 1:
                handle = follow(owner, None)
            elif self.system(owner, 'Delegate') and len(params) in (2, 3):
                handle = follow(params[1], None) if len(params) == 2 else self.lookup(params[1], params[2:], n)
            else:
                return
            if handle and handle.form == 'method' and handle.signature == sig:
                self.consumed.add(name)
                return Handle(handle.targets, sig, 'factory', handle.origin)

    def type_hint(self, kind):
        while kind and kind.type in ('array_type', 'nullable_type'):
            kind = field(kind, 'type')
        name = text(kind).split('<')[0].strip()
        if name in METHODS:
            return 'reflection'
        if (name in {'Func', 'System.Func', 'Action', 'System.Action', 'Delegate', 'System.Delegate', 'dynamic'}
                or name.split('.')[-1] in self.u.csharp_delegates):
            return 'dispatch'

    def hint(self, n, depth=0):
        """Types and non-unique aliases justify review, never a confirmed edge."""
        n = bare(n)
        if not n or depth > 12:
            return
        if n.type == 'identifier':
            key = text(n)
            if hint := self.type_hint(self.locals.get(key, self.member_field(key))):
                return hint
            if key in self.values:
                return self.hint(self.values[key][1], depth+1)
        elif n.type in ('object_creation_expression', 'cast_expression', 'as_expression'):
            return self.hint(field(n, 'value'), depth+1) or self.type_hint(field(n, 'type') or field(n, 'right'))
        elif n.type == 'binary_expression' and text(field(n, 'operator')) == '??':
            return self.hint(field(n, 'left'), depth+1) or self.hint(field(n, 'right'), depth+1)
        elif n.type == 'postfix_unary_expression':
            return self.hint(single(n), depth+1)
        elif n.type == 'element_access_expression':
            return self.hint(field(n, 'expression'), depth+1)
        elif n.type in ('implicit_array_creation_expression', 'array_creation_expression', 'initializer_expression'):
            items = n if n.type == 'initializer_expression' else first(n, 'initializer_expression')
            for item in children(items):
                if kind := self.hint(item, depth+1):
                    return kind
        elif n.type == 'conditional_expression':
            return self.hint(field(n, 'consequence'), depth+1) or self.hint(field(n, 'alternative'), depth+1)
        elif n.type in ('invocation_expression', 'member_access_expression'):
            chosen = field(n, 'function') or n
            if text(field(chosen, 'name')) in ('CreateDelegate', 'GetMethod'):
                return 'reflection'
            if (key := path(chosen)) and key[0] not in self.locals:
                target, _ = self.r.find(key, self.context, self.u.site(n))
                if isinstance(target, str):
                    method = self.r.methods.get(target)
                    return self.type_hint(field(method, 'returns') if method else self.u.csharp_fields.get(target))

    def scalar(self, n):
        n = bare(n)
        if n and n.type == 'identifier' and text(self.locals.get(text(n))) in SCALARS:
            return text(self.locals[text(n)])
        n = self.value(n, 'object', 'int', 'bool', 'string')
        if not n:
            return
        if n.type == 'identifier':
            return text(self.locals.get(text(n)))
        if n.type == 'integer_literal' and re.fullmatch('[0-9]{1,9}', text(n)):
            return 'int'
        if n.type in ('string_literal', 'boolean_literal'):
            return 'string' if n.type == 'string_literal' else 'bool'

    def matches(self, call, mode, handle):
        values = args(call)
        if values is None:
            return False
        if handle.form == 'method':
            if mode != 'Invoke' or len(values) != 2 or values[0].type != 'null_literal':
                return False
            values = self.array(values[1])
        elif mode == 'DynamicInvoke' and len(values) == 1:
            packed = self.array(values[0])
            if packed is not None:
                values = packed
        if values is None or tuple(map(self.scalar, values)) != handle.signature[0]:
            return False
        parent = call.parent
        while parent and parent != self.fn.body:
            if parent.type in ('lambda_expression', 'anonymous_method_expression', 'local_function_statement', 'query_expression'):
                return False
            parent = parent.parent
        return True

    def inspect(self, call):
        selector = field(call, 'function')
        receiver, mode = selector, ''
        self.consumed = set()
        if selector.type in ('member_access_expression', 'conditional_access_expression'):
            if selector.type == 'conditional_access_expression':
                receiver = field(selector, 'condition')
                member = first(selector, 'member_binding_expression')
            else:
                receiver, member = field(selector, 'expression'), selector
            if not member or (mode := text(field(member, 'name'))) not in ('Invoke', 'DynamicInvoke'):
                return
        elif selector.type == 'identifier' and text(selector) not in self.locals:
            if text(selector) == 'nameof' and self.names(call):
                self.skip.update(self.consumed)
            if not self.member_field(text(selector)):
                return
        handle = self.resolve(receiver)
        if not handle and not (kind := self.hint(receiver)):
            return
        if handle:
            kind = 'dispatch' if handle.form == 'group' else 'reflection'
        where = self.u.site(call)
        metadata = handle.form == 'method' if handle else kind == 'reflection' and mode == 'Invoke'
        op = 'MethodInfo.Invoke' if metadata else 'Delegate.' + (mode or 'Invoke')
        if handle and handle.form == 'factory':
            op = 'CreateDelegate · ' + op
        proof = where['proof'] = dict(kind=kind, detail=op)
        if handle and handle.origin.start_byte != call.start_byte:
            proof['origin'] = self.u.site(handle.origin)
        if not handle or not self.matches(call, mode, handle):
            if handle:
                self.skip.update(self.consumed)
            self.g.problem(where, 'Unverified C# ' + op)
            return
        # Consume only the proved method groups and lookup identifiers. The
        # condition, argument expressions and every nested call stay visible.
        self.skip.update(self.consumed)
        if receiver.type == 'identifier' and text(receiver) in self.locals:
            self.skip.add(receiver)
        if len(handle.targets) == 1:
            symbol, = handle.targets
            proof['detail'] += ' · ' + self.g.ids[symbol]['name'][:512]
            self.g.ref(where, self.fn.symbol, symbol, 'call')
        else:
            proof['candidates'] = [
                {k: self.g.ids[s][k] for k in ('file', 'line', 'column', 'end', 'name')}
                for s in handle.targets
            ]
            self.g.problem(where, 'Runtime selection of C# ' + op)


def bind(resolver, fn, context, skip):
    dispatch = Dispatch(resolver, fn, context, skip)
    for n in walk(fn.body):
        if n.type == 'invocation_expression':
            dispatch.inspect(n)
