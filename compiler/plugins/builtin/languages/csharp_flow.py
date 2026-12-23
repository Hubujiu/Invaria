"""Lexical C# bodies. Preserve the boundary between declarations and dispatch."""
from collections import defaultdict
from typing import NamedTuple

from csharp import Member, arg_name, initializer, parameters
from csharp_io import argument, file_effect, path_result
from csharp_types import (CONTAINERS, INDEXED, STRING, UNKNOWN, Shape, collection_effect,
                          last_name, modifiers, qualified, type_parameters)
from declarations import ancestors
from package_flow import emit
from package_scopes import literal_symbol
from package_types import Origin
from syntax import field, first, header, text


CLOSURES = ('lambda_expression', 'anonymous_method_expression', 'local_function_statement')
SELECTORS = ('member_access_expression', 'conditional_access_expression')
NAMES = ('identifier', 'generic_name', *SELECTORS)
SCOPES = ('block', 'for_statement', 'using_statement', 'fixed_statement', 'switch_section', 'switch_expression_arm')
UNBOUND = Origin({}, UNKNOWN)


def clean(n):
    # 'this' is not a named node in the C# grammar. Wrappers can still
    # contain a valid expression when named_children is empty.
    while n and (n.type == 'parenthesized_expression' or
                 n.type == 'postfix_unary_expression' and n.children[-1].type == '!'):
        n = next((c for c in n.children if 'comment' not in c.type and c.type not in ('(', ')', '!')), None)
    return n


def parts(n):
    if n.type == 'member_access_expression':
        return clean(field(n, 'expression')), last_name(field(n, 'name'))
    if n.type == 'conditional_access_expression':
        access = first(n, 'member_binding_expression')
        return clean(field(n, 'condition')), last_name(field(access, 'name')) if access else ''
    return None, last_name(n) if n.type in ('identifier', 'generic_name') else ''


def arguments(n):
    args = field(n, 'arguments') or field(n, 'subscript') or first(n, 'argument_list')
    return [c for c in args.named_children if c.type == 'argument'] if args else []


def selector(arg):
    key = argument(arg)
    if key and key.type == 'string_literal' and '\\' not in text(key):
        return dict(key=text(key)[1:-1])
    if key and key.type == 'integer_literal' and text(key).isdecimal() and len(text(key)) < 15:
        return dict(key=int(text(key)))
    return {}


def compatible(expected, actual):
    return expected.category != 'callback' or actual.category == 'callback' and (
        expected.arity is None or actual.arity is None or expected.arity == actual.arity)


def by_reference(n):
    return any(c.type in ('ref', 'out', 'in') for c in n.children)


def indices(target, args):
    params = parameters(target.node)
    group = field(target.node, 'parameters')
    if not group or len(params) != len(args) or any(c.type == 'params' for c in group.children):
        return
    names = [arg_name(p) for p in params]
    result = []
    for i, arg in enumerate(args):
        name = last_name(field(arg, 'name'))
        if name and name not in names:
            return
        pos = names.index(name) if name else i
        if pos in result:
            return
        result.append(pos)
    return result


def callback(symbol, arity, declared=False):
    return Origin(dict(symbol=symbol, **({'declared': True} if declared else {})), Shape('callback', arity=arity))


class Binding(NamedTuple):
    block: object
    offset: int
    ref: Origin
    local_function: Member | None = None


