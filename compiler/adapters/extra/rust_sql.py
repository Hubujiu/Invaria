"""Local rusqlite handles. Emit execution sites for the shared SQLite linker.

No Rust builds or inferred crate dependencies. A statement is inert until it
is stepped. Losing a client or cursor must not turn a possible write into
an approved read, even when the initializer was a SELECT.
"""
from dataclasses import dataclass, replace
import json
import re

from rust_names import ident, parts
from sql_hints import children
from syntax import field, first, text, walk

CONNECTION = {'execute', 'execute_batch', 'query_row', 'query_one', 'query_row_and_then'}
STATEMENT = {'execute', 'raw_execute', 'insert', 'exists', 'query_row', 'query_one'}
PREPARE = {'prepare', 'prepare_cached', 'prepare_with_flags'}
TRANSACTION = {'transaction', 'transaction_with_behavior', 'unchecked_transaction',
               'savepoint', 'savepoint_with_name'}
ROWS = {'query', 'query_map', 'query_and_then', 'raw_query'}
STEP = {'next', 'collect', 'count', 'last', 'for_each', 'try_for_each', 'fold', 'try_fold',
        'find', 'any', 'all', 'position', 'nth'}
PASSIVE = {
    'connection': {'changes', 'total_changes', 'last_insert_rowid', 'is_autocommit',
                   'close', 'is_busy', 'path', 'commit', 'rollback', 'finish', 'set_drop_behavior'},
    'statement': {'raw_bind_parameter', 'clear_bindings', 'parameter_index', 'parameter_count',
                  'column_count', 'column_name', 'column_names', 'readonly', 'finalize', 'expanded_sql'},
    'rows': set(),
}
TYPES = {'Connection': 'connection', 'Transaction': 'connection', 'Savepoint': 'connection',
         'Statement': 'statement', 'CachedStatement': 'statement', 'Rows': 'rows', 'MappedRows': 'rows'}
UNWRAP = {'unwrap', 'expect'}
WRAPPERS = {'reference_expression', 'parenthesized_expression', 'try_expression'}
SCOPES = {'block', 'source_file', 'declaration_list'}


@dataclass(frozen=True)
class Handle:
    family: str
    origin: object
    database: str | None = None
    sql: str | None = None


def call_parts(node):
    fn = field(node, 'function')
    if fn and fn.type == 'generic_function':
        fn = field(fn, 'function')
    args = children(field(node, 'arguments'))
    return fn, args


def scope(node):
    while node and node.type not in SCOPES:
        node = node.parent
    return node


def callable_value(node):
    """Identify a local function value through parentheses or a borrow."""
    while node and (node.type in ('reference_expression', 'parenthesized_expression') or
                    node.type == 'unary_expression' and node.children[0].type == '*'):
        node = field(node, 'value') or next(iter(children(node)), None)
    return node


def components(pattern, value):
    """Match literal product shapes only. Wildcards still consume a position."""
    stack = [(pattern, value)]
    while stack:
        p, v = stack.pop()
        if p.type == 'identifier':
            yield p, v
        elif p.type in ('mut_pattern', 'ref_pattern'):
            inner = next((n for n in children(p) if n.type != 'mutable_specifier'), None)
            if inner:
                stack.append((inner, v))
        elif ((p.type == 'tuple_pattern' and v.type == 'tuple_expression') or
              (p.type == 'slice_pattern' and v.type == 'array_expression' and not field(v, 'length'))):
            slots = [n for n in p.children if n.type == '_' or n.is_named and 'comment' not in n.type]
            values = children(v)
            rest = [i for i, item in enumerate(slots) if item.type == 'remaining_field_pattern']
            if len(rest) == 1 and len(slots)-1 <= len(values):
                i = rest[0]
                slots[i:i+1] = [slots[i]] * (len(values) - len(slots) + 1)
            if len(slots) == len(values) and len(rest) <= 1:
                stack.extend(zip(slots, values))


