"""Trace a standard Go stream consumer back to a concrete local Read method.

Follow only lexical definitions, explicit result positions and bound calls.
Wrapping, returning or storing a reader is never evidence of consumption.
"""
from collections import defaultdict
from typing import NamedTuple

from graph import cst_fingerprint
from package_flow import unwrap
from package_go import arguments, builtin
from package_go_branches import site
from package_go_channels import candidates
from package_go_delivery import action_range, statements
from package_go_generics import actuals
from package_go_literals import literal
from package_paths import go_call
from package_types import type_parameters
from syntax import field, first, text, walk


DRAINS = {'io.ReadAll': 1, 'io/ioutil.ReadAll': 1, 'io.ReadFull': 2, 'io.ReadAtLeast': 3}
INTERFACES = {'io.Reader', 'io.ReadCloser'}
ADAPTERS = INTERFACES | {'io.NopCloser', 'io/ioutil.NopCloser'}
ASSIGN = {'assignment_statement', 'short_var_declaration', 'var_spec'}
EMPTY = frozenset()


def parts(node):
    """Expand grouped names without shifting unnamed or multi-value positions."""
    if not node:
        return []
    if node.type != 'parameter_list':
        return [('', node)]
    slots = []
    for p in statements(node):
        if p.type != 'parameter_declaration':
            return []
        names = list(map(text, p.children_by_field_name('name'))) or ['']
        slots.extend((name, field(p, 'type')) for name in names)
    return slots


def api(scope, call):
    uses = scope.uses
    callee = field(call, 'function')
    if callee.type == 'selector_expression':
        obj = field(callee, 'operand')
        if obj.type == 'identifier':
            return go_call(uses, call, obj, text(field(callee, 'field')))
    elif callee.type == 'identifier':
        name = text(callee)
        row = uses.local(name, call)
        if not row:
            return go_call(uses, call, None, name)
        # A local alias must be stable in this function. An assignment to a
        # namesake in a different function does not patch this binding.
        if row.block.start_byte < scope.body.start_byte or scope.changed is None or name in scope.changed:
            return
        shape = row.shape or {}
        chain = shape.get('chain', ())
        if shape.get('module') and len(chain) == 1 and set(chain[0]) == {'name'}:
            return shape['module'] + '.' + chain[0]['name']


def positive(n):
    n = unwrap(n)
    size = literal(n.type, text(n)) if n else None
    return size if type(size) is int and 0 < size < 2**31 else 0


def buffer_size(uses, n):
    # ReadFull can skip Read on an empty buffer. ReadAtLeast also returns
    # immediately if the requested minimum exceeds the length.
    n = unwrap(n)
    if n and n.type == 'composite_literal':
        typ = field(n, 'type')
        values = statements(field(n, 'body'))
        size = len(values) if all(v.type == 'literal_element' for v in values) else 0
    elif n and n.type == 'call_expression' and text(field(n, 'function')) == 'make' and builtin(uses, 'make', n):
        args = arguments(n)
        if len(args) != 2:
            return 0
        typ, size = args[0], positive(args[1])
    else:
        return 0
    if typ.type == 'slice_type':
        element = text(field(typ, 'element'))
        if element in ('byte', 'uint8') and builtin(uses, element, n):
            return size
    return 0


def read_method(scope):
    """Require the exact Go method set entry Read([]byte) (int, error)."""
    uses, fn = scope.uses, scope.fn
    if fn.type != 'method_declaration' or text(field(fn, 'name')) != 'Read' or not uses.owner:
        return
    spec = uses.go.specs.get(uses.owner)
    methods = uses.go.methods[uses.owner]['Read']
    if not spec or spec[0].type != 'type_spec' or type_parameters(spec[0]) or type_parameters(fn) or \
            len(methods) != 1 or methods[0].target != uses.caller:
        return
    args, result = parts(field(fn, 'parameters')), parts(field(fn, 'result'))
    if len(args) != 1 or args[0][1].type != 'slice_type' or [text(t) for _, t in result] != ['int', 'error']:
        return
    element = text(field(args[0][1], 'element'))
    if element not in ('byte', 'uint8') or not all(builtin(uses, name, fn) for name in (element, 'int', 'error')):
        return
    receiver = parts(field(fn, 'receiver'))
    if len(receiver) == 1 and receiver[0][1].type in ('pointer_type', 'type_identifier'):
        return uses.owner, receiver[0][1].type == 'pointer_type'


