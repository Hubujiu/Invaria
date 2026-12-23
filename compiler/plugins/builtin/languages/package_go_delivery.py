"""Bounded, source-local evidence for one possible Go channel delivery."""
from collections import defaultdict

from package_flow import unwrap
from package_go_control import ExitArm, action_range, intersects, linear, loop_exit, statements
from package_go_literals import value as literal_value
from package_go_state import package_target
from syntax import field, first, text, walk


def constant(uses, node):
    n = unwrap(node)
    if not n:
        return
    if n.type in ('int_literal', 'interpreted_string_literal', 'raw_string_literal', 'rune_literal'):
        return n.type, text(n)
    if n.type in ('true', 'false') and literal_value(uses, n, uses.imports) is not None:
        return n.type, text(n)
    if n.type != 'identifier' or uses.local(text(n), n) or text(n) in uses.hidden or \
            text(n) in uses.imports or '.' in uses.imports or (*uses.package, text(n)) in uses.go.specs:
        return
    ref = uses.binding(text(n))
    if ref and uses.g.ids[ref['target']]['kind'] == 'value':
        uses.g.depend(uses.caller, ref['target'])
        return 'constant', ref['target']


def message(uses, value):
    """Match literal spellings or the same constant declaration, never a field name alone."""
    n = unwrap(value)
    if not n or n.type != 'composite_literal':
        return {'': constant(uses, n)}
    if field(n, 'type').type in ('array_type', 'slice_type', 'map_type'):
        return {}
    tags = {}
    for item in statements(field(n, 'body')):
        key = unwrap(field(item, 'key')) if item.type == 'keyed_element' else None
        if not key or key.type != 'identifier' or text(key) in tags:
            return {}
        tags[text(key)] = constant(uses, field(item, 'value'))
    return tags


def construction(uses, stmt, builtin):
    if stmt.type not in ('short_var_declaration', 'var_declaration'):
        return False
    for n in walk(stmt):
        if n.type in ('selector_expression', 'index_expression', 'func_literal', 'unary_expression'):
            return False
        if n.type == 'identifier' and package_target(uses, n):
            return False
        if n.type == 'call_expression':
            name = text(field(n, 'function'))
            if name not in ('make', 'new') or not builtin(uses, name, n):
                return False
    return True


def collection_range(uses, stmt):
    """The range expression is evaluated before iterating a slice or map.

    Do not include the body: it may have no iterations. A channel range,
    a generator, a jump or another communication ends the startup prefix.
    """
    if stmt.type != 'for_statement' or not (loop := first(stmt, 'range_clause')):
        return
    source = field(loop, 'right')
    ref = uses.operand(source)
    if not ref or ref.category not in ('slice', 'map') or loop in uses.go.channels.receives:
        return
    body = field(stmt, 'body')
    if body and linear(walk(body)) and not any(n.type in ('send_statement', 'go_statement') for n in walk(body)):
        return source


def endless(stmt):
    return stmt and stmt.type == 'for_statement' and statements(stmt) == [field(stmt, 'body')]


def initial(uses, stmt, builtin, waits):
    """Allow a linear setup prefix only if the delivery excludes it."""
    parent = uses.fn
    while parent:
        if parent.type == 'func_literal' and parent not in uses.go.once.consumed:
            if parent.parent.type != 'call_expression' or field(parent.parent, 'function') != parent:
                return
        parent = parent.parent
    if stmt.parent.type == 'labeled_statement':
        stmt = stmt.parent
    if stmt.parent.type != 'statement_list' or stmt.parent.parent != field(uses.fn, 'body'):
        return
    body = statements(stmt.parent)
    index = body.index(stmt)
    limited = False
    if index and any(call.start_byte < stmt.start_byte and target in waits
                     for call, target in uses.go.state.calls.get(uses.caller, ())):
        return
    for prior in body[:index]:
        if construction(uses, prior, builtin):
            continue
        limited = True
        if collection_range(uses, prior):
            continue
        if prior.type == 'defer_statement':
            prior = first(prior, 'call_expression')
        elif prior.type not in ('expression_statement', 'assignment_statement', 'short_var_declaration',
                                'var_declaration', 'inc_statement', 'dec_statement'):
            return
        if not prior or not linear(walk(prior)):
            return
    return body[index+1:], limited


