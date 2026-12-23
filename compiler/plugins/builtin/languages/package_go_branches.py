"""Go branch conditions and argument provenance over already bound call sites."""
from collections import defaultdict
from hashlib import sha256
from posixpath import dirname
from typing import NamedTuple

from package_flow import unwrap
from package_go_control import action_range, applicable, nil_value, statements
from package_go_delivery import selected
from package_go_generics import actuals, formals, local_type, receiver_slots
from package_go_literals import ALIASES, INTEGERS, Constants, Scalar, literal, scalar
from syntax import field, first, text, walk


PREDECLARED = frozenset((*INTEGERS, *ALIASES, 'string', 'bool', 'float32', 'float64',
                         'complex64', 'complex128', 'any', 'error'))


class Parameter(NamedTuple):
    index: int
    kind: Scalar


class Payload(NamedTuple):
    sources: dict
    proven: frozenset = frozenset()
    nils: frozenset = frozenset()


def site(row):
    return row['from'], row['line'], row['column'], row['end']


def active(uses, name, index, node):
    row = uses.local(name, node)
    return row and row.offset == 0 and row.block == field(uses.fn, 'body') and \
        row.value == dict(owner=uses.caller, index=index, stable=True)


def guard(uses, parts, index, digest, when):
    return {**action_range(uses, parts), 'from': uses.caller, 'index': index, 'literal': digest, 'when': when}


def known_argument(uses, name, imports):
    """Require a unique local or predeclared type, including alias chains."""
    seen = set()
    while name not in seen and len(seen) < 16:
        if name in imports or '.' in imports or uses.binding(name):
            return False
        seen.add(name)
        key = (*uses.package, name)
        if key not in uses.go.specs:
            return name in PREDECLARED
        spec = uses.go.specs[key]
        if not spec or spec[0].has_error or formals(spec[0]) != ():
            return False
        decl, imports = spec
        typ = field(decl, 'type')
        if typ.type != 'type_identifier':
            return typ.type == 'struct_type'
        name = text(typ)
    return False


