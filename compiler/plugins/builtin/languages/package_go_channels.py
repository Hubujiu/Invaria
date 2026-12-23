"""Go task and channel boundaries. Shared declarations are review hints only."""
from collections import defaultdict

from package_flow import emit, unwrap
from package_go_control import action_range, statements
from package_go_delivery import crosses_wait, delivery, launch_windows, message, independent_arms
from package_go_state import package_target
from syntax import field, first, text


CHANNELS = frozenset(('channel', 'send_only', 'receive_only'))


def direction(typ):
    tokens = [c.type for c in typ.children if c.type in ('chan', '<-')]
    if tokens[0] == '<-':
        return 'receive_only'
    return 'send_only' if '<-' in tokens else 'channel'


def candidates(g, targets):
    return [{k: g.ids[key][k] for k in ('file', 'line', 'column', 'end', 'name')} for key in targets]


def bounded(g, active, scopes):
    """Keep the restriction even when no target has a usable prefix.

    In a mixed dispatch, any admitted whole body also needs its exact
    source range so it cannot authorize the excluded waiting sibling.
    """
    if not active:
        return dict(dispatchBlocked=True)
    windows = []
    for target, ranges in active.items():
        if not ranges:
            scope = scopes.get(target)
            if not scope or not scope.body or scope.body.has_error:
                return dict(dispatchBlocked=True)
            ranges = [action_range(scope.uses, [scope.body])]
        windows.append(dict(target=target, ranges=ranges))
    return dict(candidates=candidates(g, active), dispatchWindows=windows)


def destinations(scheduled):
    if not scheduled:
        return set()
    value, extras = scheduled
    return {v.get('symbol') for v in (value, *extras.get('alternatives', ()))}