class Rusqlite:
    def __init__(self, root, aliases, local, locate, shadows):
        self.aliases, self.local, self.locate = aliases, local, locate
        self.concat = 'concat' not in shadows
        self.constants, self.changed, self.cache = {}, set(), {}
        self.args, self.consumed = {}, set()
        self.updates, self.borrowed, self.types = {}, set(), {}
        for node in walk(root):
            if node.type == 'type_item' and not field(node, 'type_parameters'):
                key = scope(node), ident(field(node, 'name'))
                self.types[key] = field(node, 'type') if key not in self.types else None
        closures, forwarded, borrows, destructured, immediate = {}, set(), {}, [], []
        for node in walk(root):
            if node.type == 'const_item':
                key = scope(node), ident(field(node, 'name'))
                self.constants[key] = field(node, 'value') if key not in self.constants else None
            if node.type == 'let_declaration' and not first(node, 'mutable_specifier'):
                var, value = field(node, 'pattern'), field(node, 'value')
                if value and var and var.type == 'identifier':
                    inner = callable_value(value)
                    if inner and inner.type == 'closure_expression':
                        closures[var] = (inner, [])
                    elif inner and inner.type == 'identifier' and (source := self.binding(inner)) in closures:
                        closures[var] = closures[source]
                        forwarded.add(inner)
                    elif inner and inner.type == 'identifier' and (source := self.binding(inner)) in borrows:
                        borrows[var] = source
                elif value and var and not field(node, 'alternative'):
                    destructured.extend(components(var, value))
            if node.type == 'call_expression':
                fn = callable_value(field(node, 'function'))
                if fn and fn.type == 'closure_expression':
                    immediate.append((fn, node))
            if node.type == 'reference_expression' and first(node, 'mutable_specifier'):
                inner = callable_value(field(node, 'value'))
                if inner and inner.type == 'identifier' and (binding := self.binding(inner)):
                    self.borrowed.add(binding)
                    holder = node.parent
                    var = field(holder, 'pattern') if holder.type == 'let_declaration' else None
                    if var and var.type == 'identifier':
                        borrows[var] = binding
                    else:
                        self.changed.add(binding)
                        self.updates.setdefault(binding, []).append(None)
            # A mutable binding may be reassigned by an unexpanded macro.
            # Do not reuse its initializer as proof that a later query is safe.
            if node.type == 'identifier' and node.parent.type == 'token_tree':
                parent = node.parent
                while parent.type == 'token_tree':
                    parent = parent.parent
                if parent.type == 'macro_invocation' and ident(field(parent, 'macro')) == 'stringify':
                    continue
                var = self.binding(node)
                if var and (first(var.parent, 'mutable_specifier') or var in borrows):
                    self.changed.add(var)
                    self.updates.setdefault(var, []).append(None)
            if node.type in ('assignment_expression', 'compound_assignment_expr'):
                left = field(node, 'left')
                for name in walk(left) if left else []:
                    if name.type == 'identifier' and (binding := self.binding(name)):
                        self.changed.add(binding)
                        direct = (name == left and node.type == 'assignment_expression' and
                                  node.parent.type == 'expression_statement' and node.parent.parent == scope(binding))
                        self.updates.setdefault(binding, []).append(node if direct else None)
            if (node.type == 'identifier' and closures and node not in forwarded and
                    (binding := self.binding(node)) in closures):
                closures[binding][1].append(node)
        propagated = set()
        for var in list(self.changed):
            while var in borrows and var not in propagated:
                propagated.add(var)
                var = borrows[var]
                self.changed.add(var)
                self.updates.setdefault(var, []).append(None)
        for name, value in destructured:
            if name not in self.changed:
                self.args[name] = value
                self.consumed.add(value)
        # Propagate only a closed, single call. A copied or escaped function
        # cannot use a convenient argument from one of several invocations.
        for closure, refs in {c: r for c, r in closures.values()}.items():
            if len(refs) != 1:
                continue
            ref = refs[0]
            while ref.parent.type in ('reference_expression', 'parenthesized_expression', 'unary_expression'):
                ref = ref.parent
            call = ref.parent
            if call.type == 'call_expression' and callable_value(field(call, 'function')) == refs[0]:
                immediate.append((closure, call))
        for closure, call in immediate:
            args = children(field(call, 'arguments'))
            params = children(field(closure, 'parameters'))
            if len(args) != len(params):
                continue
            for arg, param in zip(args, params):
                name = field(param, 'pattern') or param
                if name.type == 'identifier' and name not in self.changed:
                    self.args[name] = arg
                    self.consumed.add(arg)

    def binding(self, node):
        row = self.local(ident(node), node)
        return row[2] if row else None

    def initializer(self, var, use):
        """Follow direct replacements only in a single straight-line block."""
        let = var.parent
        if let.type != 'let_declaration' or field(let, 'pattern') != var:
            return
        value = field(let, 'value')
        if var not in self.changed:
            return value
        events = self.updates.get(var)
        if not events or len(events) > 32 or None in events or scope(use) != scope(let):
            return
        at = use
        while at != let.parent:
            if not at or at.type in ('closure_expression', 'async_block', 'function_item'):
                return
            at = at.parent
        for assignment in events:
            if assignment.end_byte > use.start_byte:
                break
            value = field(assignment, 'right')
        return value

    def path(self, node):
        if not node:
            return ()
        names = parts(node)
        # A concrete local type alias can be used before its declaration.
        # Limit following to simple, non-generic type paths.
        for _ in range(16):
            if not names:
                break
            block = scope(node)
            while block and (block, names[0]) not in self.types:
                block = scope(block.parent)
            if not block:
                if names[0] in self.aliases:
                    return self.aliases[names[0]] + names[1:]
                break
            node = self.types[block, names[0]]
            if not node or node.type not in ('type_identifier', 'scoped_type_identifier'):
                break
            names = parts(node) + names[1:]
        return ()

    def function(self, node):
        for _ in range(32):
            node = callable_value(node)
            if node and node.type == 'generic_function':
                node = field(node, 'function')
            if node and node.type == 'identifier':
                var = self.binding(node)
                if not var or var in self.borrowed:
                    return ()
                node = self.args[var] if var in self.args else self.initializer(var, node)
                continue
            if node and node.type == 'scoped_identifier':
                path = self.path(node)
                if len(path) == 2 and path[0] in TYPES:
                    return path
            break
        return ()

    def literal(self, node):
        for _ in range(32):
            if not node:
                return
            if node.type in WRAPPERS:
                node = field(node, 'value') or next(iter(children(node)), None)
            elif node.type == 'identifier':
                key, block = ident(node), scope(node)
                row = self.local(key, node)
                var = row[2] if row else None
                # An item in an inner block shadows an outer variable even
                # when the item is declared after this use.
                while block and (not row or block.start_byte >= row[0]):
                    if (block, key) in self.constants:
                        break
                    block = scope(block.parent)
                if block and (not row or block.start_byte >= row[0]):
                    node = self.constants[block, key]
                elif var in self.borrowed:
                    return
                elif var in self.args:
                    node = self.args[var]
                elif var:
                    node = self.initializer(var, node)
                else:
                    return
            elif node.type == 'macro_invocation' and self.concat and text(field(node, 'macro')) == 'concat':
                args = children(first(node, 'token_tree'))
                if not args or any(arg.type not in ('string_literal','raw_string_literal') for arg in args):
                    return
                values = [self.literal(arg) for arg in args]
                return ''.join(values) if None not in values else None
            elif node.type == 'raw_string_literal' and text(node).startswith('r'):
                raw = text(node)
                size = raw.find('"')
                if size > 0:
                    return raw[size+1:-size]
                return
            elif node.type == 'string_literal' and text(node).startswith('"'):
                try:
                    return json.loads(text(node))
                except ValueError:
                    return  # no evaluation of interpolations or Rust-only escapes
            else:
                return

    def typed(self, var):
        param = var if var.type == 'parameter' else var.parent
        if param.type != 'parameter':
            return
        ty = field(param, 'type')
        while ty and ty.type in ('reference_type', 'generic_type'):
            ty = field(ty, 'type')
        path = self.path(ty)
        if len(path) == 1 and path[0] in TYPES:
            return Handle(TYPES[path[0]], param)

    def method(self, node, depth=0):
        fn, args = call_parts(node)
        if fn and fn.type == 'field_expression':
            base = self.value(field(fn, 'value'), depth+1)
            name = text(field(fn, 'field')).removeprefix('r#')
            if base:
                return base, name, args
        elif path := self.function(fn):
            cls, name = path
            if cls == 'Connection' and name in ('open', 'open_with_flags', 'open_in_memory',
                                                'open_in_memory_with_flags', 'open_with_flags_and_vfs'):
                return Handle('connection', node), name, args
            base = self.value(args[0], depth+1) if args else None
            return base or Handle(TYPES[cls], node), name, args[1:]

    def value(self, node, depth=0):
        if not node or depth > 48:
            return
        if node not in self.cache:
            self.cache[node] = None
            self.cache[node] = self.resolve(node, depth)
        return self.cache[node]

    def resolve(self, node, depth):
        if node.type in WRAPPERS:
            inner = field(node, 'value') or next(iter(children(node)), None)
            return self.value(inner, depth+1)
        if node.type == 'identifier':
            var = self.binding(node)
            if not var:
                return
            if var in self.args:
                return self.value(self.args[var], depth+1) or self.typed(var)
            let = var.parent
            if let.type == 'let_declaration' and field(let, 'pattern') == var:
                source = self.initializer(var, node)
                if source:
                    resolved = self.value(source, depth+1)
                    if resolved or var not in self.changed:
                        return resolved
                # An unrecognized replacement still has the original Rust
                # handle type. Do not preserve the old database or query.
                value = self.value(field(let, 'value'), depth+1)
                if value:
                    return Handle(value.family, let)
                return
            return self.typed(var)
        if node.type != 'call_expression' or not (op := self.method(node, depth)):
            return
        base, name, args = op
        if name in UNWRAP:
            return base
        if name.startswith('open') and base.origin == node:
            db = self.literal(args[0]) if args and name in ('open', 'open_with_flags') else None
            # A distinct anonymous or dynamically selected database has no
            # proven identity in the shared file-based SQLite domain.
            if db and re.fullmatch(r'[\w-]+\.(?:db|sqlite|sqlite3)', db, re.ASCII):
                return replace(base, database=db)
            return base
        if base.family == 'connection':
            if name in TRANSACTION:
                return base
            if name in PREPARE:
                return Handle('statement', node, base.database, self.literal(args[0]) if args else None)
        if base.family == 'statement' and name in ROWS:
            return replace(base, family='rows')
        if base.family == 'rows' and name in ('map', 'filter', 'enumerate', 'by_ref', 'inspect', 'fuse'):
            return base

    def site(self, node):
        # An execution chained below a prepare must lead to the line that
        # actually steps the statement, even when its receiver spans lines.
        if node.type == 'call_expression':
            fn, _ = call_parts(node)
            if fn and fn.type == 'field_expression':
                method = field(fn, 'field')
                if method and method.start_point.row != node.start_point.row:
                    return self.locate(method)
        return self.locate(node)

    def emit(self, graph, caller, node, base, detail, sql=None, multi=False):
        site = self.site(node)
        origin = self.site(base.origin)
        site.setdefault('proof', dict(kind='framework', detail='rusqlite · ' + detail,
                                      origin={k: origin[k] for k in ('file', 'line', 'column', 'end')}))
        body = dict(database=base.database, sql=sql, multi=multi) if base.database and sql else dict(unbound=True)
        graph.data.setdefault('queries', [])
        graph.add('queries', site, **{'from': caller or site['file']+'#<module>'}, **body)

    def escapes(self, node):
        while node.parent and node.parent.type in WRAPPERS:
            node = node.parent
        parent = node.parent
        if not parent or node in self.consumed:
            return False
        if parent.type == 'let_declaration':
            return field(parent, 'pattern').type not in ('identifier', '_') or bool(field(parent, 'alternative'))
        if parent.type == 'field_expression':
            fn = parent.parent
            if fn.type == 'generic_function':
                fn = fn.parent
            return fn.type != 'call_expression'
        if parent.type == 'arguments' and parent.parent.type == 'call_expression':
            fn, args = call_parts(parent.parent)
            if text(fn) in ('drop', 'std::mem::drop', 'core::mem::drop'):
                return False
            if self.function(fn) and args and node == args[0]:
                return False
        if parent.type == 'assignment_expression':
            dest = field(parent, 'left')
            if dest and dest.type == 'identifier' and self.value(dest):
                return False  # changed binding is already opaque at every use
        return parent.type not in ('expression_statement', 'for_expression')

    def inspect(self, graph, node, caller):
        if node.type == 'for_expression':
            source = field(node, 'value')
            base = self.value(source)
            if base and base.family == 'rows':
                self.emit(graph, caller, node, base, 'for', base.sql)
            return
        if node.type not in ('call_expression', 'identifier'):
            return
        value = self.value(node)
        if value and self.escapes(node):
            self.emit(graph, caller, node, value, value.family + ' escapes')
        if node.type != 'call_expression' or not (op := self.method(node)):
            return
        base, name, args = op
        if value or name in PASSIVE[base.family]:
            return True
        sql = None
        if base.family == 'connection' and name in CONNECTION and args:
            sql = self.literal(args[0])
        elif ((base.family == 'statement' and name in STATEMENT) or
              (base.family == 'rows' and name in STEP)):
            sql = base.sql
        # An unknown method or incomplete binding is positive evidence of
        # uncertainty only in snapshots with SQLite tables.
        self.emit(graph, caller, node, base, base.family + '.' + name, sql, name == 'execute_batch')
        return True