class Branches:
    def __init__(self):
        self.constants = Constants()
        self.scopes = {}
        self.calls = {}
        self.params = {}
        self.variadic = set()
        self.shadowed = defaultdict(set)
        self.reachable = set()
        self.channels = {}
        self.recorded = set()

    def channel(self, target, typ, imports, owner=None):
        if typ and typ.type == 'channel_type':
            self.channels[target] = field(typ, 'value'), imports, owner

    def message_spec(self, uses, n, element, imports, slots):
        # Match the message type before reading its selector. A payload may
        # use receiver slots, but the selector itself must have a fixed type.
        declared, source = local_type(element), local_type(field(n, 'type'))
        if not declared or not source or declared[0] != source[0] or len(declared[1]) != len(source[1]):
            return
        name = source[0]
        if name in slots or name in imports or name in uses.imports or '.' in imports or '.' in uses.imports or \
                name in uses.hidden or uses.local(name, n) or uses.binding(name):
            return
        spec = uses.go.specs.get((*uses.package, name))
        if not spec or spec[0].has_error or field(spec[0], 'type').type != 'struct_type':
            return
        params = formals(spec[0])
        if params is None or len(params) != len(source[1]):
            return
        for formal, actual in zip(declared[1], source[1]):
            if uses.local(actual, n) or actual in self.shadowed[uses.caller]:
                return
            if formal in slots:
                if slots[formal] != actual:
                    return
                continue
            if formal != actual or formal in imports or actual in uses.imports or actual in uses.hidden:
                return
            if not known_argument(uses, actual, imports):
                return
        return spec, params

    def forwarded(self, at, symbol, node):
        """Accept only the parameter itself, or a direct field initializer
        with a matching channel element and a unique named scalar field.
        Separately identify nil fields of a keyed, by-value construction.
        """
        scope = self.scopes.get(at['from'])
        n = unwrap(node)
        if not scope or not n or symbol not in self.channels or dirname(symbol) != dirname(at['file']):
            return Payload({})
        uses = scope.uses
        element, imports, owner = self.channels[symbol]
        slots = receiver_slots(uses, owner)
        if slots is None:
            return Payload({})
        sources, proven = {}, set()

        def observe(name, value, kind):
            if not kind:
                return
            param = self.parameter(uses, value)
            if param and param.kind == kind:
                sources[name] = param
            elif not self.constants.source(uses, value, kind):
                return
            proven.add(name)

        if n.type != 'composite_literal':
            observe('', n, scalar(uses, element, imports, slots))
            return Payload(sources, frozenset(proven))
        result = self.message_spec(uses, n, element, imports, slots)
        if not result:
            return Payload({})
        spec, params = result
        fields = {}
        for decl in statements(first(field(spec[0], 'type'), 'field_declaration_list')):
            for ident in decl.children_by_field_name('name'):
                member = text(ident)
                fields[member] = None if member in fields else field(decl, 'type')
        seen = {}
        for item in statements(field(n, 'body')):
            key = unwrap(field(item, 'key')) if item.type == 'keyed_element' else None
            if not key or key.type != 'identifier' or text(key) in seen:
                return Payload({})
            member = text(key)
            seen[member] = field(item, 'value')
            observe(member, seen[member], scalar(uses, fields.get(member), spec[1], params))
        # A nil slice and a non-nil zero-length slice are distinct. Do not
        # infer either from the length or the absence of variadic arguments.
        nils = set()
        if all(fields.get(member) for member in seen):
            for member, typ in fields.items():
                if typ and typ.type in ('slice_type', 'map_type', 'pointer_type', 'channel_type',
                                         'function_type', 'interface_type') and \
                        (member not in seen or nil_value(uses, seen[member])):
                    nils.add(member)
        else:
            proven.clear()
        return Payload(sources, frozenset(proven), frozenset(nils))

    def dispatch(self, plans, tags, at, symbol, target, payload):
        """Keep channel evidence at the sender's arrow, scoped to a
        particular receiver declaration, channel and discriminant.
        """
        if len(plans) > 16:
            return None, None
        plans = list(applicable(plans, payload))
        sources = {name: p for name, p in payload.sources.items() if (at['from'], p.index) in self.reachable}
        if not sources or target not in self.scopes or \
                self.scopes[target].uses.package != self.scopes[at['from']].uses.package:
            return selected(plans, tags), None
        uses = self.scopes[target].uses
        guards, inputs, expanded = [], {}, []
        for plan in plans:
            extra = []
            for selector, ranges in plan.items():
                if selector is None or selector[0] not in sources:
                    continue
                name, (kind, value) = selector
                if kind == 'group':
                    continue  # A disjunction cannot be represented by a single guard.
                param = sources[name]
                digest = self.constants.digest(uses, value, param.kind) if kind == 'constant' else \
                    param.kind.digest(literal(kind, value))
                if not digest:
                    continue
                index = 'message:' + sha256(('\0'.join((target, symbol, name))).encode()).hexdigest()
                inputs[index] = dict(at, to=target, index=index, sourceIndex=param.index)
                for span in ranges:
                    guards.append({**span, 'from': target, 'index': index, 'literal': digest, 'when': True})
                extra.extend(ranges)
            expanded.append({**plan, None: [*plan.get(None, ()), *extra]} if extra else plan)
        # Do not publish overlapping ranges or truncate a long dispatch.
        ranges = selected(expanded, tags)
        if not guards or ranges is None:
            return selected(plans, tags), None
        return ranges, (guards, inputs.values())

    def publish(self, g, evidence):
        # A discarded preview cannot contribute argument or guard records.
        for guards, inputs in evidence:
            for row in guards:
                stamp = tuple(sorted(row.items()))
                if stamp not in self.recorded:
                    self.recorded.add(stamp)
                    g.data.setdefault('guards', []).append(row)
            g.data.setdefault('actuals', []).extend(inputs)

    def register(self, uses, scope):
        # Closures have distinct callers. A capture is never a formal of
        # the inner function, even when both functions share an argument name.
        if uses.fn.has_error:
            return
        self.scopes[uses.caller] = scope
        params = []
        declared = statements(field(uses.fn, 'parameters'))
        for p in declared:
            if p.type == 'variadic_parameter_declaration' and p == declared[-1]:
                # The tail is a slice. No scalar label can be proved from
                # it, but it cannot move an earlier positional argument.
                self.variadic.add(uses.caller)
                break
            if p.type != 'parameter_declaration':
                return
            names = p.children_by_field_name('name')
            kind = scalar(uses, field(p, 'type'), uses.imports, uses.hidden)
            if not names:
                params.append(None)
            for node in names:
                name = text(node)
                params.append((name, kind) if kind and name != '_' and active(uses, name, len(params), scope.body) else None)
        if any(params):
            self.params[uses.caller] = params

    def parameter(self, uses, node):
        n = unwrap(node)
        if not n or n.type != 'identifier':
            return
        name = text(n)
        if name in uses.hidden:
            return
        for i, item in enumerate(self.params.get(uses.caller, ())):
            if item and item[0] == name and active(uses, name, i, n):
                return Parameter(i, item[1])

    def condition(self, uses, node):
        n, positive = unwrap(node), True
        while n and n.type == 'unary_expression' and text(field(n, 'operator')) == '!':
            n, positive = unwrap(field(n, 'operand')), not positive
        if not n:
            return
        p = self.parameter(uses, n)
        if p and p.kind.base == 'bool':
            return p.index, p.kind.digest(True), positive
        if n.type != 'binary_expression':
            return
        op = text(field(n, 'operator'))
        if op not in ('==', '!='):
            return
        left, right = field(n, 'left'), field(n, 'right')
        for name, value in ((left, right), (right, left)):
            p = self.parameter(uses, name)
            if p and (digest := self.constants.source(uses, value, p.kind)):
                return p.index, digest, positive == (op == '==')

    def conditional(self, uses, n):
        if field(n, 'initializer') or not (condition := self.condition(uses, field(n, 'condition'))):
            return
        index, digest, when = condition
        body, other = field(n, 'consequence'), field(n, 'alternative')
        yield guard(uses, [body], index, digest, when)
        if other:
            yield guard(uses, [other], index, digest, not when)
        elif n.parent.type == 'statement_list':
            parts = statements(first(body, 'statement_list'))
            if parts and parts[-1].type == 'return_statement':
                tail = statements(n.parent)
                if tail[-1] != n:
                    yield guard(uses, [n.next_named_sibling, tail[-1]], index, digest, not when)

    def switch(self, uses, n):
        p = self.parameter(uses, field(n, 'value'))
        if not p or field(n, 'initializer') or any(c.type == 'fallthrough_statement' for c in walk(n)):
            return
        literals, other = set(), None
        for arm in statements(n):
            if arm.type == 'default_case':
                other = first(arm, 'statement_list')
            if arm.type != 'expression_case':
                continue
            labels = statements(field(arm, 'value'))
            # A conjunction cannot encode a disjunction of case labels.
            if len(labels) != 1:
                continue
            digest = self.constants.source(uses, labels[0], p.kind)
            if digest:
                literals.add(digest)
                if body := first(arm, 'statement_list'):
                    yield guard(uses, [body], p.index, digest, True)
        if other and len(literals) <= 16:
            for digest in sorted(literals):
                yield guard(uses, [other], p.index, digest, False)

    def inputs(self, uses, n, target, at):
        params = self.params.get(target)
        if not params:
            return
        args = actuals(n)
        spread = [i for i, arg in enumerate(args) if arg.type == 'variadic_argument']
        if target in self.variadic:
            if len(args) < len(params) or spread and (spread != [len(params)] or len(args) != len(params)+1):
                return
        elif spread or len(args) != len(params):
            return
        for i, (arg, dest) in enumerate(zip(args, params)):
            if not dest:
                continue
            row = {**at, 'from': uses.caller, 'to': target, 'index': i}
            p = self.parameter(uses, arg)
            if p and p.kind == dest[1]:
                yield dict(row, sourceIndex=p.index)
            elif digest := self.constants.source(uses, arg, dest[1]):
                yield dict(row, literal=digest)

    def seal(self, g):
        if not self.scopes:
            return
        # A call and the outer consumer of its result may share all recorded
        # coordinates. Do not attach inputs if syntax cannot isolate one.
        targets = defaultdict(list)
        for row in g.data['calls']:
            targets[site(row)].append(row['to'])
        for row in g.data.get('flow', ()):
            if row['kind'] == 'invoke' and row['value'].get('declared') and not row.get('alternatives'):
                targets[site(row)].append(row['value'].get('symbol'))
        inputs, conditions = [], []
        for owner, scope in self.scopes.items():
            uses, calls, guards = scope.uses, {}, []
            jumps = False
            for n in scope.nodes():
                if n.type in ('type_spec', 'type_alias'):
                    self.shadowed[owner].add(text(field(n, 'name')))
                elif n.type in ('call_expression', 'type_conversion_expression'):
                    at = g.loc(uses.file, n.start_byte, n.end_byte)
                    key = owner, at['line'], at['column'], at['end']
                    if len(targets.get(key, ())) == 1:
                        calls[key] = None if key in calls else (n, at)
                elif owner in self.params:
                    if n.type == 'if_statement':
                        guards.extend(self.conditional(uses, n))
                    elif n.type == 'expression_switch_statement':
                        guards.extend(self.switch(uses, n))
                    elif n.type == 'goto_statement':
                        jumps = True
            if not jumps:
                conditions.extend(guards)
            for key, pair in calls.items():
                if pair:
                    node, at = pair
                    callee = unwrap(field(node, 'function'))
                    if '.' in uses.imports or callee and callee.type == 'identifier' and \
                            (text(callee) in uses.hidden or (*uses.package, text(callee)) in uses.go.specs):
                        continue
                    target = targets[key][0]
                    self.calls[node] = target
                    inputs.extend(self.inputs(uses, node, target, at))
        # Only a concrete input can justify adding a channel continuation.
        # Compute existence, never a union of values to apply to every sender.
        edges, queue = defaultdict(list), []
        for row in inputs:
            dest = row['to'], row['index']
            if 'literal' in row:
                queue.append(dest)
            else:
                edges[row['from'], row['sourceIndex']].append(dest)
        for key in queue:
            if key not in self.reachable:
                self.reachable.add(key)
                queue.extend(edges[key])
        if conditions:
            g.data['guards'] = conditions
        if inputs:
            g.data['actuals'] = inputs
