"""Package-local variable and function-value transfers for the CST front ends."""
from graph import cst_fingerprint
from package_go_generics import actuals, target as instantiated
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
        if not self.java and n.type == 'selector_expression':
            target = self.fields.go.local_member(self.fields, field(n, 'operand'), text(field(n, 'field')))
            if target in self.fields.callables:
                return dict(registry=target)
        if n.type == 'identifier':
            local = self.local(text(n), n)
            if local:
                return local.value
        if not self.java and n.type in ('index_expression', 'type_instantiation_expression',
                                        'call_expression', 'type_conversion_expression'):
            if target := instantiated(self.fields, n):
                return dict(symbol=target) if n.type in ('index_expression', 'type_instantiation_expression') else \
                    dict(result=target)
            if n.type == 'call_expression' and field(n, 'type_arguments'):
                return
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
        fingerprint = launch = None

        def dispatch(role, value, source=None):
            nonlocal fingerprint, launch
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
                launch = value, extras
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
        if self.java and not target and declared and fingerprint:
            fields['expressionHash'] = fingerprint
        arguments = [c for c in field(n, 'arguments').named_children if 'comment' not in c.type]
        self.arguments(at, arguments, fields)
        return operation, fingerprint, launch

    def arguments(self, at, arguments, fields):
        fixed = len(arguments)
        if self.java and fields.get('to') and self.arities[fields['to']] is None:
            # The trailing arguments can be packed into a fresh array. They
            # are still supplied values, but not aliases of its storage.
            fixed = len(self.fields.java_scope.index.declarations.params[fields['to']])-1
        for index, arg in enumerate(arguments):
            if index == fixed:
                fields = {}
            value = self.value(arg)
            choices = self.alternatives(arg)
            if choices is None:
                continue
            origin = self.fields.operand(arg) if value else None
            proof = self.fields.producer_site(origin) if origin and not choices and value.get('result') and \
                origin.value == value and fields.get('to') and not fields.get('declared') else {}
            if not self.java and origin and fields.get('to') and not fields.get('declared'):
                files = self.fields.go.files
                if files.escaped_input(self.fields, arg, origin):
                    continue
                if not choices and value.get('result') and origin.value == value:
                    site = files.producer_site(self.fields, arg, origin)
                    if site:
                        proof['producerSite'] = site
            self.send(at, 'argument', value, index=index, **fields, **proof)
            for other in choices:
                self.send(at, 'argument', other, index=index, **fields)
            if origin:
                for other in origin.alternatives:
                    if not other.get('literal'):
                        self.send(at, 'argument', other, index=index, **fields)

    def generic_call(self, n, at):
        target = instantiated(self.fields, n)
        if not target:
            if n.type != 'call_expression' or not field(n, 'type_arguments'):
                return False
            self.g.problem({**at, 'from': self.caller}, 'Unresolved generic application', 'dynamic-dispatch')
            self.fields.go.state.calls[self.caller].append((n, None))
            return True
        scheduled = n.parent.type == 'go_statement'
        self.arguments(at, actuals(n), dict(to=target, **(dict(declared=True) if scheduled else {})))
        if scheduled:
            extras = dict(expressionHash=cst_fingerprint(n))
            launch = dict(symbol=target, declared=True), extras
            self.fields.go.channels.launches.append(({**at, 'from': self.caller, **extras}, launch))
        else:
            self.g.ref(at, self.caller, target, 'call')
        self.fields.go.state.calls[self.caller].append((n, None if scheduled else target))
        return True

    def assigned(self, n):
        value = self.value(n)
        if value and (value.get('owner') or self.g.ids.get(value.get('symbol'), {}).get('kind') == 'function' or
                      self.fields.shared_type(value)):
            return value

    def struct_callback(self, n, at):
        """A keyed literal can store a callable. Only a later use invokes it."""
        literal = n.parent.parent
        if literal.type != 'composite_literal':
            return
        typ = field(literal, 'type')
        name = text(field(typ, 'type') if typ.type == 'generic_type' else typ)
        key = unwrap(field(n, 'key'))
        if not key or key.type != 'identifier' or name in self.fields.hidden or name in self.fields.imports or \
                self.local(name, n):
            return
        owner = (*self.fields.package, name)
        entries = self.fields.go.members.get(owner, {}).get(text(key), ())
        if len(entries) == 1 and entries[0].target in self.fields.callables:
            self.store_callable(at, entries[0].target, field(n, 'value'))

    def store_callable(self, at, target, source):
        choices = self.alternatives(source) if not self.java else ()
        if choices is not None:
            self.send(at, 'store', self.value(source), to=target)
            for other in choices:
                self.send(at, 'store', other, to=target)

    def assignment(self, n, at):
        lhs = unwrap(field(n, 'left'))
        if lhs and lhs.type in ('identifier', 'field_access', 'selector_expression') and \
                text(field(n, 'operator')) == '=':
            target = self.fields.member(lhs)
            if not target and not self.java and lhs.type == 'selector_expression':
                target = self.fields.go.local_member(self.fields, field(lhs, 'operand'), text(field(lhs, 'field')))
            if not target and not self.local(text(lhs).partition('.')[0], n):
                ref = self.binding(text(lhs))
                target = ref and ref['target']
            if target in self.fields.callables:
                self.store_callable(at, target, field(n, 'right'))
        if lhs and lhs.type in ('index_expression', 'array_access'):
            target = self.value(lhs)
            if target and target.get('registry'):
                self.send(at, 'store', self.value(field(n, 'right')), to=target['registry'],
                          **selector(field(lhs, 'index'), self.string))

    def indexed_conversion(self, n, at):
        # In Go, f[k](arg) and a generic type conversion can share a CST.
        # Use an in-scope state binding to disambiguate the former. Neither
        # a type nor an imported generic function is a registry.
        if n.parent.type == 'go_statement':
            # Generic calls with a known declaration were handled earlier.
            # An indexed launch has no independently bound startup window.
            self.fields.go.channels.launches.append(({**at, 'from': self.caller}, None))
            self.fields.go.state.calls[self.caller].append((n, None))
            return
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
            # A known type conversion has no body. Unknown or ambiguous
            # generic calls must still prevent an exhaustive negative.
            if base.type == 'type_identifier' and (text(base) in self.fields.hidden or
                    (*self.fields.package, text(base)) in self.fields.go.specs):
                return
            self.fields.go.state.calls[self.caller].append((n, None))
            self.g.problem({**at, 'from': self.caller}, 'Unresolved generic application', 'dynamic-dispatch')
            return
        self.fields.go.state.calls[self.caller].append((n, None))
        self.g.problem({**at, 'from': self.caller}, 'Indexed callable requires review', 'dynamic-key')