class Frame(NamedTuple):
    scope: object
    caller: object = None
    args: tuple = ()
    values: dict | None = None
    # The keys refer to this function's formals. Values are unmodified
    # scalar argument positions in the function containing the consumer.
    origins: dict | None = None
    required: frozenset = EMPTY


class Limit(Exception):
    pass


class Locals:
    def __init__(self, scope):
        self.params = parts(field(scope.fn, 'parameters'))
        self.result = parts(field(scope.fn, 'result'))
        self.returns, self.definitions = [], {}
        self.opaque = False
        self.unsafe = set()
        for n in scope.nodes():
            if n.type == 'return_statement':
                self.returns.append(n)
            elif n.type == 'goto_statement':
                self.opaque = True
            elif n.type == 'func_literal':
                # A closure may rewrite a captured interface after creation.
                for item in walk(n):
                    if item.type in ('assignment_statement', 'range_clause', 'receive_statement'):
                        self.unsafe.update(text(unwrap(v)) for v in statements(field(item, 'left')))
                    elif item.type == 'unary_expression' and text(field(item, 'operator')) == '&':
                        self.unsafe.add(text(unwrap(field(item, 'operand'))))
            elif n.type == 'unary_expression' and text(field(n, 'operator')) == '&':
                self.unsafe.add(text(unwrap(field(n, 'operand'))))
            elif n.type in ASSIGN or n.type == 'if_statement':
                # Scope.lookup stores offsets at the end of each binding or
                # at the conditional join. Never confuse an else-if sharing
                # the same end offset with its outer conditional.
                end = n.end_byte
                self.definitions[end] = None if end in self.definitions else n
                if n.type != 'assignment_statement':
                    continue
                # Scope.replace tracks identifier LHSs. A parenthesized LHS
                # may also rebind the slot without creating a new lookup row.
                self.unsafe.update(text(unwrap(v)) for v in statements(field(n, 'left'))
                                   if v.type == 'parenthesized_expression')
                parent = n.parent
                while parent and parent != scope.body:
                    if parent.type in ('for_statement', 'select_statement', 'expression_switch_statement',
                                       'type_switch_statement'):
                        self.unsafe.update(text(unwrap(v)) for v in statements(field(n, 'left')))
                        break
                    parent = parent.parent
            elif n.type in ('range_clause', 'receive_statement'):
                self.unsafe.update(text(unwrap(v)) for v in statements(field(n, 'left')))


