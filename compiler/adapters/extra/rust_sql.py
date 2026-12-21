"""Local rusqlite handles. Emit execution sites for the shared SQLite linker.

No Rust builds or inferred crate dependencies. A statement is inert until it
is stepped. Losing a client or cursor must not turn a possible write into
an approved read, even when the initializer was a SELECT.
"""
from dataclasses import dataclass, replace
import json
import re

from rust_names import parts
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


class Rusqlite:
    def __init__(self, root, aliases, local, locate):
        self.aliases, self.local, self.locate = aliases, local, locate
        self.constants, self.changed, self.cache = {}, set(), {}
        self.args, self.consumed, self.functions = {}, set(), {}
        closures, borrows = {}, {}
        for node in walk(root):
            if node.type == 'const_item':
                key = scope(node), text(field(node, 'name'))
                self.constants[key] = field(node, 'value') if key not in self.constants else None
            if node.type == 'let_declaration' and not first(node, 'mutable_specifier'):
                var, value = field(node, 'pattern'), field(node, 'value')
                if value and var and var.type == 'identifier':
                    if value.type == 'closure_expression':
                        closures[var] = (value, [])
                    if value.type in ('scoped_identifier', 'generic_function', 'identifier'):
                        if path := self.function(value):
                            self.functions[var] = path
            if node.type == 'reference_expression' and first(node, 'mutable_specifier'):
                inner = field(node, 'value')
                if inner and inner.type == 'identifier' and (binding := self.binding(inner)):
                    holder = node.parent
                    var = field(holder, 'pattern') if holder.type == 'let_declaration' else None
                    if var and var.type == 'identifier':
                        borrows[var] = binding
                    elif holder.type == 'arguments':
                        self.changed.add(binding)
            if node.type in ('assignment_expression', 'compound_assignment_expr'):
                left = field(node, 'left')
                for ident in walk(left) if left else []:
                    if ident.type == 'identifier' and (binding := self.binding(ident)):
                        self.changed.add(binding)
            if node.type == 'identifier' and closures and (binding := self.binding(node)) in closures:
                closures[binding][1].append(node)
        for var in list(self.changed):
            while var in borrows and borrows[var] not in self.changed:
                var = borrows[var]
                self.changed.add(var)
        # Propagate only a closed, single call. A copied or escaped function
        # cannot use a convenient argument from one of several invocations.
        for closure, refs in closures.values():
            if len(refs) != 1:
                continue
            call = refs[0].parent
            if call.type != 'call_expression' or field(call, 'function') != refs[0]:
                continue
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
        row = self.local(text(node), node)
        return row[2] if row else None

    def path(self, node):
        if not node:
            return ()
        names = parts(node)
        if names and names[0] in self.aliases:
            return self.aliases[names[0]] + names[1:]
        return ()

    def function(self, node):
        if node and node.type == 'generic_function':
            node = field(node, 'function')
        if node and node.type == 'identifier':
            return self.functions.get(self.binding(node), ())
        path = self.path(node)
        return path if len(path) == 2 and path[0] in TYPES else ()

    def literal(self, node):
        for _ in range(32):
            if not node:
                return
            if node.type in WRAPPERS:
                node = field(node, 'value') or next(iter(children(node)), None)
            elif node.type == 'identifier':
                var = self.binding(node)
                if var in self.args:
                    node = self.args[var]
                elif var:
                    let = var.parent
                    if (var in self.changed or let.type != 'let_declaration' or
                            field(let, 'pattern') != var or first(let, 'mutable_specifier')):
                        return
                    node = field(let, 'value')
                else:
                    # const items, unlike variables, are visible before their declaration.
                    key, block = text(node), scope(node)
                    while block and (block, key) not in self.constants:
                        block = scope(block.parent)
                    node = self.constants.get((block, key))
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
                value = self.value(field(let, 'value'), depth+1)
                if value and var in self.changed:
                    return Handle(value.family, let)
                return value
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
        if not parent:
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
            if node in self.consumed or text(fn) in ('drop', 'std::mem::drop', 'core::mem::drop'):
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
