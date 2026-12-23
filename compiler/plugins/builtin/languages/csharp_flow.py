"""Lexical C# bodies. Preserve the boundary between declarations and dispatch."""
from collections import defaultdict
from copy import copy
from typing import NamedTuple

from csharp import Member, arg_name, clean, initializer, parameters
from csharp_branches import actuals, guards
from csharp_io import argument, constructor, file_effect, path_result
from csharp_types import (ARRAY_ROLES, ARRAY_SIGNATURES, BOOL, BULK_SIGNATURES, CONTAINERS, ENUMERABLES, INDEXED, INT,
                          INTERFACES, ITERATORS, LIST_SIGNATURES, STRING, TASKS, UNKNOWN, Shape, by_reference,
                          collection_effect, collection_result,
                          generic_args, incompatible_scalar, known_type, last_name, modifiers, positions, qualified,
                          type_parameters)
from declarations import ancestors
from graph import cst_fingerprint
from package_flow import emit
from package_scopes import literal_symbol
from package_types import Origin, result_used
from syntax import field, first, header, text, walk


CLOSURES = ('lambda_expression', 'anonymous_method_expression', 'local_function_statement')
SELECTORS = ('member_access_expression', 'conditional_access_expression')
NAMES = ('identifier', 'generic_name', *SELECTORS)
SCOPES = ('block', 'for_statement', 'using_statement', 'fixed_statement', 'switch_section', 'switch_expression_arm')
UNBOUND = Origin({}, UNKNOWN)


def parts(n):
    if n.type == 'member_access_expression':
        return clean(field(n, 'expression')), last_name(field(n, 'name'))
    if n.type == 'conditional_access_expression':
        access = first(n, 'member_binding_expression')
        return clean(field(n, 'condition')), last_name(field(access, 'name')) if access else ''
    return None, last_name(n) if n.type in ('identifier', 'generic_name') else ''


def generic_call(fn):
    """Return the explicitly parameterized method name, if supplied."""
    if fn.type == 'conditional_access_expression':
        fn = first(fn, 'member_binding_expression')
    name = fn and (field(fn, 'name') or fn)
    if name and name.type == 'generic_name':
        return name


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


def direct_collection(ref):
    return ref.direct and (ref.category == 'array' or
                           not ref.value.get('declared') and ref.shape.name not in INTERFACES)


def file_rebinding(base):
    """A writable alias or tuple target can change the handle seen by a later consumer."""
    p = base.parent
    if p.type == 'ref_expression' or p.type == 'argument' and any(c.type in ('ref', 'out') for c in p.children):
        return True
    while p.type == 'argument' and p.parent.type == 'tuple_expression':
        base = p.parent
        p = base.parent
    return p.type == 'assignment_expression' and field(p, 'left') == base


def possibly_rebound(body):
    """Look through captures, tuple assignments and aliases obtained by ref.

    A namesake in a nested function can only prevent context refinement.
    Receiver mutations like data[i] = v keep the array binding itself.
    """
    linear = body.type == 'block' and not any(c.type == 'labeled_statement' for c in body.named_children)
    for n in walk(body):
        if n.type == 'assignment_expression':
            target = clean(field(n, 'left'))
        elif n.type == 'ref_expression' or n.type == 'argument' and by_reference(n):
            target = clean(argument(n))
        elif n.type in ('prefix_unary_expression', 'postfix_unary_expression') and \
                any(c.type in ('++', '--', '&') for c in n.children):
            target = clean(next((c for c in n.named_children if 'comment' not in c.type), None))
        else:
            continue
        if target and target.type == 'identifier':
            # A plain, unconditional local assignment replaces one handle
            # without changing copies made earlier. All other writes may
            # invalidate the lexical order used to recover a creator.
            simple = linear and n.type == 'assignment_expression' and text(field(n, 'operator')) == '=' and \
                n.parent.type == 'expression_statement' and n.parent.parent == body
            yield last_name(target), simple
        elif target and target.type == 'tuple_expression':
            yield from ((last_name(c), False) for c in walk(target) if c.type == 'identifier')


def arms(directive):
    # Preserve the macro boundary. A literal false or a preceding literal
    # true is enough to exclude an arm without guessing build settings.
    while directive:
        condition = field(directive, 'condition')
        other = field(directive, 'alternative')
        if text(condition) != 'false':
            yield [c for c in directive.named_children if c not in (condition, other) and 'comment' not in c.type]
        if text(condition) == 'true':
            break
        directive = other


def iterator_body(body):
    """A nested local iterator does not defer the enclosing function."""
    stack = [body]
    while stack:
        node = stack.pop()
        if node.type == 'yield_statement':
            return True
        if node.type == 'preproc_if':
            for roots in arms(node):
                stack.extend(roots)
        elif node.type not in CLOSURES:
            stack.extend(node.named_children)
    return False


def indices(target, args):
    params = parameters(target.node)
    group = field(target.node, 'parameters')
    if not group or len(params) != len(args) or any(c.type == 'params' for c in group.children):
        return
    return positions([arg_name(p) for p in params], args)


def callback(symbol, arity, declared=False):
    return Origin(dict(symbol=symbol, **({'declared': True} if declared else {})), Shape('callback', arity=arity))


def callbacks(base, shape, **key):
    sources = [dict(registry=v['symbol'], **key) for v in base.values if v.get('symbol')]
    if sources:
        return Origin(sources[0], shape, alternatives=tuple(sources[1:]))
    return Origin({}, shape)