def successful(parts, ok):
    """The second result of a receive distinguishes delivery from closure."""
    guard = parts[0] if parts else None
    if not guard or guard.type != 'if_statement' or field(guard, 'initializer') or text(ok) == '_':
        return []
    test = unwrap(field(guard, 'condition'))
    negative = test and test.type == 'unary_expression' and text(field(test, 'operator')) == '!'
    name = unwrap(field(test, 'operand')) if negative else test
    if not name or name.type != 'identifier' or text(name) != text(ok):
        return []
    arm = field(guard, 'alternative' if negative else 'consequence')
    if arm and arm.type == 'block':
        return statements(first(arm, 'statement_list'))
    if negative and not arm:
        closed = statements(first(field(guard, 'consequence'), 'statement_list'))
        if closed and closed[-1].type == 'return_statement':
            return parts[1:]
    return []


def safe_uses(name, n):
    """Do not transport a discriminator through an escape or a replacement."""
    if n.type != 'identifier' or text(n) != name:
        return True
    parent = n.parent
    if parent.type == 'expression_switch_statement' and field(parent, 'value') == n:
        return True
    if parent.type != 'selector_expression' or field(parent, 'operand') != n:
        return False
    target = parent
    while target.parent.type in ('expression_list', 'parenthesized_expression'):
        target = target.parent
    use = target.parent
    return not (use.type in ('assignment_statement', 'range_clause', 'receive_statement') and
                field(use, 'left') == target or use.type in ('inc_statement', 'dec_statement') or
                use.type == 'unary_expression' and text(field(use, 'operator')) == '&' or
                use.type == 'call_expression' and field(use, 'function') == target)


def discriminator(tag, name):
    member = ''
    if tag and tag.type == 'selector_expression':
        member = text(field(tag, 'field'))
        tag = field(tag, 'operand')
    if tag and tag.type == 'identifier' and text(tag) == name:
        return member


def compared_exit(uses, guard, name, after):
    """An equality immediately after receipt has no intervening definitions."""
    if field(guard, 'initializer') or field(guard, 'alternative'):
        return
    test = unwrap(field(guard, 'condition'))
    if not test or test.type != 'binary_expression' or text(field(test, 'operator')) != '==':
        return
    actions = statements(first(field(guard, 'consequence'), 'statement_list'))
    if not after.leaves(actions):
        return
    left, right = field(test, 'left'), field(test, 'right')
    for tag, value in ((left, right), (right, left)):
        member = discriminator(unwrap(tag), name)
        if member is not None and (key := constant(uses, value)):
            prefix = [action_range(uses, actions[:-1])] if len(actions) > 1 else []
            return {ExitArm((member, key), frozenset()): [*prefix, after.span]}


def routes(uses, parts, received, after=None):
    """Only an exact message discriminator can select a dispatch arm."""
    name = text(received)
    if not name or name == '_':
        return
    if after and len(parts) == 1 and parts[0].type == 'if_statement':
        if result := compared_exit(uses, parts[0], name, after):
            return result
    choices = defaultdict(list)
    for part in parts:
        for n in walk(part):
            if not safe_uses(name, n) or n.type in ('func_literal', 'select_statement', 'goto_statement',
                                                   'type_switch_statement', 'fallthrough_statement') or \
                    n.type == 'unary_expression' and text(field(n, 'operator')) == '<-':
                return
            if n.type != 'expression_switch_statement':
                continue
            member = discriminator(field(n, 'value'), name)
            if field(n, 'initializer') or member is None:
                return
            # A nested switch may depend on another property of this message.
            # It cannot borrow a different channel's event, an unrelated guard
            # or a contradictory check of the same discriminator.
            parent = n
            while parent != part:
                parent = parent.parent
                if parent.type in ('block', 'statement_list'):
                    continue
                if parent.type == 'if_statement' and not field(parent, 'initializer'):
                    guard = field(parent, 'condition')
                elif parent.type == 'for_statement' and (loop := first(parent, 'range_clause')):
                    if loop in uses.go.channels.receives:
                        return
                    guard = field(loop, 'right')
                else:
                    return
                fields = {text(field(c, 'field')) for c in walk(guard) if c.type == 'selector_expression'
                          and text(field(c, 'operand')) == name}
                if not fields or member in fields:
                    return
            known = True
            for case in n.named_children:
                if case.type != 'expression_case':
                    continue
                labels = [constant(uses, label) for label in statements(field(case, 'value'))]
                known = known and all(labels)
                actions = statements(first(case, 'statement_list'))
                if not actions:
                    continue
                requires = None
                if not linear(node for action in actions for node in walk(action)):
                    if not known or not after or not after.leaves(actions):
                        continue
                    requires = after.requires(uses, parts, n, name)
                    if requires is None:
                        continue
                    actions = actions[:-1]
                for key in labels:
                    if key:
                        if len(labels) != 1:
                            key = ('group', key)
                        selector = member, key
                        if requires is not None:
                            selector = ExitArm(selector, requires)
                        if actions:
                            choices[selector].append(action_range(uses, actions))
                        if requires is not None:
                            choices[selector].append(after.span)
    return choices or None


