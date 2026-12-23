"""Package-local variable and function-value transfers for the CST front ends."""
from graph import cst_fingerprint
from syntax import text, first, field


def emit(g, at, caller, kind, value, **extra):
    if value:
        g.data.setdefault('flow', []).append({**at, 'from': caller, 'kind': kind, 'value': value, **extra})


def unwrap(n):
    while n and n.type in ('parenthesized_expression', 'literal_element', 'expression_list'):
        if n.named_child_count != 1:
            return
        n = n.named_children[0]
    return n


def method_owner(fn):
    """A Go method belongs to its declared receiver type, not the package."""
    receiver = field(fn, 'receiver')
    if not receiver:
        return None, None
    param = first(receiver, 'parameter_declaration')
    if not param:
        return None, None
    n = field(param, 'type')
    while n and n.type in ('pointer_type', 'parenthesized_type', 'generic_type'):
        n = field(n, 'type') or n.named_children[0]
    return text(field(param, 'name')), text(n)


def selector(n, string):
    n = unwrap(n)
    value = string(n)
    if value is not None:
        return dict(key=value)
    if n and n.type in ('int_literal', 'decimal_integer_literal') and text(n).isdecimal() and len(text(n)) < 15:
        return dict(key=int(text(n)))
    return {}


def registry(g, file, n, container, definitions, string):
    """A keyed map literal supplies values; it does not call any of them."""
    value = unwrap(field(n, 'value'))
    if not value or value.type != 'composite_literal' or field(value, 'type').type != 'map_type':
        return
    table = definitions.get(container + '.' + text(field(n, 'name')), ())
    if len(table) != 1:
        return
    for item in field(value, 'body').named_children:
        if item.type != 'keyed_element':
            continue
        name = unwrap(field(item, 'value'))
        if not name or name.type != 'identifier':
            continue
        matches = definitions.get(container + '.' + text(name), ())
        if len(matches) == 1:
            emit(g, g.loc(file, item.start_byte, item.end_byte), file+'#<module>', 'store',
                 dict(symbol=matches[0][0]), to=table[0][0], **selector(field(item, 'key'), string))


# Only the interface method consumes a Java functional argument. In particular
# cb.equals(...) is not an invocation of cb's implementation.
functional = {
    'java.lang.Runnable': 'run', 'java.util.concurrent.Callable': 'call',
    **{'java.util.function.' + prefix + name: method
       for prefix in ('', 'Bi') for name, method in (
           ('Consumer', 'accept'), ('Function', 'apply'), ('Predicate', 'test'))},
    'java.util.function.Supplier': 'get', 'java.util.function.UnaryOperator': 'apply',
    'java.util.function.BinaryOperator': 'apply'
}


def interface_method(param, imports):
    root = text(field(param, 'type')).split('<', 1)[0]
    return functional.get(imports.get(root, 'java.lang.Runnable' if root == 'Runnable' else root))