class Channels:
    def __init__(self, branches):
        self.branches = branches
        self.locals = {}
        self.receivers = []
        self.receives = set()
        self.sends = []
        self.launches = []
        self.waits = {}
        self.input_waits = set()
        self.unallocated = set()
        self.replacements = set()

    def local(self, uses, block, name, typ, value):
        # A copy can establish that "range" is a channel receive. It cannot
        # establish that two observations still refer to the same channel.
        if typ:
            category = uses.go.describe(typ, uses.package, uses.imports, uses.hidden)[0]
        else:
            category, _ = self.source(uses, value)
        if category in CHANNELS:
            self.locals[block, name] = category

    def source(self, uses, n):
        n = unwrap(n)
        if n:
            if n.type == 'identifier' and (row := uses.local(text(n), n)):
                return self.locals.get((row.block, text(n))), None
            if n.type == 'type_conversion_expression':
                typ = field(n, 'type')
                return uses.go.describe(typ, uses.package, uses.imports, uses.hidden)[0], None
            if n.type == 'index_expression':
                base = uses.operand(field(n, 'operand'))
                if base and len(base.shape) > 1:
                    return base.shape[1], None
            if n.type == 'call_expression':
                result = uses.call_result(n)
                return result and result.category, None
            if n.type in ('identifier', 'selector_expression'):
                ref = uses.reference(n)
                if ref:
                    ident, direct, _ = ref
                    base = field(n, 'operand')
                    exact = direct and uses.receiver(base, True) == 'direct'
                    return uses.families.get(ident), ident if exact else None
                if n.type == 'selector_expression':
                    member = uses.go.local_member(uses, field(n, 'operand'), text(field(n, 'field')))
                    if member:
                        return uses.families.get(member), None
                target = package_target(uses, n)
                return uses.families.get(target), target
        return None, None

    def replacement(self, uses, n):
        """Only the declaration matters when invalidating a field hypothesis."""
        target = unwrap(n)
        if not target:
            return
        if target.type == 'identifier':
            symbol = package_target(uses, target)
            if symbol in uses.go.once.pointers:
                uses.go.once.replaced.add((uses.caller, symbol))
        if target.type == 'selector_expression':
            ref = uses.reference(target)
            member = ref[0] if ref else uses.go.local_member(uses, field(target, 'operand'), text(field(target, 'field')))
            if uses.families.get(member) in CHANNELS:
                self.replacements.add((member, uses.caller))
            if member in uses.go.once.pointers:
                uses.go.once.replaced.add((uses.caller, member))
        elif target.type == 'unary_expression' and text(field(target, 'operator')) == '*':
            base = unwrap(field(target, 'operand'))
            if not base or base.type != 'identifier':
                return
            row = uses.local(text(base), base)
            owner = uses.owner if uses.receiver(base) else row and uses.go.instances.get((row.block, text(base)))
            for members in uses.go.members.get(owner, {}).values():
                for member in members:
                    if uses.families.get(member.target) in CHANNELS:
                        self.replacements.add((member.target, uses.caller))

    def observe(self, uses, n, at, builtin):
        g = uses.g
        site = {**at, 'from': uses.caller}
        if n.type in ('send_statement', 'select_statement'):
            self.waits[uses.caller] = uses
            if n.type == 'select_statement':
                # Sending may block startup. If it succeeds, the same
                # message can continue without consuming another input.
                arms = statements(n)
                if not arms or any(a.type != 'default_case' and not first(a, 'send_statement') for a in arms):
                    self.input_waits.add(uses.caller)
                return
        if n.type == 'assignment_statement' or n.type in ('range_clause', 'receive_statement') and \
                any(c.type == '=' for c in n.children):
            for target in field(n, 'left').named_children:
                self.replacement(uses, target)
            if n.type != 'range_clause':
                return
        if n.type == 'unary_expression' and text(field(n, 'operator')) == '&':
            self.replacement(uses, field(n, 'operand'))
            return
        if n.type == 'go_statement':
            if not first(n, 'call_expression', 'type_conversion_expression'):
                g.problem(site, 'Unresolved Go goroutine launch', 'unmodeled-boundary')
            return
        if n.type == 'return_statement':
            values = first(n, 'expression_list')
            for value in values.named_children if values else ():
                category, symbol = self.source(uses, value)
                if category in CHANNELS:
                    if symbol:
                        g.ref(at, uses.caller, symbol, 'unknown', 'returned channel')
                    else:
                        g.problem(site, 'Escaped Go channel has no known consumer', 'unmodeled-boundary')
            return
        if n.type == 'call_expression':
            if text(field(n, 'function')) == 'close' and builtin(uses, 'close', n) and n.parent.type != 'go_statement':
                uses.go.state.calls[uses.caller].append((n, None))
                g.problem(site, 'Go channel close can wake blocked receivers', 'unmodeled-boundary')
            return
        if n.type == 'send_statement':
            category, symbol = self.source(uses, field(n, 'channel'))
            # The arrow, unlike a channel-producing call on its left, is
            # the communication operation. Do not borrow that call's flow.
            arrow = next(c for c in n.children if c.type == '<-')
            site.update(g.loc(uses.file, arrow.start_byte, n.end_byte))
            if category in CHANNELS and symbol:
                g.depend(uses.caller, symbol)
            target = symbol if category == 'channel' else None
            tags = message(uses, field(n, 'value')) if target else {}
            self.sends.append((site, target, tags, field(n, 'value')))
            uses.go.state.calls[uses.caller].append((n, None))
            return
        if n.type == 'range_clause':
            source = unwrap(field(n, 'right'))
            category, symbol = self.source(uses, source)
            if source and source.type == 'call_expression' and text(field(source, 'function')) == 'make' and \
                    builtin(uses, 'make', source):
                typ = next((c for c in field(source, 'arguments').named_children if 'comment' not in c.type), None)
                category = uses.go.describe(typ, uses.package, uses.imports, uses.hidden)[0]
            if category not in CHANNELS:
                return
        elif text(field(n, 'operator')) == '<-':
            category, symbol = self.source(uses, field(n, 'operand'))
        else:
            return
        self.waits[uses.caller] = uses
        self.input_waits.add(uses.caller)
        self.receives.add(n)
        if category == 'channel' and symbol:
            self.receivers.append((symbol, uses, n, builtin))
        if category in CHANNELS and symbol:
            g.depend(uses.caller, symbol)
        uses.go.state.calls[uses.caller].append((n, None))
        g.problem(site, 'Go channel receive may block or observe a closed channel', 'unmodeled-boundary')

    def seal(self, g, once):
        # A declaration shared by two sites no longer identifies a common
        # channel once the slot can be replaced, even by an init function
        # outside either caller. Rely on resolved writes, not the spelling
        # of a possibly shadowed local. The channel retains the dependencies
        # so a later edit to the writer also invalidates an existing review.
        symbols = {symbol for _, symbol, _, _ in self.sends if symbol}
        unstable = set(self.unallocated)
        for symbol, owner in self.replacements:
            unstable.add(symbol)
            g.depend(symbol, owner)
        for row in g.data['accesses']:
            symbol = row['binding']
            if symbol in symbols and (row['kind'] == 'write' or row.get('method') == '&'):
                unstable.add(symbol)
                g.depend(symbol, row['from'])
        for row in g.data.get('flow', ()):
            symbol = row['value'].get('symbol')
            if symbol in symbols and row.get('operation', {}).get('kind') == 'write':
                unstable.add(symbol)
                g.depend(symbol, row['from'])
        launched = {target for _, scheduled in self.launches for target in destinations(scheduled) if target}
        callbacks = list(once.pending(g, self.branches.scopes))
        starts = launched | {t for _, t in callbacks if t}
        stops, barriers, inputs_required = launch_windows(g, self.waits, self.input_waits, starts, callbacks)
        once.publish(g, callbacks, stops)
        for at, scheduled in self.launches:
            # Scheduling is not delivery. Following an entire waiting worker
            # would attribute later messages and shutdown to the launch site.
            targets, proof = destinations(scheduled), {}
            if targets and all(targets):
                if targets.isdisjoint(stops):
                    value, extras = scheduled
                    emit(g, at, at['from'], 'invoke', value, **extras)
                else:
                    for target in targets:
                        g.depend(at['from'], target)
                    active = {t: stops.get(t) for t in sorted(targets) if t not in stops or stops[t]}
                    proof = bounded(g, active, self.branches.scopes)
            g.problem({**at, 'proof': proof}, 'Go goroutine launch does not establish completion', 'unmodeled-boundary')
        self.branches.seal(g)
        # Resolve case labels after the entire scope has been visited, so a
        # shadow introduced between a receive and its switch is visible.
        by_symbol = defaultdict(lambda: defaultdict(list))
        for symbol, uses, node, builtin in self.receivers:
            if symbol in symbols and symbol not in unstable:
                plan = delivery(uses, node, builtin, stops or self.waits, barriers.get(uses.caller, ()))
                if plan is not None:
                    by_symbol[symbol][uses.caller].append(plan)
        for site, symbol, tags, message_node in self.sends:
            proof = {}
            summary = 'Go channel send does not establish receipt or completion'
            if symbol in unstable:
                summary += '. No stable allocated channel is known for this declaration'
            elif symbol:
                receivers = by_symbol.get(symbol, {})
                # Avoid a quadratic preview with many producers and consumers.
                # Too many matches give no usable hint, never a closed set.
                if len(receivers) > 64:
                    summary += '. Receiver candidates omitted because the search limit was exceeded'
                elif receivers:
                    sources = self.branches.forwarded(site, symbol, message_node)
                    dest, evidence, limited = {}, [], False
                    for target, plans in sorted(receivers.items()):
                        if target == site['from']:
                            continue
                        ranges, inputs = self.branches.dispatch(plans, tags, site, symbol, target, sources)
                        if ranges is None:
                            continue
                        if crosses_wait(ranges, barriers.get(target)):
                            limited = True
                            g.depend(site['from'], target)
                            required = inputs_required.get(target)
                            if crosses_wait(ranges, required):
                                ranges, inputs = independent_arms(ranges, inputs, required)
                                if not ranges:
                                    continue
                        if inputs:
                            evidence.append(inputs)
                        dest[target] = ranges
                        if ranges:
                            limited = True
                    if limited and len(dest) > 16:
                        summary += '. Receiver ranges omitted because the search limit was exceeded'
                        proof['dispatchBlocked'] = True
                    else:
                        proof = bounded(g, dest, self.branches.scopes) if limited else dict(candidates=candidates(g, dest))
                        if not proof.get('dispatchBlocked'):
                            self.branches.publish(g, evidence)
                        for key in dest:
                            g.depend(site['from'], key)
            g.problem({**site, 'proof': proof}, summary, 'unmodeled-boundary')