class Readers:
    def __init__(self, g, branches, methods):
        self.g, self.branches, self.methods = g, branches, methods
        self.locals, self.guards, self.actuals = {}, defaultdict(list), defaultdict(list)
        for guard in g.data.get('guards', ()):
            self.guards[guard['from']].append(guard)
        for row in g.data.get('actuals', ()):
            self.actuals[site(row), row['to']].append(row)

    def info(self, frame):
        name = frame.scope.caller
        if name not in self.locals:
            self.locals[name] = Locals(frame.scope)
        return self.locals[name]

    def conditions(self, scope, n):
        uses = scope.uses
        if not (guards := self.guards.get(uses.caller)):
            return
        loc = self.g.loc(uses.file, n.start_byte)
        point = loc['line'], loc['column']
        for guard in guards:
            if (guard['line'], guard['column']) <= point < (guard['end'], guard['endColumn']):
                yield guard

    def context(self, scope, n):
        # The consumption site itself may imply a parameter value even when
        # the query starts at a public function with no incoming arguments.
        known = {}
        for guard in self.conditions(scope, n):
            index = guard['index']
            if not isinstance(index, int):
                continue
            kind = self.branches.params[scope.caller][index][1]
            if guard['when']:
                value = guard['literal']
            elif kind.base == 'bool':
                value = kind.digest(guard['literal'] != kind.digest(True))
            else:
                continue
            if index in known and known[index] != value:
                return
            known[index] = value
        origins = {i: i for i, p in enumerate(self.branches.params.get(scope.caller, ())) if p and i not in known}
        return Frame(scope, values=known, origins=origins)

    def admits(self, frame, n):
        return not frame.values or all(guard['index'] not in frame.values or
            (frame.values[guard['index']] == guard['literal']) == guard['when']
            for guard in self.conditions(frame.scope, n))

    def constrain(self, frame, index, digest, when):
        if index not in frame.origins:
            return frame
        kind = self.branches.params[frame.scope.caller][index][1]
        # A boolean can be tested against either spelling of its value.
        if kind.base == 'bool' and digest == kind.digest(False):
            digest, when = kind.digest(True), not when
        test = (frame.origins[index], digest, when)
        return frame._replace(required=frame.required | {test})

    def guarded(self, frame, n):
        for guard in self.conditions(frame.scope, n):
            frame = self.constrain(frame, guard['index'], guard['literal'], guard['when'])
        return frame

    def unknown(self):
        # An unidentified reader could be another source of an already seen
        # method. Keep the observed targets but do not condition them.
        self.exhaustive = False
        return EMPTY

    def leaf(self, frame, methods):
        if not methods:
            return self.unknown()
        return frozenset((target, frame.required) for target in methods)

    def narrow(self, paths, declared):
        if declared is None:
            return paths
        matching = frozenset(path for path in paths if path[0] in declared)
        if matching != paths:
            self.unknown()
        return matching

    def declared(self, uses, typ, address=False):
        """None denotes an interface. Only a concrete method can seed a hint."""
        imports, hidden = uses.imports, uses.hidden
        for _ in range(12):
            if not typ:
                break
            if typ.type == 'pointer_type' and not address:
                address = True
                typ = typ.named_children[-1]
            if typ.type == 'qualified_type' and not address:
                pkg = text(field(typ, 'package'))
                if pkg not in hidden and imports.get(pkg) == 'io' and 'io.' + text(field(typ, 'name')) in INTERFACES:
                    return None
            name = text(typ)
            if typ.type != 'type_identifier' or name in hidden or name in imports or '.' in imports:
                break
            key = (*uses.package, name)
            if key in self.methods:
                method, pointer = self.methods[key]
                if address or not pointer:
                    return frozenset({method})
                break
            spec = uses.go.specs.get(key)
            if not spec or spec[0].type != 'type_alias' or type_parameters(spec[0]):
                break
            typ, imports, hidden = field(spec[0], 'type'), spec[1], ()
        return EMPTY

    def take(self, depth):
        self.budget -= 1
        if depth > 24 or self.budget < 0:
            raise Limit

    def position(self, frame, values, index, size, depth, interface=False):
        if len(values) == size:
            value = unwrap(values[index])
            if interface and value and value.type == 'nil' and builtin(frame.scope.uses, 'nil', value):
                return EMPTY  # A nil interface cannot supply a method.
            return self.source(frame, values[index], depth+1)
        if len(values) == 1 and size > 1:
            return self.source(frame, values[0], depth+1, index, size)
        return self.unknown()

    def local(self, frame, name, n, depth):
        self.take(depth)
        scope = frame.scope
        uses = scope.uses
        info = self.info(frame)
        if info.opaque or name in info.unsafe:
            return self.unknown()
        row = scope.lookup(name, n)
        if not row or row.block.start_byte < scope.body.start_byte:
            return self.unknown()
        if row.offset == 0:
            if row is scope.instance and uses.owner:
                receiver = parts(field(uses.fn, 'receiver'))
                return self.leaf(frame, self.declared(uses, receiver[0][1]))
            for i, (param, typ) in enumerate(info.params):
                if name != param:
                    continue
                declared = self.declared(uses, typ)
                if declared is not None:
                    return self.leaf(frame, declared)
                if frame.caller and i < len(frame.args):
                    caller = frame.caller._replace(required=frame.required)
                    return self.source(caller, frame.args[i], depth+1)
            return self.unknown()
        node = info.definitions.get(row.offset)
        if not node:
            return self.unknown()
        if node.type == 'if_statement':
            return self.join(frame, node, row, name, depth)
        if node.type == 'var_spec':
            keys = node.children_by_field_name('name')
            values = field(node, 'value')
        else:
            keys = statements(field(node, 'left'))
            values = field(node, 'right')
        for i, key in enumerate(keys):
            if text(unwrap(key)) == name:
                dest = self.declared(uses, field(node, 'type')) if field(node, 'type') else None
                if not values:
                    return EMPTY if dest is None else self.leaf(frame, dest)
                result = self.position(frame, statements(values), i, len(keys), depth, dest is None)
                return self.narrow(result, dest)
        return self.unknown()

    def join(self, frame, node, row, name, depth):
        # Each arm gets its own lookup at the closing brace. A shadow created
        # there must not replace the binding visible after the conditional.
        if field(node, 'initializer'):
            return self.unknown()
        result = EMPTY
        for part in ('consequence', 'alternative'):
            arm = field(node, part)
            if not arm:
                condition = self.branches.condition(frame.scope.uses, field(node, 'condition'))
                if condition and frame.values and (value := frame.values.get(condition[0])) and \
                        (value == condition[1]) == condition[2]:
                    continue
                previous = self.constrain(frame, condition[0], condition[1], not condition[2]) if condition else frame
                result |= self.local(previous, name, node, depth+1)
                continue
            if arm.type != 'block':
                self.unknown()
                continue
            if not self.admits(frame, arm):
                continue
            body = statements(first(arm, 'statement_list'))
            if body and body[-1].type == 'return_statement':
                continue
            end = arm.children[-1]
            bound = frame.scope.lookup(name, end)
            if bound and (bound.declaration or bound.block) == (row.declaration or row.block):
                result |= self.local(self.guarded(frame, arm), name, end, depth+1)
            else:
                self.unknown()
        return result

    def addressed(self, frame, name, n):
        # &value implements a pointer-receiver method only when value itself
        # has the concrete, non-pointer type. &interface never qualifies.
        scope, info = frame.scope, self.info(frame)
        row = scope.lookup(name, n)
        if not row or row.block.start_byte < scope.body.start_byte:
            return EMPTY
        if not row.offset:
            for param, typ in info.params:
                if name == param:
                    return self.declared(scope.uses, typ, True) or EMPTY
            return EMPTY
        node = info.definitions.get(row.offset)
        if not node:
            return EMPTY
        if node.type == 'var_spec':
            if typ := field(node, 'type'):
                return self.declared(scope.uses, typ, True) or EMPTY
            value = unwrap(field(node, 'value'))
        elif node.type == 'short_var_declaration':
            value = unwrap(field(node, 'right'))
        else:
            return EMPTY
        if value and value.type == 'composite_literal':
            return self.declared(scope.uses, field(value, 'type'), True) or EMPTY
        return EMPTY

    def returned(self, frame, n, args, index, size, depth):
        target = self.branches.calls.get(n)
        scope = self.branches.scopes.get(target)
        if not scope or n.parent.type in ('defer_statement', 'go_statement'):
            return self.unknown()
        # Preserve the caller and the result index, including a direct
        # return of a multi-result call and a named bare return.
        at = self.g.loc(frame.scope.uses.file, n.start_byte, n.end_byte)
        key = frame.scope.caller, at['line'], at['column'], at['end']
        values, origins = {}, {}
        for row in self.actuals.get((key, target), ()):
            value = row.get('literal') or (frame.values or {}).get(row.get('sourceIndex'))
            if value:
                values[row['index']] = value
            elif row.get('sourceIndex') in frame.origins:
                origins[row['index']] = frame.origins[row['sourceIndex']]
        inner = Frame(scope, frame, tuple(args), values, origins, frame.required)
        info = self.info(inner)
        if len(info.result) != size or len(info.params) != len(args) or info.opaque:
            return self.unknown()
        name, typ = info.result[index]
        dest = self.declared(scope.uses, typ)
        if dest == EMPTY:
            return self.unknown()
        result = EMPTY
        for stmt in info.returns:
            if not self.admits(inner, stmt):
                continue
            current = self.guarded(inner, stmt)
            expressions = statements(first(stmt, 'expression_list'))
            if expressions:
                found = self.position(current, expressions, index, size, depth, dest is None)
            elif name and name != '_':
                found = self.local(current, name, stmt, depth+1)
            else:
                self.unknown()
                continue
            result |= self.narrow(found, dest)
        if result:
            self.dependencies.add(target)
        return result

    def source(self, frame, n, depth=0, index=0, size=1):
        self.take(depth)
        uses = frame.scope.uses
        n = unwrap(n)
        if not n or self.info(frame).opaque:
            return self.unknown()
        if n.type in ('call_expression', 'type_conversion_expression'):
            args = actuals(n)
            if size == 1 and n.type == 'call_expression':
                callee = field(n, 'function')
                name = api(frame.scope, n)
                if len(args) == 1 and name in ADAPTERS or len(args) == 2 and \
                        (name == 'io.TeeReader' or name == 'io.LimitReader' and positive(args[1])):
                    return self.source(frame, args[0], depth+1)
                if len(args) == 1 and text(callee) == 'new' and builtin(uses, 'new', n):
                    return self.leaf(frame, self.declared(uses, args[0], True))
            return self.returned(frame, n, args, index, size, depth)
        if size != 1:
            return self.unknown()
        if n.type == 'identifier':
            return self.local(frame, text(n), n, depth+1)
        address = n.type == 'unary_expression' and text(field(n, 'operator')) == '&'
        if address:
            n = unwrap(field(n, 'operand'))
            if n and n.type == 'identifier':
                return self.leaf(frame, self.addressed(frame, text(n), n))
        if n and n.type == 'selector_expression' and uses.receiver(field(n, 'operand')) == 'direct':
            spec = uses.go.specs.get(uses.owner)
            field_info = uses.go.resolve(uses.owner, text(field(n, 'field')))
            if spec and not type_parameters(spec[0]) and field_info and not field_info.promoted and \
                    field_info.nested in self.methods and not (field_info.pointer and address):
                target, pointer = self.methods[field_info.nested]
                if address or field_info.pointer or not pointer:
                    return self.leaf(frame, (target,))
        if n and n.type == 'composite_literal':
            typ = field(n, 'type')
            if not uses.local(text(typ), typ):
                return self.leaf(frame, self.declared(uses, typ, address))
        return self.unknown()

    def observe(self, scope, n, api_name):
        args = arguments(n)
        if len(args) != DRAINS[api_name] or n.parent.type in ('defer_statement', 'go_statement'):
            return
        if len(args) > 1:
            minimum = positive(args[2]) if len(args) == 3 else 1
            if not minimum or minimum > buffer_size(scope.uses, args[1]):
                return
        self.budget, self.dependencies, self.exhaustive = 256, set(), True
        context = self.context(scope, n)
        if not context:
            return
        try:
            paths = self.source(context, args[0])
        except Limit:
            return
        # Alternative sources are a disjunction. Only requirements common
        # to every path to the same method can restrict that candidate.
        common = {}
        for target, required in paths:
            common[target] = common.get(target, required) & required
        methods = set(common)
        if not methods or len(methods) > 16:
            return
        for dependency in self.dependencies | methods:
            self.g.depend(scope.caller, dependency)
        # Keep the original external boundary. A callback candidate does
        # not establish a completed read or model the entire external API.
        at = self.g.loc(scope.uses.file, n.start_byte, n.end_byte)
        proof = dict(candidates=candidates(self.g, sorted(methods)))
        self.g.problem({**at, 'from': scope.caller, 'expressionHash': cst_fingerprint(n), 'proof': proof},
                       api_name + ' may invoke a local Read implementation', 'dynamic-dispatch')
        if self.exhaustive and all(len(tests) <= 16 for tests in common.values()):
            span = action_range(scope.uses, [n])
            for target, tests in sorted(common.items()):
                for index, digest, when in sorted(tests):
                    self.g.data.setdefault('guards', []).append({**span, 'from': scope.caller,
                        'target': target, 'index': index, 'literal': digest, 'when': when})


def reader_consumers(g, branches):
    methods = {}
    for scope in branches.scopes.values():
        if method := read_method(scope):
            key, pointer = method
            methods[key] = scope.caller, pointer
    if not methods:
        return
    readers = Readers(g, branches, methods)
    for scope in branches.scopes.values():
        for n in scope.nodes():
            if n.type == 'call_expression' and (name := api(scope, n)) in DRAINS:
                readers.observe(scope, n, name)
