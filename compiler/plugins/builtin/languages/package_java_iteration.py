"""Separate construction of a Java iterator from operations on the returned value."""
from collections import defaultdict
from typing import NamedTuple

from package_flow import emit, unwrap
from package_go import arguments
from package_java import ITERABLE, ITERATORS, PIPELINES
from package_types import Origin, collection_effect, java_name, modifiers
from syntax import field, first, text


TERMINALS = {'forEach': (1,), 'forEachOrdered': (1,), 'findFirst': (0,), 'findAny': (0,), 'toArray': (0, 1),
             'toList': (0,), 'collect': (1, 3), 'reduce': (1, 2, 3), 'min': (0, 1), 'max': (0, 1),
             'count': (0,), 'sum': (0,), 'average': (0,), 'summaryStatistics': (0,),
             'anyMatch': (1,), 'allMatch': (1,), 'noneMatch': (1,)}


class Product(NamedTuple):
    protocol: str
    step: str
    probe: str | None = None
    stages: tuple = ()


def site(scope, n):
    return scope.uses.g.loc(scope.uses.file, n.start_byte, n.end_byte)


def unaliased(scope, n):
    """Only an unchanged, in-scope local can identify a particular invocation."""
    for _ in range(16):
        n = unwrap(n)
        if not n or n.type != 'identifier':
            return n
        name = text(n)
        if scope.changed is None or name in scope.changed:
            return
        local = scope.lookup(name, n)
        if not local or not local.offset:
            return
        decl = scope.uses.java_scope.locals.get((None, local.offset, name))
        if not decl or decl.type != 'variable_declarator' or decl.start_byte < scope.body.start_byte:
            return
        n = field(decl, 'value')


def interfaces(cls, imports, hidden):
    if cls.type == 'object_creation_expression':
        typ = field(cls, 'type')
        return {java_name(typ, imports, hidden)} if typ else set()
    bases = field(cls, 'interfaces')
    group = bases and first(bases, 'type_list')
    return {java_name(t, imports, hidden) for t in group.named_children if 'comment' not in t.type} if group else set()


def jdk_source(scope, n):
    """A method spelled stream or map alone says nothing about execution."""
    method = text(field(n, 'name'))
    obj = unwrap(field(n, 'object'))
    collections = method in ('stream', 'parallelStream') and not arguments(n)
    if collections:
        if not obj or obj.type != 'method_invocation' or not arguments(obj) or \
                text(field(obj, 'name')) not in ('of', 'copyOf'):
            return False
        obj = unwrap(field(obj, 'object'))
    uses = scope.uses
    if not obj or uses.bound_root(obj, n):
        return False
    owner = java_name(obj, uses.imports, uses.hidden)
    if collections:
        return owner in ('java.util.List', 'java.util.Set')
    if owner not in PIPELINES or owner == 'java.util.stream.BaseStream':
        return False
    args = arguments(n)
    if method == 'of':
        return bool(args)
    if method == 'ofNullable':
        value = unwrap(args[0]) if len(args) == 1 else None
        return owner == 'java.util.stream.Stream' and value and value.type != 'null_literal'
    if method in ('range', 'rangeClosed') and len(args) == 2:
        if owner not in ('java.util.stream.IntStream', 'java.util.stream.LongStream'):
            return False
        if all(arg.type == 'decimal_integer_literal' and len(text(arg)) < 20 and text(arg).isdecimal() for arg in args):
            start, end = (int(text(arg)) for arg in args)
            return start < end or start == end and method == 'rangeClosed'
        return True
    return len(args) in {'concat': (2,), 'iterate': (2, 3), 'generate': (1,)}.get(method, ())


def pipeline(scope, n, protocol):
    """A returned lazy pipeline contains its callbacks, but has not run them."""
    if protocol in ITERATORS and text(field(n, 'name')) == 'iterator' and not arguments(n):
        n = unwrap(field(n, 'object'))
    elif protocol not in PIPELINES:
        return
    stages = []
    for _ in range(16):
        if not n or n.type != 'method_invocation':
            return
        if jdk_source(scope, n):
            method = text(field(n, 'name'))
            if method in ('generate', 'iterate'):
                args = arguments(n)
                for argument in reversed(args[1:] if method == 'iterate' else args):
                    callback = unwrap(argument)
                    if callback in scope.closures:
                        stages.append((site(scope, callback), scope.closures[callback]))
            if stages:
                return Product(protocol, stages[0][1], stages=tuple(reversed(stages)))
            return
        args = arguments(n)
        if text(field(n, 'name')) not in ('filter', 'peek', 'map', 'mapToInt', 'mapToDouble', 'mapToLong',
                                          'mapToObj', 'flatMap') or len(args) != 1:
            return
        callback = unwrap(args[0])
        if callback not in scope.closures:
            return
        stages.append((site(scope, callback), scope.closures[callback]))
        n = unwrap(field(n, 'object'))


