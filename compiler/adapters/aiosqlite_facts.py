"""Track aiosqlite activation with the same local binding rules as Python calls."""

import ast
from dataclasses import dataclass, replace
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
    cursor: ast.Call | None = None
    method: str | None = None


def statement_argument(call, method):
    # These names and positional slots are from aiosqlite's Python wrappers,
    # not sqlite3's positional-only C API. Never guess through **kwargs.
    slots = ('sql_script',) if method == 'executescript' else ('sql', 'parameters')
    if len(call.args) > len(slots) or any(isinstance(a, ast.Starred) for a in call.args):
        return
    values = dict(zip(slots, call.args))
    for kw in call.keywords:
        if kw.arg not in slots or kw.arg in values:
            return
        values[kw.arg] = kw.value
    if method == 'executemany' and 'parameters' not in values:
        return
    return values.get(slots[0])


class AsyncSQLite:
    def __init__(self, sqlite):
        self.sqlite = sqlite
        self.parents = sqlite.parents
        self.handles = {}
        self.bound = set()
        self.closed = {}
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

    def live(self, h, n):
        # A job can be created in the block, then awaited after its manager
        # exits or its cursor/connection has been closed through another alias.
        pos = (n.lineno, n.col_offset)
        return (pos < h.limit and pos <= self.closed.get(h.opened, h.limit)
                and pos <= self.closed.get(h.cursor, h.limit))

    def handle(self, scope, n):
        if not isinstance(n, ast.Name):
            return
        h = self.handles.get((scope, n.id))
        if (
            h
            and self.live(h, n)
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
            elif (name := assigned(stmt)) and stmt.value:
                if isinstance(stmt.value, ast.Await):
                    self.bind(scope, stores, name, stmt.value.value, (end.end_lineno, end.end_col_offset))
                else:
                    self.alias(scope, stores, name, stmt.value)
        # Treat even a conditional close as invalidating later proofs. Look
        # ahead because the consumer of a deferred job can be further down.
        if not self.handles:
            return
        pending = list(scope.statements)
        while pending:
            call = pending.pop()
            if isinstance(call, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
                continue
            pending.extend(ast.iter_child_nodes(call))
            if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                    and call.func.attr == 'close'):
                continue
            receiver = call.func.value
            h = self.handle(scope, receiver)
            if h and not h.method:
                self.closed[h.cursor or h.opened] = (receiver.lineno, receiver.col_offset)

    @staticmethod
    def single(scope, stores, name):
        return (isinstance(name, ast.Name) and stores[name.id] == 1
                and name.id not in scope.parameters and len(scope.names[name.id]) == 1)

    def alias(self, scope, stores, name, value):
        if not self.single(scope, stores, name):
            return
        source = value.value if isinstance(value, ast.Attribute) else value
        h = self.handle(scope, source)
        if not h:
            return
        if isinstance(value, ast.Attribute):
            if h.method or not (value.attr in EXECUTE or h.kind == 'Connection' and value.attr in HELPERS):
                return
            h = replace(h, method=value.attr)
        # An assignment transfers the same resource, not a fresh lifetime.
        self.handles[scope, name.id] = replace(h, binding=name)
        self.sqlite.accepted.update((name, source))

    def bind(self, scope, stores, name, call, limit):
        if not self.single(scope, stores, name) or not isinstance(call, ast.Call):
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
        else:
            if isinstance(call.func, ast.Attribute):
                base = self.handle(scope, call.func.value)
                method = call.func.attr if base and not base.method else None
            else:
                base = self.handle(scope, call.func)
                method = base.method if base else None
            if not base or base.kind != 'Connection' or method not in EXECUTE | {'cursor'}:
                return
            h = Handle(base.db, 'Cursor', base.opened, name, min(base.limit, limit), cursor=call)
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
        if h.kind == 'Cursor' and not h.method:
            if isinstance(expr, ast.AsyncFor) and expr.iter is node:
                return True
            if isinstance(expr, ast.Attribute) and expr.attr in ('lastrowid', 'rowcount', 'description'):
                return True
        call = self.parents.get(expr)
        if h.method and isinstance(expr, ast.Call) and expr.func is node:
            call, name = expr, h.method
        elif (not h.method and isinstance(expr, ast.Attribute) and isinstance(call, ast.Call)
              and call.func is expr):
            name = expr.attr
        else:
            self.problem(node, 'escaped ' + h.kind)
            return True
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
        if not self.live(h, site):
            self.problem(site, 'deferred operation outside its proven lifetime')
            return True
        argument = statement_argument(call, name)
        if argument is None:
            self.problem(call, 'unsupported arguments')
            return True
        sql = ctx.strings.literal(scope, argument)
        if not sql or len(sql) > 262144 or '\0' in sql:
            self.problem(call, 'unknown SQL')
            return True
        evidence = dict(
            kind='framework', detail='aiosqlite ' + h.kind + '.' + name, origin=self.position(h.opened)
        )
        if h.method:
            evidence['detail'] += ' via ' + node.id[:128]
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
