"""Go package variables and the lifetime of copies of a package map header."""
from collections import defaultdict

from package_flow import unwrap
from syntax import field, text


def expression(n):
    while n.parent.type == 'parenthesized_expression':
        n = n.parent
    return n


def package_target(uses, n):
    """Resolve a declaration, never a local's remembered initializer."""
    if not n:
        return
    if n.type == 'identifier':
        name = root = text(n)
    elif n.type == 'selector_expression':
        root = text(field(n, 'operand'))
        if root not in uses.imports:
            return
        name = root + '.' + text(field(n, 'field'))
    else:
        return
    if uses.local(root, n):
        return
    ref = uses.binding(name)
    if ref and uses.g.ids[ref['target']]['kind'] == 'state':
        return ref['target']


def intervenes(event, declaration, operation):
    if event.end_byte > declaration.start_byte and event.start_byte < operation.end_byte:
        return True
    # A pointer to the package slot can outlive the expression that took it.
    if event.type == 'unary_expression' and event.start_byte < operation.end_byte:
        return True
    # A later change in the same loop can precede the next iteration.
    # A goroutine started before the copy can still run afterwards.
    parent = event.parent
    while parent and parent.type not in ('function_declaration', 'method_declaration', 'func_literal'):
        if parent.type == 'for_statement' and declaration.start_byte < parent.start_byte <= operation.start_byte < parent.end_byte:
            return True
        if parent.type == 'go_statement' and parent.start_byte < operation.end_byte:
            return True
        parent = parent.parent
    return False


class PackageState:
    def __init__(self):
        self.aliases = {}
        self.scalars = set()
        self.mutable = set()
        self.changes = defaultdict(list)
        self.calls = defaultdict(list)
        self.pending = defaultdict(list)

    def declare(self, uses, block, name, declaration, value):
        key = block, name
        prior = uses.local(name, declaration)
        if prior and prior.block == block:
            # A short declaration may reuse a local in the very same block.
            self.mutable.add(key)
        symbol = package_target(uses, unwrap(value))
        if symbol and uses.families.get(symbol) == 'map':
            self.aliases[key] = symbol, declaration

    def access(self, uses, n, at):
        base = expression(n)
        parent = base.parent
        if parent.type == 'expression_list':
            base, parent = parent, parent.parent
        # Evaluating a scalar input reads the slot even when a later send
        # blocks. A pointer, collection or unknown alias still needs review.
        if parent.type == 'argument_list' or parent.type == 'send_statement' and field(parent, 'value') == base or \
                parent.type == 'index_expression' and field(parent, 'index') == base:
            symbol = package_target(uses, n)
            if symbol not in self.scalars:
                return
            if parent.type == 'argument_list':
                fn = unwrap(field(parent.parent, 'function'))
                if not fn or '.' in uses.imports or fn.type == 'selector_expression' and \
                        uses.imports.get(text(field(fn, 'operand'))) in ('unsafe', 'reflect'):
                    return
            uses.g.depend(uses.caller, symbol)
            uses.g.ref(dict(at, contract=dict(basis='field', role='receiver')), uses.caller, symbol, 'read', '.')
            return True
        if parent.type == 'assignment_statement' and field(parent, 'left') == base:
            operator = text(field(parent, 'operator'))
        elif parent.type in ('range_clause', 'receive_statement') and field(parent, 'left') == base and \
                any(c.type == '=' for c in parent.children):
            operator = '='
        elif parent.type in ('inc_statement', 'dec_statement'):
            operator = '++' if parent.type == 'inc_statement' else '--'
        elif parent.type == 'unary_expression' and text(field(parent, 'operator')) == '&':
            operator = '&'
        elif parent.type in ('return_statement', 'binary_expression') or \
                parent.type == 'short_var_declaration' and field(parent, 'right') == base or \
                parent.type == 'var_spec' and field(parent, 'value') == base or \
                parent.type == 'assignment_statement' and field(parent, 'right') == base:
            operator = None
        else:
            return
        if n.type == 'identifier' and (row := uses.local(text(n), n)):
            if operator and (row.block, text(n)) in self.aliases:
                self.mutable.add((row.block, text(n)))
            return
        symbol = package_target(uses, n)
        if not symbol:
            return
        if uses.families.get(symbol) == 'file':
            # Moving the descriptor does not transfer bytes. A replacement
            # still changes the evidence for consumers of this slot.
            uses.g.depend(uses.caller, symbol)
            if operator:
                uses.g.depend(symbol, uses.caller)
            return
        if parent.type in ('short_var_declaration', 'var_spec') and uses.families.get(symbol) not in ('string', 'value'):
            return  # A retained map or slice alias is not an entry read.
        if operator and uses.families.get(symbol) == 'map':
            self.changes[uses.caller].append((parent, symbol))
        if operator == '&':
            uses.g.ref(at, uses.caller, symbol, 'unknown', '&')
        else:
            if operator and operator != '=':
                at = dict(at, previous=at)
            uses.g.ref(dict(at, contract=dict(basis='field', role='receiver')), uses.caller, symbol,
                       'write' if operator else 'read', operator or '.')

    def indexed(self, uses, n, ref, operation, op):
        """A single subscript of a direct local copy may retain the exact map."""
        if n.type != 'identifier' or ref.alternatives:
            return
        name = text(n)
        row = uses.local(name, n)
        if not row or row.block.start_byte < uses.fn.start_byte:
            return
        key = row.block, name
        alias = self.aliases.get(key)
        if alias and ref.value.get('symbol') == alias[0]:
            self.pending[alias[0]].append((key, uses.caller, alias[1], operation, op))

    def seal(self):
        """Distinguish calls that can replace this map from unrelated helpers."""
        if not self.pending:
            return
        incoming, writers, addresses = defaultdict(set), defaultdict(set), defaultdict(set)
        for owner, calls in self.calls.items():
            for _, target in calls:
                incoming[target].add(owner)
        for owner, changes in self.changes.items():
            for node, target in changes:
                writers[target].add(owner)
                if node.type == 'unary_expression':
                    addresses[target].add(owner)

        def upstream(roots):
            seen, pending = set(roots), list(roots)
            for owner in pending:
                for caller in incoming.get(owner, ()):
                    if caller not in seen:
                        seen.add(caller)
                        pending.append(caller)
            return seen

        # Unknown dispatch can replace a package variable. A known call
        # requires a path to a write or to another unknown dispatch.
        unknown = upstream([None])
        for symbol, operations in self.pending.items():
            replaces = upstream(writers[symbol])
            exposes = upstream(addresses[symbol])
            for key, caller, decl, operation, op in operations:
                if key in self.mutable:
                    continue
                if any(target == symbol and intervenes(node, decl, operation)
                       for node, target in self.changes.get(caller, ())):
                    continue
                # An escaped address can be used after the copy. A deferred
                # call runs on return, but its arguments are evaluated now.
                if any(node.parent.type != 'defer_statement' and
                       (target in exposes and node.start_byte < operation.end_byte or
                        (target in replaces or target in unknown) and intervenes(node, decl, operation))
                       for node, target in self.calls.get(caller, ())):
                    continue
                op['certainty'] = 'direct'