class Binding(NamedTuple):
    block: object
    offset: int
    ref: Origin
    local_function: Member | None = None
    factory: Shape | None = None


class Scope:
    def __init__(self, member, fn, body, caller, parent=None):
        self.member, self.fn, self.body, self.caller, self.parent = member, fn, body, caller, parent
        self.ctx, self.unit, self.index = member.ctx, member.ctx.unit, member.ctx.index
        self.g, self.owner = self.index.g, self.ctx.owner
        self.initializer = not parent and member.kind == 'state'
        self.instance = (parent.instance if parent else not member.static and not self.initializer) and \
            'static' not in modifiers(fn)
        self.locals, self.children, self.closures = defaultdict(list), [], {}
        self.operation_args = set()
        self.guarded = False
        self.barrier = 0
        # Nested methods can reuse the spelling of an outer type parameter.
        # Preserve its lexical owner when checking argument identities.
        self.hidden = parent.hidden.copy() if parent else {}
        for param in type_parameters(fn):
            self.hidden[param] = caller + '.' + param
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
        at = {**self.call_site(n), 'from': self.caller}
        if n.type in (*NAMES, 'invocation_expression', 'object_creation_expression', 'implicit_object_creation_expression'):
            at['expressionHash'] = cst_fingerprint(n)
        self.g.problem(at, message, kind)

    def nodes(self, roots=None):
        if roots is None:
            roots = [c for c in self.body.named_children if c.type == 'global_statement'] \
                if self.body.type == 'compilation_unit' else [self.body]
        stack = list(reversed(roots))
        while stack:
            n = stack.pop()
            if n.type == 'preproc_if':
                yield n
                continue
            if n.type in ('attribute_list', 'typeof_expression', 'sizeof_expression',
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
        params = parameters(self.fn)
        changed, self.unstable = set(), set()
        for name, simple in possibly_rebound(self.body):
            changed.add(name)
            if not simple:
                self.unstable.add(name)
        for i, p in enumerate(params):
            shape = self.ctx.shape(field(p, 'type'), self.hidden)
            name, flags = arg_name(p), modifiers(p)
            if flags & {'out', 'ref', 'in'}:
                self.unstable.add(name)
            value = {} if 'out' in flags else dict(owner=self.caller, index=i)
            if value and name not in changed and not flags & {'ref', 'in'} and not initializer(p):
                value['stable'] = True
            self.locals[name].append(Binding(self.body, 0, Origin(value, shape)))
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

    def declared(self, owner, name, getter=False):
        if (owner, name) in self.index.unmodeled:
            return []
        if getter:
            return self.index.getters.get((owner, name), ())
        # Explicit interface implementations cannot be selected on the
        # implementing class. Accessor symbols are not source method names.
        return [m for m in self.index.members.get((owner, name), ())
                if not m.property_decl and not first(m.node, 'explicit_interface_specifier')]

    def members(self, n, depth=0, receiver=None, getter=False):
        if not n or depth > 24 or n.type not in NAMES:
            return []
        obj, name = parts(n)
        if not obj:
            local = self.lookup(name, n)
            if local:
                return [local.local_function] if local.local_function and not getter else []
            own = self.declared(self.owner, name, getter)
            if own:
                return [m for m in own if self.instance or m.static]
            if name in self.index.names[self.owner]:
                return []
            if any((owner, name) in self.index.unmodeled for owner in self.ctx.static):
                return []
            return [m for owner in self.ctx.static for m in self.declared(owner, name, getter)
                    if m.static and not m.private and not any('this' in modifiers(p) for p in parameters(m.node))]
        if obj.type == 'this':
            owner, static = self.owner if self.instance else '', False
        else:
            owner = self.type_name(obj)
            static = bool(owner)
            if not owner:
                shape = (receiver or self.operand(obj, depth+1)).shape
                owner = shape.name if shape.category == 'instance' else ''
        return [m for m in self.declared(owner, name, getter) if m.static == static and
                (not m.private or self.owner == owner or self.owner.startswith(owner + '.'))]

    def overload(self, fn, args, matches, depth):
        # Select by fixed arity only. A default or expanded parameter can
        # make two apparently different arities compete. Do not try to
        # rank implicit conversions, type inference or extension methods.
        if generic_call(fn) or len({m.ctx.owner for m in matches}) != 1:
            return None, None
        choices = []
        for m in matches:
            group = field(m.node, 'parameters')
            params = parameters(m.node)
            if m.kind != 'function' or not m.symbol or not group or first(m.node, 'attribute_list') or \
                    any(c.type == 'params' for c in group.children) or \
                    any(initializer(p) or first(p, 'attribute_list') for p in params):
                return None, None
            self.g.depend(self.caller, m.symbol)
            if len(params) == len(args):
                choices.append((m, params))
        if len(choices) != 1:
            return None, None
        m, params = choices[0]
        order = indices(m, args)
        if order is None or type_parameters(m.node):
            return None, None
        for arg, pos in zip(args, order):
            p = params[pos]
            expected = m.ctx.shape(field(p, 'type'))
            if by_reference(arg) or modifiers(p) or not known_type(expected) or \
                    self.operand(argument(arg), depth+1).shape != expected:
                return None, None
        return m, order

    def destination(self, fn, args, depth=0):
        matches = self.members(fn, depth)
        if not matches:
            return None, None
        m = matches[0]
        if len(matches) > 1:
            return self.overload(fn, args, matches, depth)
        if m.kind == 'function' and (m.symbol or m.external):
            order = indices(m, args)
            if order is not None:
                # A lone in-source method can still be inapplicable. An
                # extension may receive the call instead, so its result
                # cannot inherit the in-source declaration's return type.
                hidden = type_parameters(m.node)
                if (generic := generic_call(fn)) and len(generic_args(generic)) != len(hidden):
                    return None, None
                params = parameters(m.node)
                for a, pos in zip(args, order):
                    expr = clean(argument(a))
                    if expr and expr.type in ('identifier', 'string_literal', 'raw_string_literal',
                                              'verbatim_string_literal', 'integer_literal', 'boolean_literal'):
                        expected = m.ctx.shape(field(params[pos], 'type'), hidden)
                        if incompatible_scalar(expected, self.operand(expr, depth+1).shape):
                            return None, None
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

    def creation_shape(self, n, depth=0):
        if n.type != 'implicit_object_creation_expression':
            return self.ctx.shape(field(n, 'type'), self.hidden)
        # Target-typed new requires a declaration or a resolved LHS. Do
        # not infer an overload from the spelling of a constructor argument.
        p = n.parent
        if p.type == 'variable_declarator':
            return self.ctx.shape(field(p.parent, 'type'), self.hidden)
        if p.type == 'property_declaration':
            return self.ctx.shape(field(p, 'type'), self.hidden)
        if p.type == 'assignment_expression' and p.parent.type not in ('initializer_expression', 'with_initializer_expression'):
            return self.operand(field(p, 'left'), depth+1).shape
        return UNKNOWN

    def operand(self, n, depth=0):
        n = clean(n)
        if not n or depth > 24:
            return UNBOUND
        if n in self.closures:
            return self.closures[n]
        if n.type in ('string_literal', 'raw_string_literal', 'verbatim_string_literal'):
            return Origin(dict(literal=True), STRING)
        if n.type == 'boolean_literal':
            return Origin({}, BOOL)
        if n.type == 'integer_literal' and text(n).isdecimal() and len(text(n)) <= 10 and int(text(n)) <= 2147483647:
            return Origin({}, INT)
        if n.type == 'prefix_unary_expression' and n.children[0].type == '!':
            inner = next((c for c in n.named_children if 'comment' not in c.type), None)
            if self.operand(inner, depth+1).shape == BOOL:
                return Origin({}, BOOL)
        if n.type == 'binary_expression' and text(field(n, 'operator')) in ('==', '!=', '&&', '||'):
            if all(self.operand(field(n, side), depth+1).shape == BOOL for side in ('left', 'right')):
                return Origin({}, BOOL)
        # An index can be computed from Count, Length or another int.
        # Check both operands before treating an operator as built-in.
        if n.type == 'binary_expression' and text(field(n, 'operator')) in ('+', '-', '*', '/', '%', '&', '|', '^'):
            if all(self.operand(field(n, side), depth+1).shape == INT for side in ('left', 'right')):
                return Origin({}, INT)
        if n.type in ('prefix_unary_expression', 'postfix_unary_expression') and \
                any(c.type in ('++', '--', '+', '-', '~') for c in n.children):
            inner = next((c for c in n.named_children if 'comment' not in c.type), None)
            if self.operand(inner, depth+1).shape == INT:
                return Origin({}, INT)
        if n.type == 'this' and self.instance:
            return Origin({}, Shape('instance', self.owner))
        if n.type == 'conditional_expression':
            yes = self.operand(field(n, 'consequence'), depth+1)
            no = self.operand(field(n, 'alternative'), depth+1)
            if yes.shape == no.shape and yes.value and no.value and (
                    yes.category in CONTAINERS | {'callback', 'file', 'string', 'enumerable', 'iterator'} or
                    yes.value.get('result') and yes.value == no.value):
                return yes.merge(no)
            return UNBOUND
        if n.type in NAMES:
            if n.type == 'identifier' and (row := self.lookup(last_name(n), n)):
                ref = row.ref
                if ref.producer and (ref.producer[0] != self.caller or last_name(n) in self.unstable):
                    return ref._replace(producer=None)
                if ref.direct and (last_name(n) in self.unstable or row.block.start_byte < self.body.start_byte or
                        row.offset < self.barrier and ref.value.get('symbol') not in self.index.fixed):
                    return ref.project(ref.shape)
                return ref
            base = None
            if n.type == 'member_access_expression' and (prop := text(field(n, 'name'))) in ('Count', 'Length'):
                base = self.operand(field(n, 'expression'), depth+1)
                if collection_effect(base.shape, prop, None) == 'read':
                    return Origin({}, INT)
            matches = self.members(n, depth, base)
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
                if item.category == 'callback':
                    return callbacks(base, item, **selector(arguments(n)[0]))
                if item.category in CONTAINERS:
                    return base.project(item)
                return Origin({}, item)
        if n.type == 'array_creation_expression':
            return Origin({}, self.ctx.shape(field(n, 'type'), self.hidden))
        if n.type == 'implicit_array_creation_expression':
            return Origin({}, Shape('array'))
        if n.type in ('object_creation_expression', 'implicit_object_creation_expression', 'cast_expression'):
            shape = self.creation_shape(n, depth)
            args = arguments(n)
            if shape.category == 'file' and n.type != 'cast_expression':
                return constructor(self, shape, args, depth) or Origin({}, shape)
            if n.type == 'implicit_object_creation_expression':
                return UNBOUND
            if shape.category == 'callback':
                inner = field(n, 'value') if n.type == 'cast_expression' else argument(args[0]) if len(args) == 1 else None
                return self.operand(inner, depth+1).project(shape)
            return Origin({}, shape)
        if n.type == 'invocation_expression':
            fn, args = clean(field(n, 'function')), arguments(n)
            if fn:
                obj, method = parts(fn)
                api = self.api(obj, method, n)
                path = path_result(self, api, method, args, depth, obj)
                if path:
                    return path
                m, _ = self.destination(fn, args, depth+1)
                if m and m.symbol:
                    producer = (self.caller, n) if m.static and not self.guarded else None
                    return Origin(dict(result=m.symbol), m.shape, producer=producer)
                # Obtaining an enumerator does not yet run the iterator.
                if obj and method in ('GetEnumerator', 'GetAsyncEnumerator') and not args and not generic_call(fn):
                    source = self.operand(obj, depth+1)
                    protocol = ENUMERABLES.get(source.shape.name)
                    if source.category == 'enumerable' and protocol and protocol[0] == method:
                        return source.project(Shape('iterator', protocol[1], arguments=source.shape.arguments))
        return UNBOUND

    def bind(self, n):
        if n.type == 'variable_declarator':
            name, init = field(n, 'name'), initializer(n)
            if not name:
                return
            if first(n.parent, 'ref_type'):
                self.unstable.add(last_name(name))
            shape = self.ctx.shape(field(n.parent, 'type'), self.hidden)
            ref = self.operand(init)
            factory = None
            if first(n.parent, 'implicit_type'):
                shape = ref.shape
                if ref == UNBOUND:
                    factory = self.factory_item(init)
                elif shape.name in TASKS and clean(init).type == 'invocation_expression' and any(
                        self.operand(argument(a)).category == 'dynamic' for a in arguments(clean(init))):
                    shape = Shape('dynamic')
            # Preserve static collection identity for a lexical copy only
            # until an intervening call or store could replace its source.
            # A fixed allocation can outlive that boundary, not a rebind.
            state = self.state(clean(init))
            exact = ref.direct and ref.shape == shape and state and state.static and ref.category in CONTAINERS
            self.locals[last_name(name)].append(Binding(self.block(n), n.end_byte, ref if exact else ref.project(shape),
                                                        factory=factory))
        elif n.type in ('declaration_pattern', 'declaration_expression', 'catch_declaration', 'recursive_pattern'):
            name = field(n, 'name')
            if name:
                block = n.parent if n.type == 'catch_declaration' else self.block(n)
                shape = self.ctx.shape(field(n, 'type'), self.hidden)
                self.locals[last_name(name)].append(Binding(block, n.end_byte, Origin({}, shape)))
        elif n.type == 'foreach_statement':
            source = clean(field(n, 'right'))
            items = self.operand(source)
            if items.category in CONTAINERS and source.type != 'element_access_expression':
                basis = 'intrinsic' if items.category == 'array' else 'protocol'
                self.observe(source, items, 'read', '.', direct_collection(items),
                             contract=dict(basis=basis, role='receiver'))
            elif items.category not in CONTAINERS:
                self.consume(n, items, any(c.type == 'await' for c in n.children))
            name = field(n, 'left')
            if name and name.type == 'identifier':
                shape = self.ctx.shape(field(n, 'type'), self.hidden)
                ref = Origin({}, shape)
                if items.shape.element and items.shape.element.category == 'callback' and \
                        items.category in ('array', 'list', 'readonly_list'):
                    if first(n, 'implicit_type'):
                        shape = items.shape.element
                    if shape.category == 'callback' and compatible(shape, items.shape.element):
                        ref = callbacks(items, shape)
                self.locals[last_name(name)].append(Binding(field(n, 'body'), name.end_byte, ref))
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
            merged = old.ref.merge(new) if old.ref.value and new.value else \
                (old.ref if old.ref.value else new)._replace(producer=None)
            self.locals[name].append(Binding(old.block, block.end_byte, merged.project(shape)))
        else:
            self.locals[name].append(Binding(old.block, n.end_byte, new))

    def transfer(self, n, kind, ref, **extra):
        values = [v for v in ref.values if v and not v.get('literal')]
        for value in values:
            if target := value.get('symbol') or value.get('registry') or value.get('result'):
                self.g.depend(self.caller, target)
        returned = kind == 'result' and n and n.type == 'invocation_expression'
        if kind == 'receiver' or kind == 'argument' and extra.get('to') and not extra.get('declared'):
            extra.update(self.producer_site(ref))
        at = self.call_site(n) if returned or kind in ('invoke', 'receiver', 'argument') else self.unit.site(n)
        if kind in ('invoke', 'receiver'):
            # All alternatives explain a single expression. The wire format
            # bounds that union; leave a wider dispatch unresolved.
            if len(values) > 16:
                return
            if len(values) > 1:
                extra['alternatives'] = values[1:]
            extra['expressionHash'] = cst_fingerprint(n)
            values = values[:1]
        if kind == 'result' and len(values) == 1:
            value = values[0]
            carrier = value.get('owner') == self.caller and value.get('stable') or returned and value.get('result')
            if carrier and not value.get('awaited') and (self.body.type != 'block' or
                    [c.type for c in self.body.named_children if 'comment' not in c.type] == ['return_statement']):
                extra['singleReturn'] = True
        for value in values:
            emit(self.g, at, self.caller, kind, value, **extra)
        if returned:
            emit(self.g, at, self.caller, 'result', dict(invocation=cst_fingerprint(n)))

    def observe(self, n, ref, kind, method, direct=False, argument=None, domain=None, previous=None, operand=None,
                contract=None):
        operation = dict(kind=kind, method=method, expression=text(n)[:360],
                         certainty='direct' if direct and not self.guarded else 'open')
        if argument:
            operation['argumentSite'] = self.unit.site(argument)
        if domain:
            operation['resourceKind'] = domain
        if operand:
            operation['operand'] = operand
        if contract:
            operation['contract'] = contract
        if previous:
            operation['previous'] = {**self.unit.site(previous), 'expression': text(previous)[:360]}
        for value in ref.values:
            if value and (not value.get('literal') or domain):
                source = self.producer_site(ref) if operation['certainty'] == 'open' and (argument or not domain) else {}
                emit(self.g, self.unit.site(n), self.caller, 'receiver', value, operation=operation, **source)
                if value.get('symbol'):
                    self.g.depend(self.caller, value['symbol'])

    def producer_site(self, ref):
        if ref.producer and ref.value.get('result') and not ref.alternatives and not self.guarded:
            caller, origin = ref.producer
            if caller == self.caller and not any(self.operand(argument(a)).category == 'dynamic' for a in arguments(origin)):
                return {'producerSite': self.call_site(origin)}
        return {}

    def consume(self, n, ref, asynchronous):
        extra = self.producer_site(ref)
        for value in ref.values:
            if value.get('resourceKind') or not (value.keys() & {'result', 'owner', 'registry'}):
                continue
            emit(self.g, self.call_site(n), self.caller, 'invoke', value, channel='iterator',
                 key='async' if asynchronous else 'sync', expression=text(n)[:360], **extra)

    def array_operation(self, n, method, args, values):
        names = ARRAY_SIGNATURES.get((method, len(args)))
        if not names or any(by_reference(arg) for arg in args):
            return
        order = positions(names, args)
        if not order:
            return
        roles = [(arg, value, ARRAY_ROLES[names[i]]) for arg, value, i in zip(args, values, order)
                 if names[i] in ARRAY_ROLES]
        if any(ref.category != 'array' for _, ref, _ in roles):
            return
        if any(value.category in CONTAINERS or incompatible_scalar(INT, value.shape)
               for i, value in zip(order, values) if names[i] not in ARRAY_ROLES and names[i] != 'value'):
            return
        for arg, ref, kind in roles:
            # The assembly is not resolved. A source-level match supplies
            # open evidence at each array argument, including named ones.
            self.operation_args.add(arg)
            role = 'receiver' if len(roles) == 1 else 'source' if kind == 'read' else 'destination'
            self.observe(n, ref, kind, 'System.Array.' + method, argument=argument(arg),
                         contract=dict(basis='intrinsic', role=role))
        return True

    def awaited_item(self, n):
        """Only a BCL task supplies a type argument. Never execute its producer here."""
        if not n:
            return
        source = self.operand(n)
        if n.type == 'invocation_expression' and source == UNBOUND:
            fn, args = clean(field(n, 'function')), arguments(n)
            if fn and fn.type == 'member_access_expression' and parts(fn)[1] == 'ConfigureAwait':
                if generic_call(fn) or len(args) != 1 or by_reference(args[0]) or \
                        positions(('continueOnCapturedContext',), args) != [0] or \
                        self.operand(argument(args[0])).shape != BOOL:
                    return
                n = parts(fn)[0]
                if not n:
                    return
                source = self.operand(n)
        if n.type == 'invocation_expression' and any(
                by_reference(a) or self.operand(argument(a)).category == 'dynamic' for a in arguments(n)):
            return
        shape = source.shape
        if source == UNBOUND and n.type in ('identifier', 'invocation_expression'):
            shape = self.factory_item(n)
            if not shape or shape == UNKNOWN:
                return shape
        if shape.category == 'reference' and shape.name in TASKS and len(shape.arguments) == 1:
            result = shape.arguments[0]
            if known_type(result, lexical=True):
                return result

    def factory_item(self, n):
        """Keep the result of an unbound factory as open evidence for a named item."""
        n = clean(n)
        if not n:
            return
        if n.type == 'await_expression':
            return self.awaited_item(clean(argument(n)))
        if n.type == 'identifier':
            row = self.lookup(last_name(n), n)
            return row.factory if row and last_name(n) not in self.unstable else None
        if n.type != 'invocation_expression' or not (fn := clean(field(n, 'function'))) or \
                fn.type not in ('identifier', 'member_access_expression') or generic_call(fn):
            return
        args = arguments(n)
        if any(by_reference(a) or self.operand(argument(a)).category == 'dynamic' for a in args):
            return
        obj, method = parts(fn)
        source = self.operand(obj if obj and method == 'Invoke' else fn)
        if source.category == 'callback':
            if source.shape.name == 'System.Func' and source.shape.arity == len(args):
                return source.shape.arguments[-1]
            return
        if self.members(fn):
            return
        root = obj or fn
        while root and root.type in SELECTORS:
            if self.operand(root).category == 'dynamic':
                return
            root = parts(root)[0]
        if not root or root.type not in ('identifier', 'this') or self.operand(root).category == 'dynamic':
            return
        return UNKNOWN

    def possible_element(self, expected, value, arg, role):
        if not known_type(expected, lexical=True):
            return False
        actual = value.shape
        if role == 'item' and value == UNBOUND:
            actual = self.factory_item(argument(arg))
            if actual is None:
                return False
            if actual == UNKNOWN:
                return expected.category in ('instance', 'reference')
        # A missing assembly can leave both the declaration and the operand
        # with the same lexical type. Never identify two anonymous unknowns.
        if expected == actual:
            return True
        if role != 'item' or expected.category not in ('instance', 'reference'):
            return False
        return known_type(actual, lexical=True) and self.index.possible_base(self.caller, actual, expected)

    def collection_operation(self, n, fn, receiver, method, args, values, dynamic):
        if receiver.category not in CONTAINERS or generic_call(fn):
            return
        shape = receiver.shape
        direct = direct_collection(receiver) and fn.type != 'conditional_access_expression' and not dynamic
        names = LIST_SIGNATURES.get((method, len(args)))
        item = None
        if names and receiver.category in ('list', 'collection'):
            order = positions(names, args)
            if dynamic or not order or any(by_reference(arg) for arg in args):
                return
            for pos, value, arg in zip(order, values, args):
                role = names[pos]
                if role == 'array':
                    expected = Shape('array', arity=1, element=shape.element)
                else:
                    expected = shape.element if role == 'item' else INT
                if role == 'item':
                    item = value
                    if expected.category == 'callback' and not value.shape.name and compatible(expected, value.shape):
                        # Arity can supply an open store for a method group.
                        # Its full delegate conversion has not been checked.
                        direct = False
                        continue
                if not known_type(expected) or value.shape != expected:
                    if not self.possible_element(expected, value, arg, role):
                        return
                    direct = False
            if method == 'CopyTo':
                if len(args) != 2 and shape.name != 'System.Collections.Generic.List':
                    return
                dest = order.index(names.index('array'))
                self.operation_args.add(args[dest])
                # Report each known side independently. Passing the array
                # to this operation is not a separate mutable escape.
                self.observe(n, receiver, 'read', method, argument=parts(fn)[0],
                             contract=dict(basis='protocol', role='source'))
                self.observe(n, values[dest], 'write', method, argument=argument(args[dest]),
                             contract=dict(basis='protocol', role='destination'))
                return True
        effect = collection_effect(shape, method, len(args))
        if not effect:
            return
        if names := BULK_SIGNATURES.get(method):
            order = positions(names, args)
            if dynamic or not order or any(by_reference(arg) for arg in args) or \
                    'index' in names and values[order.index(0)].shape != INT:
                return
            pos = order.index(len(names)-1)
            source = values[pos]
            if source.category in CONTAINERS and not source.category.endswith('map'):
                if source.category == 'array' and source.shape.arity != 1 or \
                        not known_type(shape.element, lexical=True) or source.shape.element != shape.element:
                    return
                self.operation_args.add(args[pos])
                self.observe(n, source, 'read', method, argument=argument(args[pos]),
                             contract=dict(basis='protocol', role='source'))
            elif source.shape.name != 'System.Collections.Generic.IEnumerable' or \
                    source.shape.arguments != (shape.element,):
                return
            self.observe(n, receiver, effect, method, direct, argument=parts(fn)[0],
                         contract=dict(basis='protocol', role='destination'))
            return True
        contract = dict(basis='protocol', role='receiver')
        if effect == 'write' and not dynamic and result_used(n):
            if result := collection_result(shape, method, args, values):
                contract['result'] = result
        self.observe(n, receiver, effect, method, direct, contract=contract)
        if method in ('Add', 'Insert', 'TryAdd') and receiver.value.get('symbol') and shape.element and \
                shape.element.category == 'callback':
            if item:
                self.transfer(n, 'store', item, to=receiver.value['symbol'])
            elif not any(field(a, 'name') for a in args) and compatible(shape.element, values[-1].shape):
                key = selector(args[0]) if len(args) == 2 else {}
                self.transfer(n, 'store', values[-1], to=receiver.value['symbol'], **key)
        return True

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
        if target and target.external and not dynamic and not self.guarded:
            self.g.anchor(self.unit.site(n), 'foreign', self.caller, declaration=target.external,
                          arguments=[text(a) for a in args], boundary={})
        elif target and target.symbol:
            dest = dict(to=target.symbol)
            if not dynamic and not self.guarded and not generic_call(fn):
                actuals(self, n, target, args, order, values)
            if target.static and not dynamic and not self.guarded:
                self.g.ref(self.call_site(n), self.caller, target.symbol, 'call')
            else:
                # A declaration supplies a candidate and formal parameters,
                # never proof that this implementation was dispatched.
                self.problem(n, ('Conditional C# method ' if self.guarded else 'Runtime C# method receiver ') + method)
                self.transfer(n, 'invoke', callback(target.symbol, len(args), True))
                dest['declared'] = True
        elif method in self.index.reflection:
            self.problem(n, 'Dynamic dispatch ' + method, 'reflection')
        elif api == 'System.Array' and not dynamic and self.array_operation(n, method, args, values):
            pass
        elif file_effect(self, n, api, method, args, receiver, obj) or \
                api == 'System.IO.Path' and path_result(self, api, method, args, 0):
            pass
        elif self.collection_operation(n, fn, receiver, method, args, values, dynamic):
            pass
        else:
            callable_ = receiver if method == 'Invoke' else self.operand(fn)
            self.problem(n, 'Unresolved C# invocation ' + (method or text(fn)[:120]))
            if callable_.category == 'callback' and callable_.shape.arity in (None, len(args)) and \
                    not any(m.kind == 'function' for m in self.members(fn)):
                self.transfer(n, 'invoke', callable_)
            elif not args and not generic_call(fn) and receiver.category == 'iterator' and \
                    ITERATORS.get(receiver.shape.name) == method:
                self.consume(n, receiver, method == 'MoveNextAsync')
            elif receiver.value and receiver.category != 'callback':
                self.transfer(n, 'receiver', receiver)
        self.arguments(n, target, args, values, order, dest)

    def arguments(self, n, target, args, values, order, dest):
        params = parameters(target.node) if dest else ()
        for i, (arg, value) in enumerate(zip(args, values)):
            pos = order[i] if dest else i
            if by_reference(arg):
                passing = next(c.type for c in arg.children if c.type in ('ref', 'out', 'in'))
                if not dest or passing == 'out' or passing not in modifiers(params[pos]):
                    continue
            if dest:
                shape = target.ctx.shape(field(params[pos], 'type'), type_parameters(target.node))
                if not compatible(shape, value.shape):
                    continue
            self.transfer(n, 'argument', value, index=pos, **dest)

    def construct(self, n):
        shape = self.creation_shape(n)
        if shape.category == 'file':
            if not constructor(self, shape, arguments(n), 0, n) and shape.name != 'System.IO.FileInfo':
                self.problem(n, 'Unresolved C# constructor ' + shape.name)
            return
        if shape.category != 'instance' or n.type == 'implicit_object_creation_expression':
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
        values = [self.operand(argument(a)) for a in args]
        if not self.guarded and not any(v.category == 'dynamic' for v in values):
            actuals(self, n, target, args, order, values)
        self.arguments(n, target, args, values, order, dict(to=target.symbol, declared=True))

    def file_sources(self, target, expr):
        # A path or factory may change while both the handle declaration
        # and the assigning method remain textually unchanged.
        for value in self.operand(expr).values:
            if source := value.get('symbol') or value.get('result'):
                self.g.depend(target, source)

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
        if ref.category == 'file' and ref.value.get('symbol') and lhs.type in NAMES:
            self.file_sources(ref.value['symbol'], rhs)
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

    def getter(self, n, base, name, receiver):
        # A declaration supplies a call edge to the accessor, never a
        # shortcut to storage used somewhere inside its implementation.
        p = base.parent
        if name not in self.index.getter_names or generic_call(n) or \
                p.type == 'assignment_expression' and field(p, 'left') == base and text(field(p, 'operator')) == '=' or \
                p.type == 'ref_expression' or p.type == 'argument' and by_reference(p):
            return
        matches = self.members(n, receiver=receiver, getter=True)
        if len(matches) != 1 or not (target := matches[0]).symbol:
            return
        if target.static and not self.guarded:
            self.g.ref(self.unit.site(n), self.caller, target.symbol, 'call')
        else:
            self.problem(n, 'Runtime C# property getter ' + name)
            self.transfer(n, 'invoke', callback(target.symbol, 0, True))

    def access(self, n):
        base = n
        while base.parent.type == 'parenthesized_expression' or \
                base.parent.type == 'postfix_unary_expression' and base.parent.children[-1].type == '!':
            base = base.parent
        p = base.parent
        # Selecting the row in rows[i][j] observes the outer container.
        # Only the innermost receiver name is part of that same observation.
        indexed = n.type == 'element_access_expression'
        if p.type in SELECTORS or p.type == 'invocation_expression' and field(p, 'function') == base or \
                not indexed and p.type == 'element_access_expression' and field(p, 'expression') == base or \
                p.type in ('foreach_statement', 'tuple_pattern') and field(p, 'left') == base or \
                p.type == 'assignment_expression' and p.parent.type in ('initializer_expression', 'with_initializer_expression') \
                and field(p, 'left') == base:
            return
        if indexed:
            ref = self.operand(field(n, 'expression'))
            if ref.category not in INDEXED or ref.category != 'array' and len(arguments(n)) != 1:
                return
            direct = direct_collection(ref)
        else:
            obj, name = parts(n)
            if p in self.operation_args:
                return
            if p.type == 'argument' and not by_reference(p):
                passed = self.operand(n)
                if passed.category in CONTAINERS and passed.value.get('symbol') and not passed.value.get('declared'):
                    if not self.guarded:
                        self.g.ref(self.unit.site(n), self.caller, passed.value['symbol'], 'unknown', 'argument')
                    return
            if obj:
                receiver = self.operand(obj)
                effect = collection_effect(receiver.shape, name, None)
                if effect:
                    direct = direct_collection(receiver) and n.type != 'conditional_access_expression'
                    basis = 'intrinsic' if receiver.category == 'array' else 'protocol'
                    self.observe(n, receiver, effect, name, direct, contract=dict(basis=basis, role='receiver'))
                    return
            found = self.members(n, receiver=receiver if obj else None)
            if not found:
                self.getter(n, base, name, receiver if obj else None)
                return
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
            if ref.category == 'file':
                # This slot represents the file reached through the handle.
                # Replacing it changes review evidence, not file contents.
                # Visit RHS calls and constructors separately, and retain
                # the unresolved escape below for by-reference arguments.
                self.g.depend(self.caller, m.symbol)
                if file_rebinding(base):
                    self.g.depend(m.symbol, self.caller)
                if p.type == 'assignment_expression' and field(p, 'left') == base:
                    return
        op = None
        if p.type == 'assignment_expression' and field(p, 'left') == base:
            op = text(field(p, 'operator'))
        elif p.type in ('prefix_unary_expression', 'postfix_unary_expression'):
            op = next((c.type for c in p.children if c.type in ('++', '--')), None)
        if p.type == 'ref_expression' or p.type == 'argument' and by_reference(p) or \
                p.type == 'prefix_unary_expression' and p.children[0].type == '&':
            if ref.value.get('symbol') and not self.guarded:
                self.g.ref(self.unit.site(n), self.caller, ref.value['symbol'], 'unknown', 'by reference')
            return
        if indexed:
            basis = 'index' if ref.category == 'array' else 'protocol'
        else:
            basis = 'protocol' if m.node.type == 'property_declaration' else 'field'
        contract = dict(basis=basis, role='receiver') if ref.category != 'file' else None
        if op:
            if indexed and ref.category.startswith('readonly'):
                return
            if not indexed and (m.static or not obj or obj.type == 'this') and self.initializing(m, p, op):
                self.g.depend(m.symbol, self.caller)
                return
            self.observe(p, ref, 'write', ('[]' if indexed else '') + op, direct,
                         previous=n if op != '=' else None, contract=contract)
        elif indexed:
            self.observe(n, ref, 'read', '[]', direct, contract=contract)
        elif ref.category == 'value' or ref.category == 'string' and p.type not in ('argument', 'variable_declarator'):
            self.observe(n, ref, 'read', '.', direct, contract=contract)

    def alternatives(self, directive):
        # A branch can contribute possible operations, never an unconditional
        # binding for an adjacent arm. Merge only aliases that can outlive it.
        changed = {}
        for roots in arms(directive):
            arm = copy(self)
            arm.guarded = True
            arm.initialized = self.initialized.copy()
            arm.locals = defaultdict(list, {name: list(rows) for name, rows in self.locals.items()})
            nodes = list(arm.nodes(roots))
            # Mutually exclusive builds can implement a producer by
            # returning an existing iterator or by yielding elements. An
            # explicit return value belongs to the immediate implementation.
            if self.immediate and any(n.type == 'return_statement' and n.named_children for n in nodes):
                arm.caller = self.immediate
            for n in nodes:
                if n.type == 'local_function_statement':
                    arm.locals[last_name(field(n, 'name'))].append(Binding(arm.block(n), 0, UNBOUND))
            arm.visit(nodes)
            for name, rows in arm.locals.items():
                for row in rows[len(self.locals.get(name, ())):]:
                    if row.block.end_byte <= directive.end_byte:
                        continue
                    old = changed.get(name) or self.lookup(name, directive)
                    merged = old.ref.merge(row.ref) if old else UNBOUND
                    changed[name] = Binding(row.block, directive.end_byte, merged.project(merged.shape))
        for name, row in changed.items():
            self.locals[name].append(row)
        self.barrier = directive.end_byte

    def inspect(self):
        self.add_parameters()
        self.immediate = None
        # An iterator method returns a handle. Its body is entered only by
        # the corresponding iteration protocol, even inside a conditional.
        if self.body.type == 'block' and iterator_body(self.body):
            name = self.caller.partition('#')[2] + '.<body>'
            site = self.unit.site(self.body)
            symbol = self.g.symbol(site, name, 'function', False, node=self.body)
            if not symbol:
                return
            self.ctx.bind(symbol)
            emit(self.g, site, self.caller, 'store', dict(symbol=symbol, declared=True), to=self.caller,
                 channel='iterator', key='async' if 'async' in modifiers(self.fn) else 'sync')
            self.g.depend(symbol, self.caller)
            self.immediate = self.caller
            self.caller = symbol
        nodes = list(self.nodes())
        self.jumps = any(n.type in ('goto_statement', 'labeled_statement') for n in nodes)
        for n in nodes:
            if n.type in CLOSURES:
                self.child(n)
        if self.initializer:
            if self.member.shape.category == 'callback':
                self.transfer(self.body, 'store', self.operand(self.body), to=self.member.symbol)
            elif self.member.shape.category == 'file':
                self.file_sources(self.member.symbol, self.body)
        elif self.body.type != 'block':
            expr = self.body if self.body.type != 'arrow_expression_clause' else argument(self.body)
            self.transfer(expr, 'result', self.operand(expr))
        self.visit(nodes)
        for scope in self.children:
            scope.inspect()

    def visit(self, nodes):
        ends = []
        for n in nodes:
            while ends and ends[-1] <= n.start_byte:
                self.barrier = ends.pop()
            if n.type in ('invocation_expression', 'assignment_expression', 'object_creation_expression'):
                ends.append(n.end_byte)
            if n.type == 'preproc_if':
                self.alternatives(n)
            elif n.type in ('if_statement', 'conditional_expression', 'binary_expression') and \
                    not self.guarded and not self.jumps:
                guards(self, n)
            elif n.type in ('variable_declarator', 'declaration_pattern', 'declaration_expression', 'catch_declaration',
                          'recursive_pattern', 'foreach_statement', 'tuple_pattern'):
                self.bind(n)
            elif n.type == 'assignment_expression':
                self.assign(n)
            elif n.type == 'invocation_expression':
                self.invoke(n)
            elif n.type in ('object_creation_expression', 'implicit_object_creation_expression'):
                self.construct(n)
            elif n.type == 'return_statement':
                expr = next((c for c in n.named_children if 'comment' not in c.type), None)
                call = clean(expr)
                self.transfer(call if call and call.type == 'invocation_expression' else n, 'result', self.operand(expr))
            elif n.type == 'argument' and by_reference(n):
                arg = clean(argument(n))
                if arg and arg.type == 'identifier' and (old := self.lookup(last_name(arg), arg)):
                    if any(c.type == 'out' for c in n.children):
                        self.rebind(n, last_name(arg), old, UNBOUND)
                    elif any(c.type == 'ref' for c in n.children):
                        self.rebind(n, last_name(arg), old, old.ref)
            elif n.type in NAMES or n.type == 'element_access_expression':
                self.access(n)
