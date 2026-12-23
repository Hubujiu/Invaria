"""Go dispatch control boundaries and a bounded loop-exit successor."""
from bisect import bisect_left
from typing import NamedTuple

from package_flow import unwrap
from package_go_literals import locally_defined
from syntax import field, first, text, walk


def statements(node):
    return [c for c in node.named_children if 'comment' not in c.type and c.type != 'empty_statement'] if node else []


def action_range(uses, parts):
    """One contiguous range with an exclusive UTF-16 end column."""
    start = uses.g.loc(uses.file, parts[0].start_byte)
    stop = uses.g.loc(uses.file, parts[-1].end_byte)
    return {**start, 'end': stop['line'], 'endColumn': stop['column']}


def linear(nodes):
    return all(n.type not in ('expression_switch_statement', 'if_statement', 'for_statement',
                              'select_statement', 'type_switch_statement', 'goto_statement',
                              'fallthrough_statement', 'func_literal', 'defer_statement', 'break_statement',
                              'continue_statement', 'return_statement') and
               not (n.type == 'unary_expression' and text(field(n, 'operator')) == '<-') for n in nodes)


def intersects(points, start, stop):
    i = bisect_left(points, start)
    return i < len(points) and points[i] < stop


def nil_value(uses, n):
    n = unwrap(n)
    return n and n.type == 'nil' and 'nil' not in uses.imports and '.' not in uses.imports and \
        not uses.binding('nil') and (*uses.package, 'nil') not in uses.go.specs and not locally_defined(uses, n)


def nil_test(uses, guard, block, received):
    """The selected arm must require a particular message field to be nil."""
    if field(guard, 'initializer'):
        return
    test = unwrap(field(guard, 'condition'))
    if not test or test.type != 'binary_expression':
        return
    op = '==' if field(guard, 'consequence') == block else '!='
    if text(field(test, 'operator')) != op:
        return
    left, right = field(test, 'left'), field(test, 'right')
    for expr, value in ((left, right), (right, left)):
        expr = unwrap(expr)
        if expr and expr.type == 'selector_expression' and text(field(expr, 'operand')) == received and \
                nil_value(uses, value):
            return text(field(expr, 'field'))


class ExitArm(NamedTuple):
    selector: tuple
    requires: frozenset


def applicable(plans, payload):
    """Filter per send. A rejected exit must never become a whole-body plan."""
    # Two receive arms of one select may also share the same successor.
    count = sum(isinstance(key, ExitArm) for plan in plans for key in plan)
    for plan in plans:
        if not any(isinstance(key, ExitArm) for key in plan):
            yield plan
            continue
        result = {None: []}
        for key, ranges in plan.items():
            if isinstance(key, ExitArm):
                if not key.requires.issubset(payload.nils):
                    continue
                member, value = key.selector
                if member not in payload.proven:
                    continue
                # A shared post-loop location cannot carry conjunctive guards
                # for distinct reasons to leave. Match concrete labels only.
                if count > 1 and value[0] != 'group':
                    value = 'group', value
                key = member, value
            result.setdefault(key, []).extend(ranges)
        yield result


def collection_shape(uses, node, projected):
    """Require a finite collection, never a channel, iterator or unknown call."""
    n = unwrap(node)
    if not n or n.type not in ('identifier', 'selector_expression'):
        return
    if n.type == 'identifier' and (row := uses.local(text(n), n)):
        shape = projected.get((row.block, text(n)))
        if shape:
            return shape
    if ref := uses.operand(n):
        return ref.shape
    if n.type == 'selector_expression':
        target = uses.go.local_member(uses, field(n, 'operand'), text(field(n, 'field')))
        return uses.shapes.get(target)


def successor(uses, stmt, projected, depth=0):
    """Bound the immediate successor, without crossing a second event.

    A finite range can execute its body zero times. Its body therefore
    contributes possible locations only, under the same open dispatch.
    """
    if stmt.type != 'for_statement':
        return stmt.type in ('expression_statement', 'assignment_statement', 'short_var_declaration',
                             'var_declaration', 'inc_statement', 'dec_statement') and linear(walk(stmt))
    clause = first(stmt, 'range_clause')
    if not clause or depth >= 8 or clause in uses.go.channels.receives:
        return False
    shape = collection_shape(uses, field(clause, 'right'), projected)
    if not shape or shape[0] not in ('map', 'slice', 'array', 'string'):
        return False
    names = statements(field(clause, 'left'))
    if names and (any(n.type != 'identifier' for n in names) or not any(c.type == ':=' for c in clause.children)):
        return False
    if len(names) == 2 and len(shape) > 1:
        projected = {**projected, (stmt, text(names[1])): shape[1:]}
    body = statements(first(field(stmt, 'body'), 'statement_list'))
    return all(successor(uses, child, projected, depth+1) for child in body)


def straight(parts):
    """No other transfer, possibly blocking call or scheduling before the break."""
    return all(stmt.type in ('inc_statement', 'dec_statement', 'assignment_statement',
                             'var_declaration', 'short_var_declaration') and
               all(n.type not in ('call_expression', 'type_conversion_expression') for n in walk(stmt)) and
               linear(walk(stmt)) for stmt in parts)


class LoopExit(NamedTuple):
    loop: object
    label: str
    span: dict

    def leaves(self, actions):
        if not actions or actions[-1].type != 'break_statement' or not straight(actions[:-1]):
            return False
        jump = actions[-1]
        name = text(first(jump, 'label_name'))
        if name and name != self.label:
            return False
        parent = jump.parent
        while parent and parent != self.loop:
            # A bare break selects the innermost loop, switch or select.
            # Nested loops are deliberately outside this evidence even when
            # a label could jump over them.
            if parent.type in ('for_statement', 'func_literal') or not name and parent.type in (
                    'expression_switch_statement', 'type_switch_statement', 'select_statement'):
                return False
            parent = parent.parent
        return parent == self.loop

    def requires(self, uses, parts, branch, name):
        """Walk back to this delivery, retaining only proved field tests."""
        requires = set()
        while branch not in parts:
            block = branch.parent.parent
            if block.type != 'block' or block.parent.type != 'if_statement' or len(requires) >= 8:
                return
            before = statements(branch.parent)
            if not straight(before[:before.index(branch)]):
                return
            member = nil_test(uses, block.parent, block, name)
            if not member:
                return
            requires.add(member)
            branch = block.parent
        if straight(parts[:parts.index(branch)]):
            return frozenset(requires)


def loop_exit(uses, loop, tail, barriers):
    if not tail or uses.fn.has_error or not any(n.type == 'break_statement' for n in walk(loop)):
        return
    label = text(field(loop.parent, 'label')) if loop.parent.type == 'labeled_statement' else ''
    if label == '_' or label and sum(n.type == 'labeled_statement' and text(field(n, 'label')) == label
                                   for n in walk(uses.fn)) != 1:
        return
    if any(n.type == 'goto_statement' for n in walk(uses.fn)) or not successor(uses, tail[0], {}):
        return
    span = action_range(uses, tail[:1])
    if not intersects(barriers, (span['line'], span['column']), (span['end'], span['endColumn'])):
        return LoopExit(loop, label, span)