def local_class(scope, typ):
    if not typ or typ.type not in ('type_identifier', 'scoped_type_identifier', 'generic_type'):
        return
    lexical = scope.uses.java_scope
    name = lexical.declared_type(typ)
    # java.lang.Iterable and java.util.Iterator contribute no inherited
    # type names that could hide the enclosing class's iterator type.
    if not name:
        raw = text(typ.named_children[0] if typ.type == 'generic_type' else typ)
        if '.' in raw or raw in lexical.type_parameters or scope.lookup(raw, typ):
            return
        for frame in lexical.frames:
            if field(frame.node, 'superclass') or not interfaces(
                    frame.node, scope.uses.imports, lexical.type_parameters) <= ITERATORS | {ITERABLE}:
                return
            name = lexical.known(frame.key+'.'+raw)
            if name:
                break
    if name:
        return class_roles(lexical, name)


def class_roles(lexical, name):
    if name and lexical.known(name):
        _, _, _, body, imports = lexical.index.types[name][0]
        if body:
            return body, interfaces(body.parent, imports, lexical.index.hidden.get(name, set()))


def concrete_protocol(scope, typ):
    declaration = local_class(scope, typ)
    if declaration:
        roles = declaration[1] & (ITERATORS | {ITERABLE})
        if len(roles) == 1:
            return next(iter(roles))


def implicit_initialization(body):
    if field(body.parent, 'superclass'):
        return True
    for member in body.named_children:
        if member.type == 'block':
            return True
        if member.type != 'field_declaration' or 'static' in modifiers(member):
            continue
        for decl in member.children_by_field_name('declarator'):
            value = field(decl, 'value')
            if value and not value.type.endswith('_literal') and value.type not in ('true', 'false'):
                return True
    return False


def dispatch(g, at, owner, target, reason):
    # The implicit operation has a real source range. Its implementation
    # remains a candidate, even if a single declaration is visible.
    g.problem({**at, 'from': owner}, reason, 'dynamic-dispatch')
    g.depend(owner, target)
    emit(g, at, owner, 'invoke', dict(symbol=target, declared=True))


def matches_arity(fn, n):
    params = field(fn, 'parameters')
    return params and not first(params, 'spread_parameter') and len(arguments(n)) == sum(
        'comment' not in p.type for p in params.named_children)