def repeated_select(uses, stmt, arm, assignment, builtin, waits, barriers):
    """One arm in an unconditional event loop, plus a proven restart prefix.

    An inner select followed by an unconditional break can return to the
    outer loop head. Never walk through the next selection or take a sibling
    branch. A return, continue, label or a second communication severs that
    restart evidence.
    """
    if stmt.parent.type != 'statement_list':
        return
    loop = stmt.parent.parent.parent
    if not endless(loop):
        return
    body = statements(stmt.parent)
    if len(body) == 2 and body[0] == stmt and body[-1].type == 'break_statement' and not statements(body[-1]):
        if loop.parent.type != 'statement_list' or statements(loop.parent)[-1] != loop:
            return
        body, loop = statements(loop.parent), loop.parent.parent.parent
        if not endless(loop):
            return
    elif body[-1] != stmt:
        return
    context = initial(uses, loop, builtin, waits)
    if not context:
        return

    def segment(node):
        span = action_range(uses, [node])
        if not intersects(barriers, (span['line'], span['column']), (span['end'], span['endColumn'])):
            return span

    prefix = []
    before_branch = True
    for prior in body[:-1]:
        # A simple if may prepare the next wait, but none of its arms
        # belongs to the communication that ended the previous iteration.
        if prior.type == 'if_statement':
            before_branch = False
        elif prior.type not in ('expression_statement', 'assignment_statement', 'short_var_declaration',
                                'var_declaration', 'inc_statement', 'dec_statement'):
            return
        if not linear(n for n in walk(prior) if n != prior) or \
                any(n.type in ('send_statement', 'go_statement') for n in walk(prior)):
            return
        if not (span := segment(prior)):
            return
        if before_branch:
            prefix.append(span)
    names = statements(field(assignment, 'left'))
    if names and not any(c.type == ':=' for c in assignment.children):
        return
    actions = statements(first(arm, 'statement_list'))
    restart = len(names) < 2
    if not restart:
        actions = successful(actions, names[1])
    if not actions:
        return
    after = loop_exit(uses, loop, context[0], barriers) if body[-1] == stmt else None
    spans = []
    for action in actions:
        if action.type in ('break_statement', 'continue_statement', 'return_statement', 'goto_statement',
                           'defer_statement', 'go_statement', 'send_statement'):
            restart = False
            if after and action == actions[-1] and after.leaves(actions):
                spans.append(after.span)
            if action.type == 'send_statement':
                for node in send_inputs(action):
                    if not linear(walk(node)) or not (span := segment(node)):
                        break
                    spans.append(span)
            break
        if not linear(walk(action)):
            if any(not segment(part) or any(n.type in ('go_statement', 'send_statement') for n in walk(part))
                   for part in actions):
                return
            return routes(uses, actions, names[0] if names else None, after)
        if not (span := segment(action)):
            restart = False
            break
        spans.append(span)
    if restart:
        spans.extend(prefix)
    if spans:
        return {None: spans}


