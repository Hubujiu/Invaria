"""Go task and channel boundaries. Shared declarations are review hints only."""
from collections import defaultdict

from package_flow import unwrap
from package_go_state import package_target
from syntax import field, first, text, walk


CHANNELS = frozenset(('channel', 'send_only', 'receive_only'))


def direction(typ):
    tokens = [c.type for c in typ.children if c.type in ('chan', '<-')]
    if tokens[0] == '<-':
        return 'receive_only'
    return 'send_only' if '<-' in tokens else 'channel'


def entry_receive(uses, node, builtin):
    """Never expose an unrelated select arm or operations preceding a receive.

    A call candidate enters the whole function, not a slice of its CFG. Limit
    hints to an initial top-level receive or range, possibly preceded by local
    construction. Other receive sites still leave the boundary open.
    """
    # Saving a closure containing a receive does not schedule its body.
    parent = uses.fn
    while parent:
        if parent.type == 'func_literal' and (parent.parent.type != 'call_expression' or
                                               field(parent.parent, 'function') != parent):
            return False
        parent = parent.parent
    stmt = node.parent
    if node.type == 'range_clause':
        if stmt.type != 'for_statement':
            return False
    elif stmt.type == 'expression_list' and stmt.named_child_count == 1:
        stmt = stmt.parent
        if stmt.type != 'short_var_declaration' or field(stmt, 'right') != node.parent:
            return False
    elif stmt.type != 'expression_statement':
        return False
    if stmt.parent.type == 'labeled_statement':
        stmt = stmt.parent
    if stmt.parent.type != 'statement_list' or stmt.parent.parent != field(uses.fn, 'body'):
        return False
    for prior in stmt.parent.named_children:
        if prior == stmt:
            return True
        if 'comment' in prior.type:
            continue
        if prior.type not in ('short_var_declaration', 'var_declaration'):
            return False
        for n in walk(prior):
            if n.type in ('selector_expression', 'index_expression', 'func_literal', 'unary_expression'):
                return False
            if n.type == 'identifier' and package_target(uses, n):
                return False
            if n.type == 'call_expression':
                name = text(field(n, 'function'))
                if name not in ('make', 'new') or not builtin(uses, name, n):
                    return False
    return False


class Channels:
    def __init__(self):
        self.locals = {}
        self.receivers = defaultdict(set)
        self.sends = []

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

    def observe(self, uses, n, at, builtin):
        g = uses.g
        site = {**at, 'from': uses.caller}
        if n.type == 'go_statement':
            if not first(n, 'call_expression'):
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
            self.sends.append((site, symbol if category == 'channel' else None))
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
        if category == 'channel' and symbol and entry_receive(uses, n, builtin):
            self.receivers[symbol].add(uses.caller)
        if category in CHANNELS and symbol:
            g.depend(uses.caller, symbol)
        uses.go.state.calls[uses.caller].append((n, None))
        g.problem(site, 'Go channel receive may block or observe a closed channel', 'unmodeled-boundary')

    def seal(self, g):
        for site, symbol in self.sends:
            proof = {}
            summary = 'Go channel send does not establish receipt or completion'
            if symbol:
                receivers = self.receivers.get(symbol, set())
                # Avoid a quadratic preview with many producers and consumers.
                # Too many matches give no usable hint, never a closed set.
                if len(receivers) > 64:
                    summary += '. Receiver candidates omitted because the search limit was exceeded'
                elif receivers:
                    dest = receivers - {site['from']}
                    proof['candidates'] = [{k: g.ids[key][k] for k in ('file', 'line', 'column', 'end', 'name')}
                                           for key in sorted(dest)]
                    for key in dest:
                        g.depend(site['from'], key)
            g.problem({**site, 'proof': proof}, summary, 'unmodeled-boundary')
