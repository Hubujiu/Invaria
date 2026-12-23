"""A standard sync.Once conditionally invokes a single callback, synchronously."""
from graph import cst_fingerprint
from package_flow import unwrap
from package_go_control import statements
from package_go_state import package_target
from syntax import field, text


def member(uses, node):
    base, name = field(node, 'operand'), text(field(node, 'field'))
    known = uses.selection(base, name)
    if known:
        return known[0] if known[1] else None
    return uses.go.local_member(uses, base, name)


def callback(uses, scope, arg):
    task = unwrap(arg)
    if not task:
        return
    if task in scope.closures:
        return scope.closures[task]
    if task.type == 'identifier':
        name = text(task)
        row = uses.local(name, task)
        if row:
            if scope.changed is not None and name not in scope.changed and not row.alternatives:
                return (row.value or {}).get('symbol')
            return
        if name in uses.hidden:
            return
    elif task.type == 'selector_expression':
        if target := member(uses, task):
            return target
        if uses.bound_root(task, task):
            return
    else:
        return
    binding = uses.binding(text(task))
    if binding and binding.get('static'):
        return binding['target']


class Once:
    def __init__(self):
        self.declarations = set()
        self.calls = []
        self.blocks = set()
        self.ambiguous = set()
        self.consumed = set()

    def remember(self, key, typ, imports, hidden=(), uses=None):
        # Use the declaring file's import scope. A different use site can
        # bind the very same spelling to an unrelated package.
        if typ.type == 'pointer_type':
            typ = typ.named_children[-1]
        if typ.type != 'qualified_type' or text(field(typ, 'name')) != 'Once':
            return
        alias = text(field(typ, 'package'))
        if imports.get(alias) == 'sync' and alias not in hidden and '.' not in imports and \
                (id(imports), alias) not in self.ambiguous and not (uses and uses.local(alias, typ)):
            self.declarations.add(key)

    def global_slot(self, key, typ, value, imports):
        address = value and value.type == 'unary_expression' and text(field(value, 'operator')) == '&'
        if address:
            value = unwrap(field(value, 'operand'))
        if not typ and value and value.type == 'composite_literal':
            typ = field(value, 'type')
        if typ and (typ.type == 'qualified_type' or typ.type == 'pointer_type' and address):
            self.remember(key, typ, imports)

    def local_slot(self, key, typ, node, value, uses):
        if typ.type == 'pointer_type' and node.type != 'parameter_declaration':
            if not value or value.type != 'unary_expression' or text(field(value, 'operator')) != '&':
                return
        if not field(node, 'type') and value and value.type == 'call_expression':
            if text(field(value, 'function')) != 'new' or len(statements(field(value, 'arguments'))) != 1:
                return
        self.remember(key, typ, uses.imports, uses.hidden, uses)

    def guard(self, uses, expr):
        base = unwrap(expr)
        if not base:
            return
        if base.type == 'identifier' and (row := uses.local(text(base), base)):
            return row.block, text(base)
        if base.type == 'selector_expression':
            if target := member(uses, base):
                return target
        return package_target(uses, base)

    def observe(self, uses, scope, flow, node, obj, at):
        if not obj or uses.fn.has_error or node.parent.type in ('go_statement', 'defer_statement'):
            return
        guard = self.guard(uses, obj)
        args = statements(field(node, 'arguments'))
        if guard not in self.declarations or len(args) != 1:
            return
        if isinstance(guard, str):
            uses.g.depend(uses.caller, guard)
            uses.g.ref(at, uses.caller, guard, 'unknown', 'Do')
        flow.arguments(at, args, {})
        target = callback(uses, scope, args[0])
        if node.parent.type == 'expression_statement':
            # A second call on the same gate in this block cannot borrow
            # the first callback's eligibility. Leave it open.
            key = guard, text(unwrap(obj)), node.parent.parent
            if key in self.blocks:
                target = None
            self.blocks.add(key)
        site = {**at, 'from': uses.caller, 'expressionHash': cst_fingerprint(node)}
        self.calls.append((site, target))
        return True

    def pending(self, g, scopes):
        for site, target in self.calls:
            scope = scopes.get(target)
            if not scope or field(scope.fn, 'result') or field(scope.fn, 'type_parameters') or \
                    statements(field(scope.fn, 'parameters')):
                yield site, None
                continue
            g.depend(site['from'], target)
            # Delivery can reach the body of a receiving loop even when
            # the callback has no startup operation before that wait.
            self.consumed.add(scope.fn)
            yield site, target