def delivery(uses, n, builtin, waits, barriers):
    """None means no safe hint, {} is the simple whole-function case.

    A keyed map contains only ranges applicable to one delivered value.
    A range ends before the next communication or sibling arm. Only a
    proved loop exit can also reach its immediate successor.
    """
    assignment, stmt, arm = None, n.parent, None
    if n.type == 'range_clause':
        if stmt.type != 'for_statement':
            return
        assignment = n
    elif stmt.type == 'receive_statement':
        arm = stmt.parent
        if arm.type != 'communication_case' or field(stmt, 'right') != n:
            return
        assignment, stmt = stmt, arm.parent
    elif stmt.type == 'expression_list' and len(statements(stmt)) == 1:
        stmt = stmt.parent
        if stmt.type != 'short_var_declaration' or field(stmt, 'right') != n.parent:
            return
        assignment = stmt
    elif stmt.type != 'expression_statement':
        return
    head = None
    context = initial(uses, stmt, builtin, waits)
    if not context:
        if arm:
            return repeated_select(uses, stmt, arm, assignment, builtin, waits, barriers)
        # A plain receive may be the first statement in an endless loop.
        # Only an explicit exit earns a window, never the entire worker.
        if n.type == 'range_clause' or stmt.parent.type != 'statement_list':
            return
        head = stmt.parent.parent.parent
        if not endless(head) or statements(stmt.parent)[0] != stmt:
            return
        context = initial(uses, head, builtin, waits)
        if not context:
            return
    tail, prefix = context
    if arm:
        parts = statements(first(arm, 'statement_list'))
    elif head:
        parts = statements(stmt.parent)[1:]
    elif n.type == 'range_clause':
        parts = statements(first(field(stmt, 'body'), 'statement_list'))
    else:
        parts = tail
    names = statements(field(assignment, 'left')) if assignment else []
    if names and not any(c.type == ':=' for c in assignment.children):
        return
    if len(names) == 2:
        parts = successful(parts, names[1])
    limited = head or prefix or arm or n.type == 'range_clause' and tail or len(names) == 2
    if not parts:
        return None if limited else {}
    if not head and linear(node for part in parts for node in walk(part)):
        return {None: [action_range(uses, parts)]} if limited else {}
    after = loop_exit(uses, head or stmt, tail, barriers) if head or n.type == 'range_clause' else None
    if head and not after:
        return
    if after and after.leaves(parts):
        prefix = [action_range(uses, parts[:-1])] if len(parts) > 1 else []
        return {None: [*prefix, after.span]}
    plan = routes(uses, parts, names[0] if names else None, after)
    if head and plan:
        return {k: v for k, v in plan.items() if isinstance(k, ExitArm)} or None
    return plan


def selected(plans, tags):
    """A single receiver may have several matching cases. Never truncate its ranges."""
    if plans == [{}]:
        return []
    if len(plans) > 16:
        return
    spans = []
    for plan in plans:
        if not plan:
            return
        spans.extend(plan.get(None, ()))
        for name, value in tags.items():
            if value:
                spans.extend(plan.get((name, value), ()))
                spans.extend(plan.get((name, ('group', value)), ()))
    if not spans or len(spans) > 16:
        return
    spans.sort(key=lambda r: (r['line'], r['column']))
    if any((a['end'], a['endColumn']) > (b['line'], b['column']) for a, b in zip(spans, spans[1:])):
        return
    return spans


def send_inputs(node):
    # The communication site is the arrow, which must stay outside both
    # ranges. Its channel operand and message are evaluated before blocking.
    return field(node, 'channel'), field(node, 'value')


def startup_inputs(uses):
    """Statements evaluated before the first possible channel suspension."""
    yield from startup_prefix(uses, field(uses.fn, 'body'), 0)


def startup_prefix(uses, body, depth):
    if depth >= 8:
        return
    for stmt in statements(first(body, 'statement_list')):
        if source := collection_range(uses, stmt):
            yield source
        elif endless(stmt):
            yield from startup_prefix(uses, field(stmt, 'body'), depth+1)
            return
        elif stmt.type in ('defer_statement', 'go_statement'):
            # Only arguments are immediate. A receiver expression can share
            # its start with the outer call, so do not include that prefix.
            call = first(stmt, 'call_expression')
            if not call:
                return
            yield from statements(field(call, 'arguments'))
        elif stmt.type == 'send_statement':
            yield from send_inputs(stmt)
            return
        elif stmt.type == 'select_statement':
            # Entering a select evaluates every channel and send RHS, not
            # the receive LHS, a chosen arm, the default or the continuation.
            for arm in statements(stmt):
                communication = field(arm, 'communication')
                if not communication:
                    continue
                if communication.type == 'send_statement':
                    yield from send_inputs(communication)
                else:
                    receive = unwrap(field(communication, 'right'))
                    if receive and receive.type == 'unary_expression':
                        yield field(receive, 'operand')
            return
        elif stmt.type == 'return_statement':
            yield from statements(first(stmt, 'expression_list'))
            return
        elif stmt.type in ('expression_statement', 'short_var_declaration', 'assignment_statement',
                           'var_declaration', 'inc_statement', 'dec_statement'):
            receive = unwrap(field(stmt, 'right')) if stmt.type != 'expression_statement' else first(stmt, 'unary_expression')
            if receive and receive.type == 'unary_expression' and text(field(receive, 'operator')) == '<-':
                yield field(receive, 'operand')
                return
            yield stmt
        else:
            # A branch, loop or jump requires path evidence we do not have.
            return