class Scope:
    def __init__(self, member, fn, body, caller, parent=None):
        self.member, self.fn, self.body, self.caller, self.parent = member, fn, body, caller, parent
        self.ctx, self.unit, self.index = member.ctx, member.ctx.unit, member.ctx.index
        self.g, self.owner = self.index.g, self.ctx.owner
        self.initializer = not parent and member.kind == 'state'
        self.instance = (parent.instance if parent else not member.static and not self.initializer) and \
            'static' not in modifiers(fn)
        self.locals, self.children, self.closures = defaultdict(list), [], {}
        self.barrier = 0
        self.hidden = type_parameters(fn) | (parent.hidden if parent else set())
        self.initialized = set(self.index.initialized[self.owner])
        if fn.type == 'constructor_declaration':
            other = first(fn, 'constructor_initializer')
            if other and any(c.type == 'this' for c in other.children):
                self.initialized.update(m.symbol for m in self.index.work if m.ctx.owner == self.owner)

    def call_site(self, n):
        # Get()() and Get().Run() can share the same source line and start
        # column as Get(). Anchor the outer dispatch at its own suffix.
        if n.type == 'invocation_expression':
            fn = field(n, 'function')
            if fn.type == 'invocation_expression':
                return self.unit.site(field(n, 'arguments'))
            if fn.type == 'member_access_expression':
                root = clean(field(fn, 'expression'))
                while root and root.type in SELECTORS:
                    root = parts(root)[0]
                if root and root.type in ('invocation_expression', 'object_creation_expression'):
                    return self.unit.site(field(fn, 'name'), n)
        return self.unit.site(n)

    def problem(self, n, message, kind='dynamic-dispatch'):
        self.g.problem({**self.call_site(n), 'from': self.caller}, message, kind)

    def nodes(self):
        stack = [c for c in reversed(self.body.named_children) if c.type == 'global_statement'] \
            if self.body.type == 'compilation_unit' else [self.body]
        while stack:
            n = stack.pop()
            if n.type in ('preproc_if', 'attribute_list', 'typeof_expression', 'sizeof_expression',
                          'type_argument_list', 'type_parameter_list', 'qualified_name', 'alias_qualified_name'):
                continue
            if n.type == 'query_expression':
                # Query range variables belong to deferred selector bodies.
                # They must not bind same-named fields in the enclosing method.
                self.problem(n, 'Deferred C# query expression')
                continue
            if n.type == 'invocation_expression' and text(field(n, 'function')) == 'nameof' and \
                    'nameof' not in self.index.names[self.owner] and not self.lookup('nameof', n):
                continue
            yield n
            if n.type in CLOSURES or n.type == 'generic_name':
                continue
            stack.extend(c for c in reversed(n.named_children) if 'comment' not in c.type and
                         c != field(n, 'type') and c != field(n, 'name'))

    def block(self, n):
        return next((p for p in ancestors(n) if p == self.body or p.type in SCOPES), self.body)

    def lookup(self, name, n):
        scope = self
        while scope:
            for row in reversed(scope.locals.get(name, ())):
                if row.offset <= n.start_byte and row.block.start_byte <= n.start_byte < row.block.end_byte:
                    return row
            if 'static' in modifiers(scope.fn):
                break
            scope = scope.parent

    def add_parameters(self):
        for i, p in enumerate(parameters(self.fn)):
            shape = self.ctx.shape(field(p, 'type'), self.hidden)
            value = {} if modifiers(p) & {'ref', 'out'} else dict(owner=self.caller, index=i)
            self.locals[arg_name(p)].append(Binding(self.body, 0, Origin(value, shape)))
        group = field(self.fn, 'parameters')
        if group and field(group, 'name'):
            self.locals[last_name(field(group, 'name'))].append(Binding(self.body, 0, UNBOUND))
        if self.fn.type == 'accessor_declaration' and text(field(self.fn, 'name')) in ('set', 'init'):
            self.locals['value'].append(Binding(self.body, 0, UNBOUND))
        for name in self.ctx.primary:
            if name not in self.locals:
                self.locals[name].append(Binding(self.body, 0, UNBOUND))

    def child(self, n):
        body = field(n, 'body') or first(n, 'block')
        if not body:
            return
        if n.type == 'local_function_statement':
            name = last_name(field(n, 'name'))
            label = self.caller.partition('#')[2] + '.<local>.' + name + '@' + str(len(self.locals[name])+1)
            symbol = self.g.symbol(self.unit.site(n), label, 'function', False, node=n, signature=header(n, body))
            if symbol:
                self.g.depend(self.caller, symbol)
                target = Member(self.ctx, n, n, name, 'function', body, self.ctx.shape(field(n, 'type')),
                                True, True, symbol)
                ref = callback(symbol, len(parameters(n)))
                self.locals[name].append(Binding(self.block(n), 0, ref, target))
        else:
            owner = self.member.symbol if self.initializer else self.caller
            symbol = literal_symbol(self.g, self.unit.file, n, owner, len(self.closures)+1)
            if symbol:
                self.closures[n] = callback(symbol, len(parameters(n)))
        if symbol:
            self.ctx.bind(symbol)
            self.children.append(Scope(self.member, n, body, symbol, self))

    def type_name(self, obj):
        name = qualified(obj)
        root = name.partition('.')[0]
        if not name or self.lookup(root, obj) or root in self.index.names[self.owner]:
            return ''
        return self.ctx.resolve(name, self.hidden)

    def members(self, n, depth=0):
        if not n or depth > 24 or n.type not in NAMES:
            return []
        obj, name = parts(n)
        if not obj:
            local = self.lookup(name, n)
            if local:
                return [local.local_function] if local.local_function else []
            own = self.index.members.get((self.owner, name))
            if own:
                return [m for m in own if self.instance or m.static]
            if name in self.index.names[self.owner]:
                return []
            return [m for owner in self.ctx.static for m in self.index.members.get((owner, name), ())
                    if m.static and not m.private]
        if obj.type == 'this':
            owner, static = self.owner if self.instance else '', False
        else:
            owner = self.type_name(obj)
            static = bool(owner)
            if not owner:
                shape = self.operand(obj, depth+1).shape
                owner = shape.name if shape.category == 'instance' else ''
        return [m for m in self.index.members.get((owner, name), ()) if m.static == static and
                (not m.private or self.owner == owner or self.owner.startswith(owner + '.'))]

    def destination(self, fn, args, depth=0):
        matches = self.members(fn, depth)
        if len(matches) != 1:
            return None, None
        m = matches[0]
        if m.kind == 'function' and (m.symbol or m.external):
            order = indices(m, args)
            if order is not None:
                return m, order
        return None, None

    def state(self, n, depth=0):
        found = self.members(n, depth)
        if len(found) == 1 and found[0].kind == 'state' and found[0].symbol:
            return found[0]

    def slot(self, n, m):
        obj, _ = parts(n)
        direct = m.static or m.private and m.node.type == 'variable_declarator' and \
            (not obj or obj.type == 'this') and n.type != 'conditional_access_expression'
        value = dict(symbol=m.symbol) if m.static else dict(symbol=m.symbol, declared=True)
        return Origin(value, m.shape, direct)

    def api(self, obj, method, n):
        if obj:
            name = self.type_name(obj)
            return name if name not in self.index.types else ''
        if self.lookup(method, n) or method in self.index.names[self.owner]:
            return ''
        if len(self.ctx.static) == 1:
            name = next(iter(self.ctx.static))
            if name not in self.index.types:
                return name
        return ''

    def operand(self, n, depth=0):
        n = clean(n)
        if not n or depth > 24:
            return UNBOUND
        if n in self.closures:
            return self.closures[n]
        if n.type in ('string_literal', 'raw_string_literal', 'verbatim_string_literal'):
            return Origin(dict(literal=True), STRING)
        if n.type == 'this' and self.instance:
            return Origin({}, Shape('instance', self.owner))
        if n.type in NAMES:
            if n.type == 'identifier' and (row := self.lookup(last_name(n), n)):
                ref = row.ref
                if ref.direct and (row.block.start_byte < self.body.start_byte or
                        row.offset < self.barrier and ref.value.get('symbol') not in self.index.fixed):
                    return ref.project(ref.shape)
                return ref
            matches = self.members(n, depth)
            if len(matches) != 1 or not (m := matches[0]).symbol:
                return UNBOUND
            if m.kind == 'function':
                return callback(m.symbol, len(parameters(m.node)), not m.static)
            if m.shape.category == 'callback':
                return Origin(dict(registry=m.symbol), m.shape)
            return self.slot(n, m)
        if n.type == 'element_access_expression':
            base = self.operand(field(n, 'expression'), depth+1)
            item = base.shape.element
            if item and base.category in INDEXED and len(arguments(n)) == 1:
                if item.category == 'callback' and base.value.get('symbol'):
                    return Origin(dict(registry=base.value['symbol'], **selector(arguments(n)[0])), item)
                if item.category in CONTAINERS:
                    return base.project(item)
                return Origin({}, item)
        if n.type in ('object_creation_expression', 'cast_expression'):
            shape = self.ctx.shape(field(n, 'type'), self.hidden)
            args = arguments(n)
            if shape.category == 'file':
                return path_result(self, shape.name, 'new', args, depth) or Origin({}, shape)
            if shape.category == 'callback':
                inner = field(n, 'value') if n.type == 'cast_expression' else argument(args[0]) if len(args) == 1 else None
                return self.operand(inner, depth+1).project(shape)
            return Origin({}, shape)
        if n.type == 'invocation_expression':
            fn, args = clean(field(n, 'function')), arguments(n)
            if fn:
                obj, method = parts(fn)
                api = self.api(obj, method, n)
                path = path_result(self, api, method, args, depth)
                if path:
                    return path
                m, _ = self.destination(fn, args, depth+1)
                if m and m.symbol:
                    return Origin(dict(result=m.symbol), m.shape)
        return UNBOUND

    def bind(self, n):
        if n.type == 'variable_declarator':
            name, init = field(n, 'name'), initializer(n)
            if not name:
                return
            shape = self.ctx.shape(field(n.parent, 'type'), self.hidden)
            ref = self.operand(init)
            if first(n.parent, 'implicit_type'):
                shape = ref.shape
            # Preserve static collection identity for a lexical copy only
            # until an intervening call or store could replace its source.
            # A fixed allocation can outlive that boundary, not a rebind.
            state = self.state(clean(init))
            exact = ref.direct and ref.shape == shape and state and state.static and ref.category in CONTAINERS
            self.locals[last_name(name)].append(Binding(self.block(n), n.end_byte, ref if exact else ref.project(shape)))
        elif n.type in ('declaration_pattern', 'declaration_expression', 'catch_declaration', 'recursive_pattern'):
            name = field(n, 'name')
            if name:
                block = n.parent if n.type == 'catch_declaration' else self.block(n)
                shape = self.ctx.shape(field(n, 'type'), self.hidden)
                self.locals[last_name(name)].append(Binding(block, n.end_byte, Origin({}, shape)))
        elif n.type == 'foreach_statement':
            name = field(n, 'left')
            if name and name.type == 'identifier':
                shape = self.ctx.shape(field(n, 'type'), self.hidden)
                self.locals[last_name(name)].append(Binding(field(n, 'body'), name.end_byte, Origin({}, shape)))
        elif n.type == 'tuple_pattern':
            for name in n.children_by_field_name('name'):
                block = field(n.parent, 'body') if n.parent.type == 'foreach_statement' else self.block(n)
                self.locals[last_name(name)].append(Binding(block, n.end_byte, UNBOUND))

    def rebind(self, n, name, old, ref):
        shape = old.ref.shape if old.ref.shape != UNKNOWN else ref.shape
        new = ref.project(shape)
        branch = next((p for p in ancestors(n) if p == old.block or p == self.body or
                       p.type in ('if_statement', 'switch_section', 'for_statement', 'while_statement',
                                  'conditional_expression', 'foreach_statement', 'try_statement')), None)
        if branch and branch not in (old.block, self.body):
            block = self.block(n)
            if block == old.block or block == self.body:
                block = n.parent
            self.locals[name].append(Binding(block, n.end_byte, new))
            merged = old.ref.merge(new) if old.ref.value and new.value else old.ref if old.ref.value else new
            self.locals[name].append(Binding(old.block, block.end_byte, merged.project(shape)))
        else:
            self.locals[name].append(Binding(old.block, n.end_byte, new))

    def transfer(self, n, kind, ref, **extra):
        for value in ref.values:
            if not value or value.get('literal'):
                continue
            at = self.call_site(n) if kind in ('invoke', 'receiver', 'argument') else self.unit.site(n)
            emit(self.g, at, self.caller, kind, value, **extra)
            if target := value.get('symbol') or value.get('registry') or value.get('result'):
                self.g.depend(self.caller, target)

    def observe(self, n, ref, kind, method, direct=False, argument=None, domain=None):
        operation = dict(kind=kind, method=method, expression=text(n)[:360], certainty='direct' if direct else 'open')
        if argument:
            operation['argumentSite'] = self.unit.site(argument)
        if domain:
            operation['resourceKind'] = domain
        for value in ref.values:
            if value and (not value.get('literal') or domain):
                emit(self.g, self.unit.site(n), self.caller, 'receiver', value, operation=operation)
                if value.get('symbol'):
                    self.g.depend(self.caller, value['symbol'])

    def invoke(self, n):
        fn, args = clean(field(n, 'function')), arguments(n)
        if not fn:
            return
        obj, method = parts(fn)
        receiver = self.operand(obj)
        api = self.api(obj, method, n)
        target, order = self.destination(fn, args)
        values = [self.operand(argument(a)) for a in args]
        dynamic = any(v.category == 'dynamic' for v in values)
        dest = {}
        if target and target.external and not dynamic:
            self.g.anchor(self.unit.site(n), 'foreign', self.caller, declaration=target.external,
                          arguments=[text(a) for a in args], boundary={})
        elif target and target.symbol:
            dest = dict(to=target.symbol)
            if target.static and not dynamic:
                self.g.ref(self.call_site(n), self.caller, target.symbol, 'call')
            else:
                # A declaration supplies a candidate and formal parameters,
                # never proof that this implementation was dispatched.
                self.problem(n, 'Runtime C# method receiver ' + method)
                self.transfer(n, 'invoke', callback(target.symbol, len(args), True))
                dest['declared'] = True
        elif method in self.index.reflection:
            self.problem(n, 'Dynamic dispatch ' + method, 'reflection')
        elif file_effect(self, n, api, method, args, receiver, obj) or path_result(self, api, method, args, 0):
            pass
        elif effect := collection_effect(receiver.shape, method, len(args)):
            direct = receiver.direct and not receiver.value.get('declared') and \
                fn.type != 'conditional_access_expression' and not dynamic
            self.observe(n, receiver, effect, method, direct)
            if method in ('Add', 'TryAdd') and receiver.value.get('symbol') and receiver.shape.element and \
                    receiver.shape.element.category == 'callback' and not any(field(a, 'name') for a in args) and \
                    compatible(receiver.shape.element, values[-1].shape):
                key = selector(args[0]) if len(args) == 2 else {}
                self.transfer(n, 'store', values[-1], to=receiver.value['symbol'], **key)
        else:
            callable_ = receiver if method == 'Invoke' else self.operand(fn)
            self.problem(n, 'Unresolved C# invocation ' + (method or text(fn)[:120]))
            if callable_.category == 'callback' and callable_.shape.arity in (None, len(args)):
                self.transfer(n, 'invoke', callable_)
            elif receiver.value and receiver.category != 'callback':
                self.transfer(n, 'receiver', receiver)
        self.arguments(n, target, args, values, order, dest)

    def arguments(self, n, target, args, values, order, dest):
        params = parameters(target.node) if dest else ()
        for i, (arg, value) in enumerate(zip(args, values)):
            if by_reference(arg):
                continue
            pos = order[i] if dest else i
            if dest:
                shape = target.ctx.shape(field(params[pos], 'type'), type_parameters(target.node))
                if not compatible(shape, value.shape):
                    continue
            self.transfer(n, 'argument', value, index=pos, **dest)

    def construct(self, n):
        shape = self.ctx.shape(field(n, 'type'), self.hidden)
        if shape.category != 'instance':
            return
        matches = self.index.members.get((shape.name, '<init>'), ())
        if len(matches) != 1 or not (target := matches[0]).symbol:
            return
        args = arguments(n)
        order = indices(target, args)
        if order is None or target.private and self.owner != shape.name:
            return
        self.problem(n, 'Declared C# constructor ' + shape.name)
        self.transfer(n, 'invoke', callback(target.symbol, len(args), True))
        self.arguments(n, target, args, [self.operand(argument(a)) for a in args], order,
                       dict(to=target.symbol, declared=True))

    def assign(self, n):
        lhs, rhs = clean(field(n, 'left')), field(n, 'right')
        if not lhs or n.parent.type in ('initializer_expression', 'with_initializer_expression'):
            return
        op = text(field(n, 'operator'))
        if lhs.type == 'identifier' and (old := self.lookup(last_name(lhs), lhs)):
            self.rebind(n, last_name(lhs), old, self.operand(rhs) if op == '=' else UNBOUND)
            return
        if op not in ('=', '+=', '??='):
            return
        ref = self.operand(lhs)
        if ref.category == 'callback' and ref.value.get('registry'):
            value = self.operand(rhs)
            if compatible(ref.shape, value.shape):
                self.transfer(n, 'store', value, to=ref.value['registry'],
                              **selector(arguments(lhs)[0]) if lhs.type == 'element_access_expression' else {})

    def initializing(self, m, expr, op):
        if self.fn.type != 'constructor_declaration' or m.ctx.owner != self.owner or \
                m.static != self.member.static or m.symbol in self.initialized:
            return False
        self.initialized.add(m.symbol)
        return op == '=' and (expr.parent.type == 'expression_statement' and expr.parent.parent == self.body or
                              expr.parent == self.body and self.body.type == 'arrow_expression_clause')

    def access(self, n):
        base = n
        while base.parent.type == 'parenthesized_expression' or \
                base.parent.type == 'postfix_unary_expression' and base.parent.children[-1].type == '!':
            base = base.parent
        p = base.parent
        if p.type in SELECTORS or p.type == 'invocation_expression' and field(p, 'function') == base or \
                p.type == 'element_access_expression' and field(p, 'expression') == base or \
                p.type in ('foreach_statement', 'tuple_pattern') and field(p, 'left') == base or \
                p.type == 'assignment_expression' and p.parent.type in ('initializer_expression', 'with_initializer_expression') \
                and field(p, 'left') == base:
            return
        indexed = n.type == 'element_access_expression'
        if indexed:
            ref = self.operand(field(n, 'expression'))
            if ref.category not in INDEXED or ref.category != 'array' and len(arguments(n)) != 1:
                return
            direct = ref.direct and (ref.category == 'array' or not ref.value.get('declared'))
        else:
            obj, name = parts(n)
            if p.type == 'argument' and not by_reference(p):
                passed = self.operand(n)
                if passed.category in CONTAINERS and passed.value.get('symbol') and not passed.value.get('declared'):
                    self.g.ref(self.unit.site(n), self.caller, passed.value['symbol'], 'unknown', 'argument')
                    return
            if obj:
                receiver = self.operand(obj)
                effect = collection_effect(receiver.shape, name, None)
                if effect:
                    direct = receiver.direct and (receiver.category == 'array' or not receiver.value.get('declared')) \
                        and n.type != 'conditional_access_expression'
                    self.observe(n, receiver, effect, name, direct)
                    return
            found = self.members(n)
            if len(found) != 1:
                return
            m = found[0]
            if m.external:
                self.problem(n, 'Foreign function used indirectly', 'callback-escape')
                return
            if not m.symbol:
                return
            if m.kind == 'function':
                self.g.add('references', self.unit.site(n), **{'from': self.caller}, to=m.symbol)
                return
            ref = self.slot(n, m)
            direct = ref.direct
        op = None
        if p.type == 'assignment_expression' and field(p, 'left') == base:
            op = text(field(p, 'operator'))
        elif p.type in ('prefix_unary_expression', 'postfix_unary_expression'):
            op = next((c.type for c in p.children if c.type in ('++', '--')), None)
        if p.type == 'ref_expression' or p.type == 'argument' and by_reference(p) or \
                p.type == 'prefix_unary_expression' and p.children[0].type == '&':
            if ref.value.get('symbol'):
                self.g.ref(self.unit.site(n), self.caller, ref.value['symbol'], 'unknown', 'by reference')
            return
        if op:
            if indexed and ref.category.startswith('readonly'):
                return
            if not indexed and (m.static or not obj or obj.type == 'this') and self.initializing(m, p, op):
                self.g.depend(m.symbol, self.caller)
                return
            self.observe(p, ref, 'write', ('[]' if indexed else '') + op, direct)
        elif indexed:
            self.observe(n, ref, 'read', '[]', direct)
        elif ref.category == 'value' or ref.category == 'string' and p.type not in ('argument', 'variable_declarator') \
                or ref.category in CONTAINERS and p.type == 'foreach_statement':
            self.observe(n, ref, 'read', '.', direct and (ref.category not in CONTAINERS or ref.category == 'array'))

    def inspect(self):
        self.add_parameters()
        nodes = list(self.nodes())
        for n in nodes:
            if n.type in CLOSURES:
                self.child(n)
        if self.initializer:
            if self.member.shape.category == 'callback':
                self.transfer(self.body, 'store', self.operand(self.body), to=self.member.symbol)
        elif self.body.type != 'block':
            expr = self.body if self.body.type != 'arrow_expression_clause' else argument(self.body)
            self.transfer(expr, 'result', self.operand(expr))
        ends = []
        for n in nodes:
            while ends and ends[-1] <= n.start_byte:
                self.barrier = ends.pop()
            if n.type in ('invocation_expression', 'assignment_expression', 'object_creation_expression'):
                ends.append(n.end_byte)
            if n.type in ('variable_declarator', 'declaration_pattern', 'declaration_expression', 'catch_declaration',
                          'recursive_pattern', 'foreach_statement', 'tuple_pattern'):
                self.bind(n)
            elif n.type == 'assignment_expression':
                self.assign(n)
            elif n.type == 'invocation_expression':
                self.invoke(n)
            elif n.type == 'object_creation_expression':
                self.construct(n)
            elif n.type == 'return_statement':
                expr = next((c for c in n.named_children if 'comment' not in c.type), None)
                self.transfer(n, 'result', self.operand(expr))
            elif n.type == 'argument' and by_reference(n):
                arg = clean(argument(n))
                if arg and arg.type == 'identifier' and (old := self.lookup(last_name(arg), arg)):
                    self.rebind(n, last_name(arg), old, UNBOUND)
            elif n.type in NAMES or n.type == 'element_access_expression':
                self.access(n)
        for scope in self.children:
            scope.inspect()
