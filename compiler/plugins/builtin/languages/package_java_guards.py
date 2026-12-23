"""One-hop branch reachability for open Java calls with literal booleans."""
from package_flow import unwrap
from package_go import arguments
from package_scopes import LITERALS, LOCAL_TYPES, possible_rebindings
from syntax import field, text


def condition(node, values, blocked, used, depth=0):
    """Evaluate only built-in boolean syntax. Unknown operands stay open."""
    n = unwrap(node)
    if not n or depth > 32:
        return None
    if n.type == 'identifier':
        if text(n) in values:
            used.add(text(n))
            return values[text(n)]
        return None
    if n.type in ('true', 'false'):
        return n.type == 'true'
    op = text(field(n, 'operator'))
    if n.type == 'unary_expression' and op == '!':
        value = condition(field(n, 'operand'), values, blocked, used, depth+1)
        return None if value is None else not value
    if n.type != 'binary_expression' or op not in ('&&', '||', '==', '!='):
        return None
    left = condition(field(n, 'left'), values, blocked, used, depth+1)
    right = field(n, 'right')
    if op == '&&' and left is False or op == '||' and left is True:
        blocked.append((right.start_byte, right.end_byte))
        return left
    other = condition(right, values, blocked, used, depth+1)
    if op == '&&':
        return False if other is False else other if left is True else None
    if op == '||':
        return True if other is True else other if left is False else None
    if left is not None and other is not None:
        return (left == other) == (op == '==')


def ranges(g, file, body, values):
    blocked = []
    stack = [body]
    while stack:
        n = stack.pop()
        if n.type in LOCAL_TYPES or n.type in LITERALS or n.type == 'class_body':
            continue
        if n.type in ('if_statement', 'ternary_expression'):
            used, skipped = set(), []
            value = condition(field(n, 'condition'), values, skipped, used)
            if used:
                blocked.extend(skipped)
            if used and value is not None:
                excluded = field(n, 'alternative' if value else 'consequence')
                if excluded:
                    blocked.append((excluded.start_byte, excluded.end_byte))
        stack.extend(n.named_children)
    if not blocked:
        return
    # Dispatch windows are half-open UTF-16 spans. Keep all effects before
    # and after a branch, including evaluation of its condition.
    start, spans = body.start_byte, []
    for left, right in sorted(blocked) + [(body.end_byte, body.end_byte)]:
        if start < left:
            begin, end = g.loc(file, start), g.loc(file, left)
            spans.append({**begin, 'end': end['line'], 'endColumn': end['column']})
        start = max(start, right)
    if len(spans) <= 16:
        return spans


class BooleanWindows:
    def __init__(self, functions):
        self.bodies = {target: fn for target, (fn, _, _) in functions.items()
                       if fn.type == 'method_declaration' and not fn.has_error}
        self.parameters = {}
        self.windows = {}

    def proof(self, g, caller, target, n):
        fn = self.bodies.get(target)
        args = [unwrap(x) for x in arguments(n)]
        if not fn or not any(a and a.type in ('true', 'false') for a in args):
            return
        body = field(fn, 'body')
        if target not in self.parameters:
            changed = possible_rebindings(body, True)
            params = [p for p in field(fn, 'parameters').named_children if 'comment' not in p.type]
            self.parameters[target] = {
                i: text(field(p, 'name')) for i, p in enumerate(params)
                if p.type == 'formal_parameter' and text(field(p, 'type')) == 'boolean'
                and not field(p, 'dimensions') and changed is not None and text(field(p, 'name')) not in changed
            }
        values = {name: args[i].type == 'true' for i, name in self.parameters[target].items()
                  if i < len(args) and args[i] and args[i].type in ('true', 'false')}
        if not values:
            return
        sym = g.ids[target]
        key = (target, tuple(values.items()))
        if key not in self.windows:
            self.windows[key] = ranges(g, sym['file'], body, values)
        if spans := self.windows[key]:
            g.depend(caller, target)
            candidate = {k: sym[k] for k in ('file', 'line', 'column', 'end', 'name')}
            return dict(candidates=[candidate], dispatchWindows=[dict(target=target, ranges=spans)])