def crosses_wait(ranges, barriers):
    """An empty range list would let a delivery traverse the entire body."""
    return barriers and (not ranges or any(intersects(barriers, (r['line'], r['column']),
                                                     (r['end'], r['endColumn'])) for r in ranges))


def independent_arms(ranges, inputs, barriers):
    """Only mutually exclusive alternatives can survive a blocked sibling.

    A shared prefix, a second selector or a common successor is not
    independent. Remove *all* spans of an affected label, including any
    post-loop successor. Never return an unrestricted whole-body window.
    """
    if not ranges or not inputs:
        return None, None
    guards, actuals = inputs
    if len({g['index'] for g in guards}) != 1 or not all(g['when'] for g in guards):
        return None, None
    def span(r):
        return r['line'], r['column'], r['end'], r['endColumn']
    labels = {span(g): g['literal'] for g in guards}
    if len(labels) != len(guards) or labels.keys() != {span(r) for r in ranges}:
        return None, None
    denied = {labels[span(r)] for r in ranges if crosses_wait([r], barriers)}
    keep = [r for r in ranges if labels[span(r)] not in denied]
    return keep, ([g for g in guards if g['literal'] not in denied], actuals)


def flow_sources(value):
    if value.get('symbol'):
        yield value['symbol']
    elif value.get('owner'):
        yield 'argument', value['owner'], value['index']
    elif value.get('result'):
        yield 'result', value['result']
    elif value.get('registry'):
        yield 'registry', value['registry'], value.get('key')
        if 'key' in value:
            yield 'unknown-key', value['registry']


def flow_slots(row):
    if row['kind'] == 'argument' and row.get('to'):
        yield 'argument', row['to'], row['index']
    elif row['kind'] == 'result':
        yield 'result', row['from']
    elif row['kind'] == 'store':
        yield 'registry', row['to'], None
        if 'key' in row:
            yield 'registry', row['to'], row['key']
        else:
            yield 'unknown-key', row['to']


def launch_windows(g, waits, input_waits, targets, callbacks):
    """Propagate suspension and dependence on another input separately."""
    if not waits:
        return {}, {}, {}
    points, incoming = defaultdict(set), defaultdict(list)
    for row in g.data['calls']:
        point = row['line'], row['column']
        points[row['from']].add(point)
        incoming[row['to']].append((row['from'], point))
    for row in g.data['accesses']:
        if row['kind'] in ('read', 'write'):
            points[row['from']].add((row['line'], row['column']))
    # Propagate a waiting callback through the same slots used by the
    # value-flow graph. Passing or storing it cannot itself suspend. Stop
    # a prefix at a subsequent invocation, without adding a call edge.
    for row in g.data.get('flow', ()):
        if row['kind'] not in ('invoke', 'receiver'):
            for dest in flow_slots(row):
                for source in flow_sources(row['value']):
                    incoming[source].append((dest, None))
            continue
        point = row['line'], row['column']
        points[row['from']].add(point)
        if row['kind'] == 'invoke':
            for value in (row['value'], *row.get('alternatives', ())):
                for source in flow_sources(value):
                    incoming[source].append((row['from'], point))
    def propagate(seeds):
        blocked = defaultdict(set)
        # A synchronous gate can block or re-enter the same gate.
        # Its callback is reviewed on a separate conditional edge.
        for site, _ in callbacks:
            blocked[site['from']].add((site['line'], site['column']))
        pending = list(seeds)
        seen = set(pending)
        for target in pending:
            for caller, point in incoming.get(target, ()):
                if point:
                    blocked[caller].add(point)
                if caller not in seen:
                    seen.add(caller)
                    pending.append(caller)
        return {key: sorted(points) for key, points in blocked.items()}

    blocked = propagate(waits)
    windows = {caller: [] for caller in waits.keys() | blocked.keys()}
    for target in targets & waits.keys():
        operations, barriers = sorted(points[target]), blocked.get(target, ())
        for n in startup_inputs(waits[target]):
            if not n or not linear(walk(n)):
                break
            span = action_range(waits[target], [n])
            start, stop = (span['line'], span['column']), (span['end'], span['endColumn'])
            if intersects(barriers, start, stop):
                break
            if intersects(operations, start, stop):
                windows[target].append(span)
                if len(windows[target]) > 16:
                    windows[target] = []
                    break
    return windows, blocked, propagate(input_waits)