class Transfers:
    def __init__(self, g, scope, raw_binding, string, arities):
        self.g, self.caller, self.java = g, scope.caller, scope.java
        self.binding, self.local, self.string = raw_binding, scope.lookup, string
        self.fields, self.closures = scope.uses, scope.closures
        self.arities = arities

    def value(self, node):
        n = unwrap(node)
        if not n:
            return
        if n in self.closures:
            return dict(symbol=self.closures[n])
        member = self.fields.value(n)
        if member:
            return member
        if n.type == 'identifier':
            local = self.local(text(n), n)
            if local:
                return local.value
        if not self.java and n.type in ('index_expression','type_instantiation_expression'):
            # A function instantiation and an index operation have overlapping
            # syntax. Require a lexically bound function, not a state or type.
            base = field(n, 'type') or field(n, 'operand')
            if base and not self.local(text(base).partition('.')[0], n):
                ref = self.binding(text(base))
                if ref and self.g.ids[ref['target']]['kind']=='function':
                    return dict(symbol=ref['target'])
        if self.java and n.type == 'method_reference':
            children = [c for c in n.named_children if 'comment' not in c.type]
            if len(children) != 2 or self.fields.bound_root(children[0], n):
                return
            target = self.binding('.'.join(text(c) for c in children))
            if target and target.get('static'):
                return dict(symbol=target['target'])
        elif n.type in ('identifier','selector_expression','field_access'):
            if n.type != 'identifier' and self.fields.bound_root(n, n):
                return
            target = self.binding(text(n))
            if target:
                if target['target'] in self.fields.callables:
                    return dict(registry=target['target'])
                return dict(symbol=target['target'])
        elif n.type in ('index_expression', 'array_access'):
            base = field(n, 'operand') or field(n, 'array')
            target = self.value(base)
            if target and target.get('symbol'):
                return dict(registry=target['symbol'], **selector(field(n, 'index'), self.string))
        elif not self.java and n.type == 'call_expression':
            callee = self.value(field(n, 'function'))
            if callee and callee.get('symbol'):
                return dict(result=callee['symbol'])
        elif self.java and n.type == 'method_invocation':
            callee = self.static_target(n, field(n, 'object'), text(field(n, 'name')))
            if callee and callee not in self.fields.factories:
                return dict(result=callee)

    def send(self, at, kind, value, **extra):
        emit(self.g, at, self.caller, kind, value, **extra)

    def alternatives(self, source):
        name = unwrap(source)
        local = self.local(text(name), name) if name and name.type == 'identifier' else None
        return local.alternatives if local else ()

    def static_target(self, n, obj, method):
        shadowed = self.fields.bound_root(obj, n) if obj else self.local(method, n)
        if shadowed:
            return
        raw = self.binding((text(obj) + '.' if obj else '') + method)
        if not raw or not raw.get('static') or self.g.ids[raw['target']]['kind'] != 'function':
            return
        if self.java and self.arities[raw['target']] != sum(
                'comment' not in c.type for c in field(n, 'arguments').named_children):
            return
        return raw['target']

    def invoke(self, n, at, obj, method, declared):
        fingerprint = None

        def dispatch(role, value, source=None):
            nonlocal fingerprint
            choices = self.alternatives(source)
            if not value or choices is None:
                return
            # Multiple assignments to this binding supply one use. Nested
            # calls such as f()() can share all visible source coordinates.
            fingerprint = cst_fingerprint(n)
            extras = dict(expressionHash=fingerprint)
            if choices:
                extras['alternatives'] = choices
            if not self.java and n.parent.type == 'go_statement' and role == 'invoke':
                self.fields.go.channels.launches.append((at, self.caller, value, extras))
            else:
                self.send(at, role, value, **extras)

        operation = self.fields.invoke(n, obj, method)
        if declared:
            dispatch('invoke', dict(symbol=declared, declared=True))
        elif self.java:
            target = self.local(text(obj), n) if obj else None
            value = self.value(obj) if obj else None
            if target and target.method == method:
                dispatch('invoke', target.value, obj)
            elif value and self.fields.callables.get(value.get('registry')) == method:
                dispatch('invoke', value, obj)
            elif target and not operation:
                dispatch('receiver', target.value, obj)
        else:
            callee = unwrap(field(n, 'function'))
            value = self.value(callee)
            if value and (not value.get('symbol') or callee in self.closures or
                          callee.type == 'identifier' and self.local(text(callee), n)):
                dispatch('invoke', value, callee)
            if obj and not operation and not value:
                dispatch('receiver', self.value(obj), obj)
        target = None if not self.java and n.parent.type == 'go_statement' else self.static_target(n, obj, method)
        fields = dict(to=target) if target else dict(to=declared, declared=True) if declared else {}
        arguments = [c for c in field(n, 'arguments').named_children if 'comment' not in c.type]
        for index, arg in enumerate(arguments):
            value = self.value(arg)
            choices = self.alternatives(arg)
            if choices is None:
                continue
            self.send(at, 'argument', value, index=index, **fields)
            for other in choices:
                self.send(at, 'argument', other, index=index, **fields)
            if value and (origin := self.fields.operand(arg)):
                for other in origin.alternatives:
                    if not other.get('literal'):
                        self.send(at, 'argument', other, index=index, **fields)
        return operation, fingerprint

    def assigned(self, n):
        value = self.value(n)
        if value and (value.get('owner') or self.g.ids.get(value.get('symbol'), {}).get('kind') == 'function' or
                      self.fields.shared_type(value)):
            return value

    def assignment(self, n, at):
        lhs = unwrap(field(n, 'left'))
        if lhs and lhs.type in ('identifier', 'field_access', 'selector_expression') and \
                text(field(n, 'operator')) == '=':
            target = self.fields.member(lhs)
            if not target and not self.local(text(lhs).partition('.')[0], n):
                ref = self.binding(text(lhs))
                target = ref and ref['target']
            if target in self.fields.callables:
                self.send(at, 'store', self.value(field(n, 'right')), to=target)
        if lhs and lhs.type in ('index_expression', 'array_access'):
            target = self.value(lhs)
            if target and target.get('registry'):
                self.send(at, 'store', self.value(field(n, 'right')), to=target['registry'],
                          **selector(field(lhs, 'index'), self.string))

    def indexed_conversion(self, n, at):
        # In Go, f[k](arg) and a generic type conversion can share a CST.
        # Use an in-scope state binding to disambiguate the former. Neither
        # a type nor an imported generic function is a registry.
        form = field(n, 'type')
        while form and form.type == 'parenthesized_type':
            form = form.named_children[0]
        if not form or form.type != 'generic_type':
            return
        base = field(form, 'type')
        root = field(base, 'package') or base
        local = self.local(text(root), n)
        if local and base.type == 'qualified_type':
            selected = self.fields.selection(root, text(field(base, 'name')))
            target = selected and selected[0]
        elif local:
            target = local.value and local.value.get('symbol')
        else:
            ref = self.binding(text(base))
            target = ref and ref['target']
        if target and self.g.ids[target]['kind'] == 'state':
            self.send(at, 'invoke', dict(registry=target))
        elif not local:
            return
        self.fields.go.state.calls[self.caller].append((n, None))
        self.g.problem({**at, 'from': self.caller}, 'Indexed callable requires review', 'dynamic-key')
