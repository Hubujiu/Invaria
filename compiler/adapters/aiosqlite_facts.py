"""Track aiosqlite activation with the same local binding rules as Python calls."""

import ast
from dataclasses import dataclass
import re

from facts_python import dotted
from python_bindings import DeferredCalls, assigned, counts, unconditional


EXECUTE = {'execute', 'executemany', 'executescript'}
HELPERS = {'execute_insert', 'execute_fetchall'}


@dataclass(frozen=True)
class Handle:
    db: str
    kind: str
    opened: ast.Call
    binding: ast.Name
    limit: tuple[int, int]


class AsyncSQLite:
    def __init__(self, sqlite):
        self.sqlite = sqlite
        self.parents = sqlite.parents
        self.handles = {}
        self.bound = set()
        self.reads = DeferredCalls({})

    def position(self, node):
        return {k: v for k, v in self.sqlite.at(self.sqlite.src, node).items() if k != 'proof'}

    def problem(self, n, message):
        self.sqlite.graph['problems'].append(
            dict(
                **self.position(n),
                message='aiosqlite: ' + message,
                proof=dict(kind='framework', detail='aiosqlite'),
            )
        )

    def handle(self, scope, n):
        if not isinstance(n, ast.Name):
            return
        h = self.handles.get((scope, n.id))
        if (
            h
            and (n.lineno, n.col_offset) < h.limit
            and (n.lineno, n.col_offset) > (h.binding.lineno, h.binding.col_offset)
        ):
            return h

    def register(self, scope):
        stores = counts(scope)
        end = scope.statements[-1]
        for stmt in unconditional(scope.statements):
            if isinstance(stmt, ast.AsyncWith):
                for item in stmt.items:
                    self.bind(
                        scope,
                        stores,
                        item.optional_vars,
                        item.context_expr,
                        (stmt.end_lineno, stmt.end_col_offset),
                    )
            elif (name := assigned(stmt)) and isinstance(stmt.value, ast.Await):
                self.bind(scope, stores, name, stmt.value.value, (end.end_lineno, end.end_col_offset))

    def bind(self, scope, stores, name, call, limit):
        if not (
            isinstance(name, ast.Name)
            and stores[name.id] == 1
            and name.id not in scope.parameters
            and len(scope.names[name.id]) == 1
            and isinstance(call, ast.Call)
        ):
            return
        ctx = self.sqlite
        if scope.lookup(dotted(call.func)) == ('import', ['aiosqlite.connect']):
            db = (
                ctx.strings.literal(scope, call.args[0])
                if len(call.args) == 1 and not call.keywords
                else None
            )
            if not db or not re.fullmatch(r'(?:\./)?[A-Za-z0-9_-]+\.(?:db|sqlite3?)', db):
                return
            h = Handle(db.removeprefix('./'), 'Connection', call, name, limit)
            ctx.accepted.update(n for n in ast.walk(call.func) if isinstance(n, ast.Name))
        elif isinstance(call.func, ast.Attribute):
            base = self.handle(scope, call.func.value)
            if not base or base.kind != 'Connection' or call.func.attr not in EXECUTE | {'cursor'}:
                return
            h = Handle(base.db, 'Cursor', base.opened, name, min(base.limit, limit))
        else:
            return
        self.handles[scope, name.id] = h
        ctx.accepted.add(name)
        self.bound.add(call)

    def consumption(self, scope, call, connection):
        """Return the activating expression, False for a discard, None for an escape."""
        current = call
        for _ in range(16):
            parent = self.parents.get(current)
            if isinstance(parent, ast.Await):
                return parent
            if (
                connection
                and isinstance(parent, ast.withitem)
                and parent.context_expr is current
                and isinstance(self.parents.get(parent), ast.AsyncWith)
            ):
                return current
            if isinstance(parent, ast.Expr):
                return False
            if isinstance(parent, ast.Attribute) and parent.attr == 'close':
                close = self.parents.get(parent)
                if (
                    isinstance(close, ast.Call)
                    and close.func is parent
                    and not close.args
                    and not close.keywords
                ):
                    return False
            if isinstance(parent, (ast.Assign, ast.AnnAssign)) and parent.value is current:
                current = self.reads.consumer(scope, parent, self.parents)
                if current is not None:
                    continue
            return None

    def use(self, node, binding, scope, caller):
        if (binding, node.id) not in self.handles:
            return False
        h = self.handle(scope, node)
        if not h:
            self.problem(node, 'handle used outside its proven lifetime')
            return True
        expr = self.parents.get(node)
        if h.kind == 'Cursor':
            if isinstance(expr, ast.AsyncFor) and expr.iter is node:
                return True
            if isinstance(expr, ast.Attribute) and expr.attr in ('lastrowid', 'rowcount', 'description'):
                return True
        call = self.parents.get(expr)
        if not isinstance(expr, ast.Attribute) or not isinstance(call, ast.Call) or call.func is not expr:
            self.problem(node, 'escaped ' + h.kind)
            return True
        name = expr.attr
        connection = h.kind == 'Connection'
        if name == 'close' or (
            name in ({'commit', 'rollback'} if connection else {'fetchone', 'fetchmany', 'fetchall'})
        ):
            return True
        ctx = self.sqlite
        if name == 'cursor' and connection and not call.args and not call.keywords:
            if call in self.bound:
                return True
            self.problem(call, 'unbound cursor')
            return True
        if name not in EXECUTE and not (connection and name in HELPERS):
            self.problem(call, 'unverified ' + h.kind + '.' + name)
            return True
        ctx.reviewed.add(call)
        site = self.consumption(scope, call, connection)
        if site is False:
            return True
        if not site:
            self.problem(call, 'deferred operation has an unknown consumer')
            return True
        minimum = 2 if name == 'executemany' else 1
        maximum = 1 if name == 'executescript' else 2
        if (
            call.keywords
            or not minimum <= len(call.args) <= maximum
            or any(isinstance(a, ast.Starred) for a in call.args)
        ):
            self.problem(call, 'unsupported arguments')
            return True
        sql = ctx.strings.literal(scope, call.args[0])
        if not sql or len(sql) > 262144 or '\0' in sql:
            self.problem(call, 'unknown SQL')
            return True
        evidence = dict(
            kind='framework', detail='aiosqlite ' + h.kind + '.' + name, origin=self.position(h.opened)
        )
        if site is not call:
            evidence['spelling'] = self.position(call)
        ctx.graph.setdefault('queries', []).append(
            dict(
                **self.position(site),
                **{'from': caller},
                proof=evidence,
                sql=sql,
                database=h.db,
                multi=name == 'executescript',
            )
        )
        outer = self.parents.get(site)
        if (
            name not in HELPERS
            and call not in self.bound
            and not isinstance(outer, ast.Expr)
            and not (isinstance(outer, ast.withitem) and outer.optional_vars is None)
        ):
            self.problem(call, 'escaped result cursor')
        return True