class Iteration:
    def __init__(self, functions):
        self.functions = functions
        self.members = {fn: target for target, (fn, _, _) in functions.items()}
        self.returns = defaultdict(list)
        self.uses = []
        self.products = {}
        self.calls = defaultdict(list)
        self.anonymous = {}

    def observe(self, scope, n):
        if n.type == 'object_creation_expression':
            self.construct(scope, n)
        if n.type == 'method_invocation':
            self.outer_collection(scope, n)
        if n.type == 'return_statement' and scope.fn.type == 'method_declaration' and not scope.fn.has_error:
            typ = field(scope.fn, 'type')
            if not typ or field(scope.fn, 'dimensions'):
                return
            name = java_name(typ, scope.uses.imports, scope.uses.hidden)
            if name not in ITERATORS | PIPELINES | {ITERABLE}:
                name = concrete_protocol(scope, typ)
                if name and any(c.type != 'null_literal' and 'comment' not in c.type for c in n.named_children):
                    scope.uses.g.problem({**site(scope, n), 'from': scope.caller},
                                         'Iterator consumption is deferred', 'unmodeled-boundary')
            if name in ITERATORS or name == ITERABLE or name in PIPELINES:
                self.returns[scope.caller].append((scope, n, name))
        elif n.type == 'enhanced_for_statement':
            self.uses.append((scope, n, None))

    def pending(self, scope, n, at, method):
        # Resolve only otherwise open receiver calls. An ordinary declared
        # method or an existing static edge must retain its own semantics.
        if method in ('iterator', 'hasNext', 'next') or method in TERMINALS:
            self.uses.append((scope, n, at))
            return True
        return False

    def outer_collection(self, scope, n):
        # A nested implementation can still access the surrounding class's
        # static fields. Exclude inherited names and anonymous captures.
        uses, obj = scope.uses, field(n, 'object')
        lexical = uses.java_scope
        if not obj or obj.type != 'identifier' or len(lexical.frames) < 2 or scope.lookup(text(obj), n):
            return
        inner, outer = lexical.frames[:2]
        name = text(obj)
        if name in lexical.members(inner) or field(inner.node, 'superclass'):
            return
        var = lexical.members(outer).get(name)
        if not var or 'static' not in modifiers(var.parent) or not lexical.known(outer.key):
            return
        if inner.node.type == 'object_creation_expression':
            creator = self.anonymous.get(inner.node)
            if not creator or creator.lookup(name, inner.node):
                return
            hidden = creator.uses.hidden
        else:
            hidden = lexical.index.hidden.get(inner.key, set())
        roles = interfaces(inner.node, uses.imports, hidden)
        if not roles or not roles <= ITERATORS | {ITERABLE}:
            return
        binding = uses.binding(outer.key + '.' + name)
        shape = binding and binding['static'] and uses.shapes.get(binding['target'])
        method = text(field(n, 'name'))
        if shape and (effect := collection_effect(shape[0], method, n)):
            declaration = uses.g.ids[binding['target']]
            if any(declaration[k] != v for k, v in site(scope, var).items()):
                return
            ref = Origin(dict(symbol=binding['target'], declared=True), shape)
            uses.send(n, ref, effect, method, False)

    def returned(self, scope, stmt, at, flow):
        # The return keyword does not identify the call that produced an
        # iterator. Preserve the exact expression, also through a local.
        items = [c for c in stmt.named_children if 'comment' not in c.type]
        if len(items) == 1:
            expr = unaliased(scope, items[0])
            if expr and expr.type == 'method_invocation':
                at = site(scope, expr)
            flow.send(at, 'result', flow.value(items[0]))

    def linked(self, scope, n):
        if not n or n.type != 'method_invocation':
            return
        obj = field(n, 'object')
        if obj and obj.type not in ('identifier', 'field_access'):
            return
        at = site(scope, n)
        matches = self.calls.get((scope.caller, at['line'], at['column'], at['end']), ())
        # Chained calls can overlap in every serialized source coordinate.
        if len(matches) == 1 and scope.uses.g.ids[matches[0]]['name'] == text(field(n, 'name')):
            return matches[0]

    def member(self, body, method):
        candidates = [m for m in body.named_children if m.type == 'method_declaration' and
                      not m.has_error and text(field(m, 'name')) == method and 'static' not in modifiers(m) and
                      not any('comment' not in p.type for p in field(m, 'parameters').named_children)]
        if len(candidates) == 1:
            return self.members.get(candidates[0])

    def allocation(self, scope, n):
        if n.type != 'object_creation_expression':
            return
        body = first(n, 'class_body')
        if body:
            typ = field(n, 'type')
            if not typ or scope.lookup(text(typ).partition('<')[0].partition('.')[0], n):
                return
            roles = interfaces(n, scope.uses.imports, scope.uses.hidden)
        else:
            declaration = local_class(scope, field(n, 'type'))
            if not declaration:
                return
            body, roles = declaration
        if roles & (ITERATORS | {ITERABLE}):
            return body, roles

    def construct(self, scope, n):
        # Allocation runs a constructor even if the value is never returned
        # or advanced. Keep its site distinct from a chained method call.
        anonymous = first(n, 'class_body')
        if anonymous:
            self.anonymous[n] = scope
        declaration = self.allocation(scope, n)
        if not declaration:
            return
        body, _ = declaration
        # Field initializers and superclass code are outside a constructor's
        # own body. They can run even for an anonymous object discarded here.
        if implicit_initialization(body):
            scope.uses.g.problem({**site(scope, field(n, 'arguments') or n), 'from': scope.caller},
                                 'Iterator initialization may execute additional code', 'unmodeled-boundary')
        if anonymous:
            self.initializers(scope, body)
            return
        constructors = [m for m in body.named_children if m.type == 'constructor_declaration']
        at = site(scope, field(n, 'type'))
        if len(constructors) == 1 and constructors[0] in self.members and matches_arity(constructors[0], n):
            dispatch(scope.uses.g, at, scope.caller, self.members[constructors[0]], 'Declared iterator constructor')
        elif constructors:
            scope.uses.g.problem({**at, 'from': scope.caller},
                                 'Unknown iterator constructor', 'dynamic-dispatch')

    def product(self, scope, n, protocol):
        declaration = self.allocation(scope, n)
        if not declaration:
            return
        body, roles = declaration
        if protocol == ITERABLE and ITERABLE in roles:
            step, probe = self.member(body, 'iterator'), None
        elif protocol in ITERATORS and roles & ITERATORS:
            step, probe = self.member(body, 'next'), self.member(body, 'hasNext')
        else:
            return
        if step:
            return Product(protocol, step, probe)

    def initializers(self, scope, body):
        # Anonymous initializer blocks run when construction takes place.
        # Their methods, nested classes and lambdas have separate lifetimes.
        uses = scope.uses
        hidden = {text(field(v, 'name')) for decl in body.named_children if decl.type == 'field_declaration'
                  for v in decl.children_by_field_name('declarator')}
        hidden.update(text(field(c, 'name')) for c in body.named_children if field(c, 'name'))
        for block in body.named_children:
            if block.type != 'block' and not (block.type == 'field_declaration' and 'static' not in modifiers(block)):
                continue
            stack = [block]
            while stack:
                n = stack.pop()
                if n.type in ('lambda_expression', 'class_body', 'class_declaration', 'method_declaration'):
                    continue
                stack.extend(reversed(n.named_children))
                if n.type == 'variable_declarator':
                    hidden.add(text(field(n, 'name')))
                if n.type != 'method_invocation':
                    continue
                obj, method = field(n, 'object'), text(field(n, 'name'))
                name = (text(obj) + '.' if obj else '') + method
                if name.partition('.')[0] in hidden:
                    continue
                ref = uses.operand(obj)
                if ref and (effect := collection_effect(ref.category, method, n)):
                    uses.send(n, ref, effect, method, False)
                    continue
                if obj and uses.bound_root(obj, n):
                    continue
                declared = uses.binding(name)
                if not declared or not declared['static'] or declared['target'] not in self.functions:
                    continue
                if matches_arity(self.functions[declared['target']][0], n):
                    dispatch(uses.g, site(scope, n), scope.caller, declared['target'], 'Java instance initializer')

    def register(self, scope, n, product):
        # Only the operation attached to this returned allocation is
        # resumable. next() and iterator() remain ordinary methods.
        g, owner, at = scope.uses.g, scope.caller, site(scope, n)
        label = owner.partition('#')[2] + '.<iteration>'
        body = g.symbol(at, label, 'function', False, node=n)
        if not body:
            return
        emit(g, at, owner, 'store', dict(symbol=body, declared=True), to=owner, channel='iterator', key='sync')
        g.depend(owner, body)
        if product.stages:
            for step, callback in product.stages:
                dispatch(g, step, body, callback, 'Stream evaluation may execute this callback')
        else:
            dispatch(g, at, body, product.step, 'Iteration may invoke ' + g.ids[product.step]['name'])
        self.products[owner] = product

    def produce(self, g):
        forwarded = defaultdict(list)
        for owner, rows in self.returns.items():
            if len(rows) != 1:
                continue
            scope, stmt, kind = rows[0]
            exprs = [n for n in stmt.named_children if 'comment' not in n.type]
            if len(exprs) != 1 or not (n := unaliased(scope, exprs[0])):
                continue
            product = self.product(scope, n, kind) or pipeline(scope, n, kind)
            if product:
                self.register(scope, n, product)
            elif target := self.linked(scope, n):
                forwarded[target].append((owner, kind, None))
            elif kind in ITERATORS and n.type == 'method_invocation' and text(field(n, 'name')) == 'iterator' and not arguments(n):
                obj = unaliased(scope, field(n, 'object'))
                if target := self.linked(scope, obj):
                    forwarded[target].append((owner, kind, site(scope, obj)))
        # The regular value transfer already describes the result edge.
        # Retain the corresponding member only through unique returns.
        pending = list(self.products)
        for target in pending:
            for owner, protocol, conversion in forwarded.get(target, ()):
                product = self.products[target]
                if owner in self.products:
                    continue
                if conversion:
                    if product.protocol not in PIPELINES:
                        continue
                    # Stream.iterator() returns a lazy cursor. Constructing
                    # one does not execute the stream's mapping functions.
                    emit(g, conversion, owner, 'result', dict(result=target))
                    product = product._replace(protocol=protocol)
                if product.protocol == protocol:
                    self.products[owner] = product
                    pending.append(owner)

    def source(self, scope, n):
        n = unaliased(scope, n)
        target = self.linked(scope, n)
        if target in self.products:
            return target, site(scope, n), self.products[target]
        if n and n.type == 'method_invocation' and text(field(n, 'name')) == 'iterator' and not arguments(n):
            obj = field(n, 'object')
            source = unaliased(scope, obj)
            target = self.linked(scope, source)
            iterable = self.products.get(target)
            if iterable and iterable.protocol == ITERABLE and iterable.step in self.products:
                return iterable.step, None, self.products[iterable.step]
            if iterable and iterable.protocol in PIPELINES:
                return target, site(scope, source), iterable._replace(protocol='java.util.Iterator')
            if obj and not target:
                step = self.loop_method(scope, obj)
                if step in self.products and self.products[step].protocol in ITERATORS:
                    return step, None, self.products[step]
        return None, None, None

    def array(self, scope, source):
        # The array form of enhanced for performs indexing, with no iterator.
        ref = scope.uses.operand(source)
        if ref and ref.category == 'array':
            return True
        value = unaliased(scope, source)
        if not value:
            return False
        if value.type in ('array_creation_expression', 'array_initializer'):
            return True
        if value.type == 'cast_expression':
            return bool(first(value, 'array_type'))
        target = self.linked(scope, value)
        if target in self.functions:
            fn = self.functions[target][0]
            return bool(first(fn, 'array_type', 'dimensions'))
        return False

    def loop_method(self, scope, source):
        value = unaliased(scope, source)
        if value and value.type == 'object_creation_expression':
            product = self.product(scope, value, ITERABLE)
            return product and product.step
        source = unwrap(source)
        if not source or source.type == 'identifier' and (scope.changed is None or text(source) in scope.changed):
            return
        lexical = scope.uses.java_scope
        owner = lexical.receiver(source)
        if not owner and source.type == 'identifier' and lexical.frames and not scope.lookup(text(source), source):
            frame = lexical.frames[0]
            var = lexical.members(frame).get(text(source))
            if var and {'static', 'final'} <= modifiers(var.parent) and lexical.known(frame.key):
                owner = lexical.declared_type(field(var.parent, 'type'), frame.key)
        declaration = class_roles(lexical, owner)
        if declaration and ITERABLE in declaration[1]:
            return self.member(declaration[0], 'iterator')

    def consume(self, scope, n):
        loop = n.type == 'enhanced_for_statement'
        method = None if loop else text(field(n, 'name'))
        if not loop and len(arguments(n)) not in TERMINALS.get(method, (0,)):
            return
        source = field(n, 'value' if loop else 'object')
        if not source or loop and (not field(n, 'type') or not field(n, 'name')):
            return
        target, origin, product = self.source(scope, source)
        if not target and not loop:
            return
        g = scope.uses.g

        def resume(producer, creator):
            extra = dict(producerSite=creator) if creator else {}
            if loop:
                at = site(scope, n if creator else field(n, 'type'))
            else:
                # Chained methods may share a starting column, end line
                # and caller. Anchor each protocol use at its own suffix.
                at = g.loc(scope.uses.file, field(n, 'name').start_byte, n.end_byte)
                g.problem({**at, 'from': scope.caller}, 'Runtime method receiver ' + method, 'dynamic-dispatch')
            emit(g, at, scope.caller, 'invoke', dict(result=producer), channel='iterator',
                 key='sync', expression=text(n)[:360], **extra)
            return True

        if loop:
            if not target:
                if self.array(scope, source):
                    return True
                step = self.loop_method(scope, source)
                if not step:
                    return
                dispatch(g, site(scope, n), scope.caller, step, 'Implicit iterator acquisition')
            elif product.protocol == ITERABLE:
                resume(target, origin)
                step = product.step
            else:
                return
            target, origin, product = step, None, self.products.get(step)
            if not product or product.protocol not in ITERATORS:
                return
        elif product.protocol == ITERABLE:
            if method == 'iterator':
                return resume(target, origin)
            return
        if product.protocol in ITERATORS:
            if (loop or method == 'hasNext') and product.probe:
                dispatch(g, site(scope, field(n, 'name')), scope.caller, product.probe, 'Iterator availability check')
                if not loop:
                    return True
            elif loop and not product.stages:
                g.problem({**site(scope, field(n, 'name')), 'from': scope.caller},
                          'Unknown iterator availability check', 'unmodeled-boundary')
            if loop or method == 'next' or method == 'hasNext' and product.stages:
                return resume(target, origin)
        elif product.protocol in PIPELINES and method in TERMINALS:
            return resume(target, origin)

    def seal(self, g):
        if self.returns or self.uses:
            for c in g.data['calls']:
                self.calls[c['from'], c['line'], c['column'], c['end']].append(c['to'])
            self.produce(g)
        for scope, n, pending in self.uses:
            if (self.products or not pending) and self.consume(scope, n):
                continue
            if pending:
                g.problem(pending, 'Runtime method receiver ' + text(field(n, 'name')), 'dynamic-dispatch')
            else:
                # Missing cursor evidence is a gap, even without an explicit
                # call expression. Never silently certify a loop as pure.
                g.problem({**site(scope, field(n, 'name') or n), 'from': scope.caller},
                          'Enhanced for may invoke an unknown iterator', 'unmodeled-boundary')
