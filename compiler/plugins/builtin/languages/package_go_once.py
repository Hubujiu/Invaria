"""A standard sync.Once conditionally invokes a single callback, synchronously."""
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
        self.offsets = {}
        self.pointers = set()
        self.unavailable = set()
        self.initializers = {}
        self.replaced = set()

    def remember(self, key, typ, imports, hidden=(), uses=None):
        # Use the declaring file's import scope. A different use site can
        # bind the very same spelling to an unrelated package.
        pointer = typ.type == 'pointer_type'
        if pointer:
            typ = typ.named_children[-1]
        if typ.type != 'qualified_type' or text(field(typ, 'name')) != 'Once':
            return
        alias = text(field(typ, 'package'))
        if imports.get(alias) == 'sync' and alias not in hidden and '.' not in imports and \
                (id(imports), alias) not in self.ambiguous and not (uses and uses.local(alias, typ)):
            self.declarations.add(key)
            if pointer:
                self.pointers.add(key)

    def global_slot(self, key, typ, value, imports):
        address = value and value.type == 'unary_expression' and text(field(value, 'operator')) == '&'
        if address:
            value = unwrap(field(value, 'operand'))
        if not typ and value and value.type == 'composite_literal':
            typ = field(value, 'type')
        if typ and typ.type in ('qualified_type', 'pointer_type'):
            self.remember(key, typ, imports)
            if address and key in self.declarations:
                self.pointers.add(key)
            if key in self.pointers and not address:
                self.unavailable.add(key)

    def local_slot(self, key, typ, node, value, uses):
        if not field(node, 'type') and value and value.type == 'call_expression':
            if text(field(value, 'function')) != 'new' or len(statements(field(value, 'arguments'))) != 1:
                return
        self.remember(key, typ, uses.imports, uses.hidden, uses)
        if key not in self.declarations:
            return
        self.offsets[key] = 0 if node.type == 'parameter_declaration' else node.end_byte
        if key in self.pointers and node.type != 'parameter_declaration' and not (
                value and value.type == 'unary_expression' and text(field(value, 'operator')) == '&'):
            self.unavailable.add(key)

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

    def available(self, uses, guard, base):
        if guard in self.unavailable or (uses.caller, guard) in self.replaced:
            return False
        if guard in self.offsets:
            return uses.local(text(base), base).offset == self.offsets[guard]
        if guard in self.pointers and base.type == 'selector_expression':
            root = unwrap(field(base, 'operand'))
            row = root and uses.local(text(root), root)
            if row and row.offset:
                # A freshly allocated container can still have a nil gate.
                body = self.initializers.get((row.block, text(root), row.offset))
                for entry in statements(body):
                    if entry.type == 'keyed_element' and text(unwrap(field(entry, 'key'))) == text(field(base, 'field')):
                        value = unwrap(field(entry, 'value'))
                        return value and value.type == 'unary_expression' and text(field(value, 'operator')) == '&'
                return False
        return True

    def observe(self, uses, scope, node, obj, at):
        if not obj or uses.fn.has_error or node.parent.type in ('go_statement', 'defer_statement'):
            return
        guard = self.guard(uses, obj)
        args = statements(field(node, 'arguments'))
        if guard not in self.declarations or len(args) != 1:
            return
        if isinstance(guard, str):
            uses.g.depend(uses.caller, guard)
            uses.g.ref(at, uses.caller, guard, 'unknown', 'Do')
        arg = args[0]
        target = callback(uses, scope, arg) if self.available(uses, guard, unwrap(obj)) else None
        if node.parent.type == 'expression_statement':
            # A second call on the same gate in this block cannot borrow
            # the first callback's eligibility. Leave it open.
            key = guard, text(unwrap(obj)), node.parent.parent
            if key in self.blocks:
                target = None
            self.blocks.add(key)
        site = {**at, 'from': uses.caller, 'kind': 'argument', 'index': 0, 'expression': text(arg)[:360],
                'callback': dict(method='Do', receiver=dict(protocol='sync.Once'),
                                 argumentSite=uses.g.loc(uses.file, arg.start_byte, arg.end_byte))}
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

    def publish(self, g, callbacks, stops):
        for site, target in callbacks:
            if target and (target not in stops or stops[target]):
                site['value'] = dict(symbol=target)
                if target in stops:
                    site['callback']['ranges'] = stops[target]
            else:
                # No callable or no operation before the first suspension.
                # This input remains open without authorizing a whole body.
                site['value'] = dict(unknown=True)
            g.data.setdefault('flow', []).append(site)
