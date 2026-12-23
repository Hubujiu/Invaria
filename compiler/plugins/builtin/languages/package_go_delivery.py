"""Bounded, source-local evidence for one possible Go channel delivery."""
from collections import defaultdict

from package_flow import unwrap
from package_go_state import package_target
from syntax import field, first, text, walk


def statements(node):
    return [c for c in node.named_children if 'comment' not in c.type and c.type != 'empty_statement'] if node else []


def action_range(uses, parts):
    """One contiguous range with an exclusive UTF-16 end column."""
    start = uses.g.loc(uses.file, parts[0].start_byte)
    stop = uses.g.loc(uses.file, parts[-1].end_byte)
    return {**start, 'end': stop['line'], 'endColumn': stop['column']}


def constant(uses, node):
    n = unwrap(node)
    if not n:
        return
    if n.type in ('int_literal', 'interpreted_string_literal', 'raw_string_literal', 'rune_literal'):
        return n.type, text(n)
    if n.type != 'identifier' or uses.local(text(n), n):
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


def initial(uses, stmt, builtin):
    """Exclude stored closures, nested control flow and effects before the receive."""
    parent = uses.fn
    while parent:
        if parent.type == 'func_literal' and (parent.parent.type != 'call_expression' or
                                               field(parent.parent, 'function') != parent):
            return
        parent = parent.parent
    if stmt.parent.type == 'labeled_statement':
        stmt = stmt.parent
    if stmt.parent.type != 'statement_list' or stmt.parent.parent != field(uses.fn, 'body'):
        return
    body = statements(stmt.parent)
    index = body.index(stmt)
    for prior in body[:index]:
        if prior.type not in ('short_var_declaration', 'var_declaration'):
            return
        for n in walk(prior):
            if n.type in ('selector_expression', 'index_expression', 'func_literal', 'unary_expression'):
                return
            if n.type == 'identifier' and package_target(uses, n):
                return
            if n.type == 'call_expression':
                name = text(field(n, 'function'))
                if name not in ('make', 'new') or not builtin(uses, name, n):
                    return
    return body[index+1:]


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


def linear(nodes):
    return all(n.type not in ('expression_switch_statement', 'if_statement', 'for_statement',
                              'select_statement', 'type_switch_statement', 'goto_statement',
                              'fallthrough_statement', 'func_literal') and
               not (n.type == 'unary_expression' and text(field(n, 'operator')) == '<-') for n in nodes)


def routes(uses, parts, received):
    """Only an exact switch discriminator can select an individual dispatch arm."""
    name = text(received)
    if not name or name == '_':
        return
    choices = defaultdict(list)
    for part in parts:
        for n in walk(part):
            if not safe_uses(name, n) or n.type in ('func_literal', 'select_statement', 'goto_statement',
                                                   'type_switch_statement', 'fallthrough_statement') or \
                    n.type == 'unary_expression' and text(field(n, 'operator')) == '<-':
                return
            if n.type != 'expression_switch_statement':
                continue
            tag = field(n, 'value')
            if field(n, 'initializer') or not tag:
                return
            member = ''
            if tag.type == 'selector_expression':
                member = text(field(tag, 'field'))
                tag = field(tag, 'operand')
            if tag.type != 'identifier' or text(tag) != name:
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
            for case in n.named_children:
                if case.type != 'expression_case':
                    continue
                actions = statements(first(case, 'statement_list'))
                if not actions or not linear(node for action in actions for node in walk(action)):
                    continue
                for label in statements(field(case, 'value')):
                    key = constant(uses, label)
                    if key:
                        choices[member, key].append(action_range(uses, actions))
    return choices or None


def delivery(uses, n, builtin):
    """None means no safe hint, {} is the simple whole-function case.

    A keyed map contains only ranges applicable to one delivered value.
    A range ends before the next communication, sibling arm or cleanup.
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
    tail = initial(uses, stmt, builtin)
    if tail is None:
        return
    if arm:
        parts = statements(first(arm, 'statement_list'))
    elif n.type == 'range_clause':
        parts = statements(first(field(stmt, 'body'), 'statement_list'))
    else:
        parts = tail
    names = statements(field(assignment, 'left')) if assignment else []
    if names and not any(c.type == ':=' for c in assignment.children):
        return
    if len(names) == 2:
        parts = successful(parts, names[1])
    limited = arm or n.type == 'range_clause' and tail or len(names) == 2
    if not parts:
        return None if limited else {}
    if linear(node for part in parts for node in walk(part)):
        return {None: [action_range(uses, parts)]} if limited else {}
    return routes(uses, parts, names[0] if names else None)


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
    if not spans or len(spans) > 16:
        return
    spans.sort(key=lambda r: (r['line'], r['column']))
    if any((a['end'], a['endColumn']) > (b['line'], b['column']) for a, b in zip(spans, spans[1:])):
        return
    return spans
