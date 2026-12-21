"""SQLAlchemy 2.x source bindings. No SQLAlchemy dependency, imports or engine execution.

A statement is a value. Only execution, a unit-of-work operation, or a
persistent attribute mutation can produce a write. Values we cannot account
for remain obligations and produce review findings at the end of the scope.
"""

import ast
from dataclasses import dataclass, replace
import re

from facts_python import dotted
from python_bindings import assigned, counts, proof


CORE = {
    'Column',
    'Table',
    'column',
    'table',
    'MetaData',
    'String',
    'Unicode',
    'Text',
    'Integer',
    'Float',
    'Boolean',
    'BigInteger',
    'SmallInteger',
    'Numeric',
    'Date',
    'DateTime',
    'ForeignKey',
    'UniqueConstraint',
    'Index',
    'CheckConstraint',
    'create_engine',
    'select',
    'delete',
    'insert',
    'update',
    'text',
    'bindparam',
    'and_',
    'or_',
    'func',
    'literal',
    'case',
    'desc',
    'asc',
}
ORM = {'Session', 'DeclarativeBase', 'Mapped', 'mapped_column', 'declarative_base', 'sessionmaker', 'aliased'}
ASYNC = 'sqlalchemy.ext.asyncio.'
ENGINES = {'sqlalchemy.create_engine', ASYNC + 'create_async_engine'}
SESSIONS = {'sqlalchemy.orm.Session', ASYNC + 'AsyncSession'}
FACTORIES = {'sqlalchemy.orm.sessionmaker', ASYNC + 'async_sessionmaker'}
ALLOWED = {
    'sqlalchemy': CORE | {'orm'},
    'sqlalchemy.orm': ORM,
    'sqlalchemy.engine': {'Engine', 'Connection'},
    'sqlalchemy.ext.asyncio': {
        'AsyncSession',
        'AsyncConnection',
        'AsyncEngine',
        'create_async_engine',
        'async_sessionmaker',
    },
    'sqlalchemy.dialects.sqlite': {'insert'},
}
MODULES = {'sqlalchemy', 'sqlalchemy.orm', 'sqlalchemy.ext.asyncio'}
DML = {'insert', 'update', 'delete'}
BUILDER = {
    'where',
    'filter',
    'filter_by',
    'values',
    'returning',
    'ordered_values',
    'execution_options',
    'order_by',
    'limit',
    'offset',
    'distinct',
    'with_for_update',
    'group_by',
    'having',
    'on_conflict_do_update',
    'on_conflict_do_nothing',
}
QUERY = {'filter', 'filter_by', 'where', 'order_by', 'limit', 'offset', 'distinct', 'with_for_update'}
ROW_READ = {'get', 'first', 'one', 'one_or_none'}
EXECUTE = {'execute', 'scalar', 'scalars'}
OPERATIONS = {
    'add',
    'delete',
    'merge',
    'bulk_insert_mappings',
    'bulk_update_mappings',
    'add_all',
    'bulk_save_objects',
}
HANDLE = {'session', 'connection'}
COROUTINES = {
    'session': {'get', 'get_one', 'delete', 'merge', 'commit', 'rollback', 'close', 'flush', 'connection'},
    'connection': {'exec_driver_sql', 'close', 'commit', 'rollback'},
    'engine': {'dispose'},
}
DECLARATIONS = {'base', 'metadata', 'engine', 'factory', 'model', 'table'}
SAFE_IDENTIFIER = re.compile(r'[a-zA-Z_][a-zA-Z0-9_]{0,127}')


def string(expr):
    if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
        return expr.value


def imported(scope, node):
    path = dotted(node)
    if path:
        kind, names = scope.lookup(path)
        if kind == 'import' and len(names) == 1 and names[0].startswith('sqlalchemy.'):
            return names[0]


def argument(n, index=0, name=None):
    if len(n.args) > index:
        return n.args[index]
    if name:
        return next((kw.value for kw in n.keywords if kw.arg == name), None)


def val_of(scope, node, registry):
    path = dotted(node)
    if path:
        kind, keys = scope.lookup(path)
        if kind in ('local', 'import') and len(keys) == 1:
            return registry.get(keys[0])


def database(node, asynchronous=False):
    # Only literal URLs in one closed SQLite identity domain are supported.
    url = string(argument(node, name='url'))
    if (
        not url
        or len(node.args) > 1
        or any(kw.arg not in ('url', 'echo', 'future', 'pool_pre_ping') for kw in node.keywords)
    ):
        return None
    if node.args and any(kw.arg == 'url' for kw in node.keywords):
        return None
    driver = r'sqlite\+aiosqlite' if asynchronous else r'sqlite(?:\+pysqlite)?'
    match = re.fullmatch(driver + r':///(?:\./)?([\w-]+\.(?:db|sqlite3?)|:memory:)', url, re.ASCII)
    return match[1] if match else None


@dataclass(frozen=True, slots=True)
class Value:
    tag: str
    key: str = ''
    op: str = ''
    db: str = ''
    rows: bool = False
    fields: frozenset = frozenset()
    asynchronous: bool = False
    suspended: ast.Call | None = None


class Catalog:
    def __init__(self, units, files, packages, problem):
        self.shadowed = 'sqlalchemy' in files or 'sqlalchemy' in packages
        self.shadow_driver = any(p == 'aiosqlite' or p.startswith('aiosqlite.') for p in (*files, *packages))
        self.values, self.nodes, self.lookup = {}, {}, {}
        self.tables = {}
        self.imports, self.classes = set(), set()
        self.problem = problem
        self.active = False
        if self.shadowed:
            return
        ordered = [units[f] for f in sorted(units)]
        for tree, scope in ordered:
            for stmt in tree.body:
                if not isinstance(stmt, (ast.Import, ast.ImportFrom)):
                    continue
                for alias in stmt.names:
                    if (isinstance(stmt, ast.Import) and alias.name in MODULES) or (
                        isinstance(stmt, ast.ImportFrom)
                        and not stmt.level
                        and alias.name in ALLOWED.get(stmt.module, ())
                    ):
                        self.active = True
                        self.imports.add(alias)
        if not self.active:
            return
        # Three passes permit modules to precede their engine/base providers.
        for phase in range(3):
            for tree, scope in ordered:
                for stmt in tree.body:
                    self.declaration(phase, scope, stmt)

    def declaration(self, phase, scope, stmt):
        src = scope.src

        def reject(msg):
            self.problem(src, stmt, 'SQLAlchemy: ' + msg)

        value = None
        if isinstance(stmt, ast.ClassDef) and len(stmt.bases) == 1:
            name, site = stmt.name, stmt
            base = stmt.bases[0]
            if phase == 0 and imported(scope, base) == 'sqlalchemy.orm.DeclarativeBase':
                if not all(
                    isinstance(x, ast.Pass) or (isinstance(x, ast.Expr) and isinstance(x.value, ast.Constant))
                    for x in stmt.body
                ):
                    reject('custom declarative base requires review')
                value = Value('base')
            elif phase == 2 and getattr(val_of(scope, base, self.lookup), 'tag', None) == 'base':
                table = None
                fields, primary = set(), False
                for member in stmt.body:
                    target = assigned(member)
                    if isinstance(member, ast.Expr) and isinstance(member.value, ast.Constant):
                        continue
                    if not isinstance(target, ast.Name):
                        reject('custom mapping or model method requires review')
                        continue
                    if target.id == '__tablename__':
                        table = string(member.value)
                        continue
                    mapped = (
                        isinstance(member, ast.AnnAssign)
                        and isinstance(member.annotation, ast.Subscript)
                        and imported(scope, member.annotation.value) == 'sqlalchemy.orm.Mapped'
                    )
                    column = isinstance(member.value, ast.Call) and imported(scope, member.value.func) in (
                        'sqlalchemy.Column',
                        'sqlalchemy.orm.mapped_column',
                    )
                    if not column and not (mapped and member.value is None):
                        reject('unverified column ' + target.id)
                        continue
                    fields.add(target.id)
                    if column and any(
                        kw.arg == 'primary_key'
                        and isinstance(kw.value, ast.Constant)
                        and kw.value.value is True
                        for kw in member.value.keywords
                    ):
                        primary = True
                if not table or not SAFE_IDENTIFIER.fullmatch(table) or not primary:
                    reject('a literal table and explicitly mapped primary key are required')
                    return
                value = Value('model', op=table, fields=frozenset(fields))
            if value:
                self.classes.add(stmt)
                if stmt.keywords or stmt.decorator_list:
                    reject('custom model construction requires review')
        elif isinstance(site := assigned(stmt), ast.Name) and isinstance(stmt.value, ast.Call):
            name, call = site.id, stmt.value
            constructor = imported(scope, call.func)
            if phase == 0:
                if constructor in ENGINES:
                    asynchronous = constructor.startswith(ASYNC)
                    db = database(call, asynchronous)
                    if db and not (asynchronous and self.shadow_driver):
                        value = Value('engine', db=db, asynchronous=asynchronous)
                    else:
                        reject('unverified engine or database URL')
                if constructor == 'sqlalchemy.MetaData' and not call.args and not call.keywords:
                    value = Value('metadata')
                if constructor == 'sqlalchemy.orm.declarative_base' and not call.args and not call.keywords:
                    value = Value('base')
            if phase == 1 and constructor in FACTORIES:
                source = val_of(scope, argument(call, name='bind'), self.lookup)
                if (
                    source
                    and source.tag == 'engine'
                    and source.asynchronous == constructor.startswith(ASYNC)
                    and len(call.args) <= 1
                    and all(kw.arg in ('bind', 'autoflush', 'expire_on_commit') for kw in call.keywords)
                ):
                    value = replace(source, tag='factory')
            if phase == 2 and constructor == 'sqlalchemy.Table':
                table = string(argument(call))
                meta = val_of(scope, argument(call, 1), self.lookup)
                columns = call.args[2:]
                if not (
                    table
                    and SAFE_IDENTIFIER.fullmatch(table)
                    and meta
                    and meta.tag == 'metadata'
                    and not call.keywords
                    and columns
                    and all(
                        isinstance(col, ast.Call)
                        and imported(scope, col.func) == 'sqlalchemy.Column'
                        and string(argument(col))
                        for col in columns
                    )
                ):
                    reject('unverified table, metadata, column or schema')
                    return
                value = Value('table', op=table, fields=frozenset(string(argument(col)) for col in columns))
        if not value:
            return
        key = src.file + '::' + name
        if key in self.values or len(scope.names[name]) != 1:
            reject('ambiguous declaration ' + name)
            return
        if value.tag in ('model', 'table'):
            value = replace(value, key=key)
            table_name = value.op.lower()
            self.tables[table_name] = None if table_name in self.tables else value
        self.nodes[stmt] = (scope, site, name, key, value)
        self.values[key] = self.lookup[key] = value
        # An assignment to a constructor was initially an instance hint.
        scope.names[name] = {('local', name)}
        for prefix in src.modules:
            self.lookup[prefix + '.' + name] = value


class Sessions:
    def __init__(self, catalog, parents, graph, at, resolve, sqlite):
        self.catalog, self.parents, self.graph, self.at = catalog, parents, graph, at
        self.resolve, self.sqlite = resolve, sqlite
        self.locals = {}

    def inspect(self, scope, caller, func=None):
        if self.catalog.active:
            Flow(self, scope, caller, func)


class Flow(ast.NodeVisitor):
    def __init__(self, context, scope, caller, func):
        self.ctx, self.scope, self.caller = context, scope, caller
        self.parents = context.parents
        self.values, self.pending = {}, {}
        self.deferred = {}
        self.bridges = {}
        self.active_bridge = None
        self.awaited = None
        self.detached = []
        self.detached_stores = {}
        self.statement_order = {}
        self.changes = counts(scope)
        self.direct = set(scope.direct)
        if func:
            for arg in (*func.args.posonlyargs, *func.args.args, *func.args.kwonlyargs):
                if arg.annotation:
                    hint = imported(scope.parent, arg.annotation)
                    value = self.resolved(arg.annotation, scope.parent)
                    if hint in SESSIONS | {'sqlalchemy.engine.Connection', ASYNC + 'AsyncConnection'}:
                        # Type annotations alone do not prove an injected database.
                        self.ctx.locals[scope, arg.arg] = Value('unbound')
                    if value and value.tag == 'model':
                        self.ctx.locals[scope, arg.arg] = replace(value, tag='unbound', op='parameter')
        for stmt in scope.statements:
            self.visit(stmt)
        for node, value in self.pending.items():
            # A discarded builder has no effect, as does discarding a result.
            if isinstance(self.parents.get(node), ast.Expr) and value.tag in (
                'statement',
                'result',
                'row',
                'query',
                'raw',
                'coroutine',
            ):
                continue
            if value.tag in ('column', 'scalar-result'):
                continue
            self.unknown(node, value, 'unresolved or escaped ' + value.tag)

    def resolved(self, n, scope):
        name = self.ctx.resolve(scope, n, report=False)
        return self.ctx.catalog.values.get(name)

    def site(self, n, detail):
        where = n.func if isinstance(n, ast.Call) else n
        pos = self.ctx.at(self.scope.src, where)
        if not proof(where) and isinstance(where, ast.Attribute) and where.attr.isascii():
            line = where.end_lineno
            prefix = self.scope.src.lines[line - 1][: where.end_col_offset - len(where.attr)]
            pos.update(line=line, end=line, column=len(prefix.decode().encode('utf-16-le')) // 2 + 1)
        if proof(where):
            detail = proof(where)['detail'] + ' · ' + detail
        pos['proof'] = dict(kind='framework', detail='SQLAlchemy · ' + detail)
        if self.awaited and (self.awaited[0] is n or self.active_bridge):
            # A stored coroutine can run much later. Point to the await
            # expression and keep the location at which it was created.
            origin = {k: pos[k] for k in ('file', 'line', 'column', 'end')}
            pos = self.ctx.at(self.scope.src, self.awaited[1])
            spelling = {}
            if self.active_bridge:
                # The coroutine is created at run_sync. The underlying SQL or
                # unit-of-work call inside the lambda has its own location.
                bridge = self.ctx.at(self.scope.src, self.active_bridge.func)
                if dispatch := bridge.pop('proof', None):
                    detail = dispatch['detail'] + ' · ' + detail
                detail = 'run_sync · ' + detail
                spelling = dict(spelling=origin)
                origin = bridge
            pos['proof'] = dict(kind='framework', detail='SQLAlchemy · await ' + detail, origin=origin, **spelling)
        pos['from'] = self.caller
        return pos

    def emit(self, node, value, action, method, via):
        row = self.site(node, via)
        if value.db:
            row['database'] = value.db
        row.update(binding=value.key.replace('::', '#'), kind=action, method=method)
        self.ctx.graph['accesses'].append(row)

    def unknown(self, node, value, reason):
        if value.key:
            self.emit(node, value, 'unknown', reason, reason)
        else:
            self.ctx.catalog.problem(self.scope.src, node, 'SQLAlchemy: ' + reason)

    def put(self, node, value):
        self.values[node] = self.pending[node] = value

    def take(self, node):
        self.pending.pop(node, None)
        return self.values.get(node)

    def value(self, node):
        return self.values.get(node)

    def visit_FunctionDef(self, n):
        # The caller indexes each function separately after its enclosing scope.
        for default in n.args.defaults + [x for x in n.args.kw_defaults if x]:
            self.visit(default)

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ClassDef(self, n):
        if n in self.ctx.catalog.classes:
            for member in n.body:
                self.visit(member)
        elif n not in self.ctx.catalog.nodes:
            self.generic_visit(n)

    def visit_Name(self, n):
        if self.active_bridge and self.bridges[self.active_bridge] is n:
            # Only this exact lambda parameter shadows the enclosing name.
            return
        if not isinstance(n.ctx, ast.Load):
            return
        current = self.scope
        while current and n.id not in current.names:
            current = current.parent
        value = self.ctx.locals.get((current, n.id)) or self.resolved(n, self.scope)
        if value:
            self.put(n, value)

    def local_stores_after_expunge(self, call, row):
        """Prove local-only stores in one straight-line, detached region.

        expunge either detaches the object or raises. Only subsequent stores
        in this same block, through that exact row, can use the proof. Stop
        before any branch, call, descriptor of another object or reattachment.
        """
        start = self.parents.get(call)
        if not isinstance(start, ast.Expr) or start.value is not call:
            return
        block = getattr(self.parents.get(start), 'body', ())
        if not isinstance(block, list):
            return
        if id(block) not in self.statement_order:
            self.statement_order[id(block)] = {statement: i for i, statement in enumerate(block)}
        first = self.statement_order[id(block)].get(start)
        if first is None:
            return
        for index in range(first + 1, len(block)):
            stmt = block[index]
            if (
                not isinstance(stmt, ast.Assign)
                or len(stmt.targets) != 1
                or not isinstance(stmt.value, ast.Constant)
            ):
                break
            target = stmt.targets[0]
            if (
                not isinstance(target, ast.Attribute)
                or target.attr not in row.fields
                or not isinstance(target.value, ast.Name)
            ):
                break
            if self.ctx.locals.get((self.scope, target.value.id)) is not row:
                break
            self.detached_stores[target] = row

    def visit_Attribute(self, n):
        self.visit(n.value)
        value = self.value(n.value)
        if not value:
            bound = self.resolved(n, self.scope)
            if bound:
                self.put(n, bound)
            return
        if value.tag == 'model' and n.attr == '__table__':
            self.put(n, replace(self.take(n.value), tag='table'))
        elif value.tag == 'table' and n.attr in ('c', 'columns'):
            self.put(n, replace(self.take(n.value), tag='columns'))
        elif value.tag in ('model', 'columns') and n.attr in value.fields and isinstance(n.ctx, ast.Load):
            self.put(n, replace(self.take(n.value), tag='column'))
        elif value.tag == 'row' and n.attr in value.fields:
            self.take(n.value)
            if self.detached_stores.get(n) is value:
                return
            if any(value is item for item in self.detached):
                self.unknown(n, value, 'detached row lifecycle requires review')
            else:
                self.emit(
                    n,
                    value,
                    'read' if isinstance(n.ctx, ast.Load) else 'write',
                    n.attr,
                    'persistent row · ' + n.attr,
                )
        elif value.tag in HANDLE and n.attr in EXECUTE:
            self.put(n, replace(self.take(n.value), tag='executor', op=n.attr))
        elif value.tag in ('result', 'scalar-result') and n.attr in ('rowcount', 'lastrowid', 'returns_rows'):
            self.take(n.value)
        elif value.tag == 'base' and n.attr == 'metadata':
            self.put(n, replace(self.take(n.value), tag='metadata'))

    def bind(self, stmt, target, node):
        value = self.value(node)
        if not value or not isinstance(target, ast.Name):
            return
        if (
            stmt not in self.direct
            or self.changes[target.id] != 1
            or target.id in self.scope.parameters
            or len(self.scope.names[target.id]) != 1
        ):
            return
        # Global session and statement aliases can cross imports. Only the
        # validated global catalog and ordinary model re-exports are portable.
        if not self.scope.parent and (value.tag not in DECLARATIONS or not self.resolved(target, self.scope)):
            return
        self.ctx.locals[self.scope, target.id] = self.take(node)

    def visit_Assign(self, n):
        if n in self.ctx.catalog.nodes:
            # Constructor arguments can themselves contain effects.
            for arg in n.value.args:
                self.visit(arg)
                if self.value(arg) and self.value(arg).tag in ('engine', 'metadata'):
                    self.take(arg)
            for kw in n.value.keywords:
                self.visit(kw.value)
                if self.value(kw.value) and self.value(kw.value).tag == 'engine':
                    self.take(kw.value)
            return
        self.generic_visit(n)
        self.bind(n, assigned(n), n.value)

    visit_AnnAssign = visit_Assign

    def visit_With(self, n):
        for item in n.items:
            self.visit(item.context_expr)
            value = self.value(item.context_expr)
            if not value:
                continue
            if value.tag in HANDLE | {'transaction'} and value.asynchronous != isinstance(n, ast.AsyncWith):
                self.unknown(item.context_expr, self.take(item.context_expr), 'incompatible context manager')
                continue
            if value.tag in HANDLE | {'transaction'} and item.optional_vars is None:
                self.take(item.context_expr)
            elif value.tag in HANDLE:
                self.bind(n, item.optional_vars, item.context_expr)
        if n in self.direct:
            self.direct.update(n.body)
        for stmt in n.body:
            self.visit(stmt)

    visit_AsyncWith = visit_With

    def suspend(self, n, receiver, method):
        # Calling an async def creates a coroutine. Building a statement
        # or closing an unstarted coroutine cannot itself change a row.
        self.ctx.sqlite.reviewed.add(n)
        value = self.take(receiver)
        argument_node = argument(n, name='statement')
        payload = self.value(argument_node)
        if payload and payload.tag in ('statement', 'raw', 'model', 'row', 'fresh'):
            self.take(argument_node)
        self.deferred[n] = (value, method)
        self.put(n, Value('coroutine', db=value.db, key=payload.key if payload else '', suspended=n))

    def visit_Lambda(self, n):
        # SQLAlchemy injects exactly one synchronous handle when an awaited
        # Async{Session,Connection}.run_sync invokes its callback. Do not
        # inspect an inline callback as if it had already run on construction.
        call = self.parents.get(n)
        if (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                and call.func.attr == 'run_sync' and call.args == [n] and not call.keywords):
            owner = self.value(call.func.value)
            if owner and owner.tag in HANDLE and owner.asynchronous:
                bridge = self.bridge_receiver(n)
                if bridge:
                    self.bridges[call], chain = bridge
                    # The independent sqlite3 pass must not treat this proven
                    # handle as an injected client, even for an unopened job.
                    self.ctx.sqlite.reviewed.update(chain)
                    return
        self.generic_visit(n)

    @staticmethod
    def bridge_receiver(callback):
        args = callback.args
        required = args.posonlyargs + args.args
        if (len(required) != 1 or args.defaults or args.kwonlyargs or args.vararg or args.kwarg
                or not isinstance(callback.body, ast.Call)):
            return
        # Accept one fluent call chain rooted at the first argument. Default
        # arguments execute at construction time and generators may never run.
        node, chain = callback.body, []
        while isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            chain.append(node)
            node = node.func.value
        if not isinstance(node, ast.Name) or node.id != required[0].arg:
            return
        for expr in ast.walk(callback.body):
            if isinstance(expr, (ast.Lambda, ast.NamedExpr, ast.Yield, ast.YieldFrom, ast.GeneratorExp,
                                 ast.ListComp, ast.DictComp, ast.SetComp)):
                return
            if isinstance(expr, ast.Name) and expr.id == node.id and expr is not node:
                return
        return node, chain

    def visit_Await(self, n):
        self.visit(n.value)
        value = self.value(n.value)
        if not value or value.tag != 'coroutine':
            return
        self.take(n.value)
        call = value.suspended
        deferred = self.deferred.pop(call, None)
        if not deferred:
            self.unknown(n, value, 'reused or nonlocal coroutine')
            return
        executor, method = deferred
        self.values.pop(call, None)
        self.awaited = (call, n)
        if executor.tag == 'executor':
            self.execute(call, executor)
        elif method == 'run_sync':
            body = call.args[0].body
            self.active_bridge = call
            self.put(self.bridges[call], replace(executor, asynchronous=False))
            self.visit(body)
            self.active_bridge = None
            if result := self.take(body):
                self.put(call, result)
        else:
            # Reopen the ordinary handle obligation at execution. An
            # unrecognized overload (e.g. dynamic driver SQL) must survive.
            self.pending[call.func.value] = executor
            self.method(call, executor, method)
        self.awaited = None
        if result := self.take(call):
            self.put(n, result)

    def visit_Call(self, n):
        self.generic_visit(n)
        callee = self.value(n.func)
        if callee:
            if callee.tag == 'executor':
                if callee.asynchronous:
                    self.suspend(n, n.func, callee.op)
                else:
                    self.execute(n, self.take(n.func))
            elif callee.tag == 'model':
                self.put(n, replace(self.take(n.func), tag='fresh'))
            elif callee.tag == 'factory' and not n.args and not n.keywords:
                self.put(n, replace(self.take(n.func), tag='session'))
            return
        attr = n.func if isinstance(n.func, ast.Attribute) else None
        owner = self.value(attr.value) if attr else None
        if owner:
            if owner.tag == 'coroutine' and attr.attr == 'close' and not n.args and not n.keywords:
                self.deferred.pop(self.take(attr.value).suspended, None)
                return
            if owner.asynchronous:
                if n in self.bridges or attr.attr in COROUTINES.get(owner.tag, ()):
                    self.suspend(n, attr.value, attr.attr)
                    return
                if owner.tag in HANDLE and (attr.attr == 'query' or attr.attr.startswith('bulk_')):
                    self.unknown(n, self.take(attr.value), 'unsupported async operation ' + attr.attr)
                    return
                if (owner.tag == 'engine' and attr.attr in ('begin', 'connect')) or (
                    owner.tag == 'factory' and attr.attr == 'begin'
                ):
                    if not isinstance(self.parents.get(n), ast.withitem):
                        if attr.attr == 'connect':
                            self.suspend(n, attr.value, attr.attr)
                        else:
                            self.unknown(n, self.take(attr.value), 'unverified async context manager')
                        return
            self.method(n, owner, attr.attr)
            return
        qualified = imported(self.scope, n.func)
        if qualified:
            self.function(n, qualified)

    def function(self, n, qualified):
        first = argument(n, name='bind')
        source = self.value(first)
        if qualified == 'sqlalchemy.table':
            # table() creates a lightweight SQL expression, not a new
            # declaration. Only a single real mapping can give it identity.
            table = string(first)
            target = (
                self.ctx.catalog.tables.get(table.lower())
                if table and SAFE_IDENTIFIER.fullmatch(table)
                else None
            )
            columns = n.args[1:]
            fields = [
                string(argument(col))
                for col in columns
                if isinstance(col, ast.Call)
                and imported(self.scope, col.func) == 'sqlalchemy.column'
                and len(col.args) == 1
                and not col.keywords
            ]
            if (
                target
                and not n.keywords
                and len(fields) == len(columns) == len(set(fields))
                and all(name in target.fields for name in fields)
            ):
                self.put(n, replace(target, tag='table', fields=frozenset(fields)))
                return
        elif qualified == 'sqlalchemy.column':
            col = string(first)
            if col and SAFE_IDENTIFIER.fullmatch(col) and not n.keywords and len(n.args) == 1:
                return
        elif qualified in ENGINES:
            asynchronous = qualified.startswith(ASYNC)
            db = database(n, asynchronous)
            if db and not (asynchronous and self.ctx.catalog.shadow_driver):
                self.put(n, Value('engine', db=db, asynchronous=asynchronous))
                return
        elif qualified in SESSIONS | FACTORIES:
            if (
                source
                and source.tag in ('engine', 'connection')
                and source.asynchronous == qualified.startswith(ASYNC)
                and len(n.args) <= 1
                and all(kw.arg in ('bind', 'expire_on_commit', 'autoflush') for kw in n.keywords)
            ):
                self.take(first)
                self.put(n, replace(source, tag='session' if qualified in SESSIONS else 'factory'))
                return
        elif (
            qualified == 'sqlalchemy.orm.aliased'
            and source
            and source.tag == 'model'
            and len(n.args) == 1
            and not n.keywords
        ):
            self.put(n, self.take(first))
            return
        elif qualified == 'sqlalchemy.text' and len(n.args) == 1 and string(first):
            self.put(n, Value('raw', op=string(first)))
            return
        elif qualified in (
            'sqlalchemy.update',
            'sqlalchemy.delete',
            'sqlalchemy.insert',
            'sqlalchemy.dialects.sqlite.insert',
            'sqlalchemy.select',
        ):
            op = qualified.split('.')[-1]
            if (
                source
                and source.tag in ('model', 'table', 'column')
                and (op == 'select' or source.tag != 'column')
            ):
                rows = source.tag == 'model' and op == 'select'
                self.put(n, replace(self.take(first), tag='statement', op=op, rows=rows))
                return
        elif qualified in {
            'sqlalchemy.' + k for k in CORE - {'Table', 'MetaData', 'create_engine', 'text', 'table', 'column'}
        }:
            return
        elif qualified in ('sqlalchemy.orm.mapped_column', 'sqlalchemy.MetaData'):
            return
        self.ctx.catalog.problem(self.scope.src, n, 'SQLAlchemy: unsupported or unbound ' + qualified)

    def execute(self, n, executor):
        self.ctx.sqlite.reviewed.add(n)
        arg = argument(n, name='statement')
        stmt = self.value(arg)
        if not stmt or stmt.tag not in ('statement', 'raw'):
            self.unknown(n, executor, 'dynamic statement in ' + executor.op)
            return
        self.take(arg)
        if stmt.tag == 'raw':
            self.ctx.graph.setdefault('queries', []).append(
                dict(**self.site(n, executor.op + ' · text'), sql=stmt.op, database=executor.db, multi=False)
            )
            return
        bound = replace(stmt, db=executor.db)
        self.emit(
            n, bound, 'read' if stmt.op == 'select' else 'write', stmt.op, executor.op + ' · ' + stmt.op.upper()
        )
        if executor.op == 'scalar':
            if stmt.rows:
                self.put(n, replace(bound, tag='row'))
        else:
            self.put(n, replace(bound, tag='result' if stmt.rows else 'scalar-result'))

    def method(self, n, owner, name):
        recv = n.func.value
        arg = argument(n)
        obj = self.value(arg)
        tag = owner.tag
        if tag == 'engine' and name == 'dispose' and owner.asynchronous and not n.args and not n.keywords:
            self.take(recv)
        elif tag == 'engine' and name in ('begin', 'connect') and not n.args and not n.keywords:
            self.put(n, replace(self.take(recv), tag='connection'))
        elif tag == 'factory' and name == 'begin' and not n.args and not n.keywords:
            self.put(n, replace(self.take(recv), tag='session'))
        elif tag in HANDLE and name in ('begin', 'begin_nested') and not n.args and not n.keywords:
            # Session.begin() returns a transaction, not another Session.
            self.put(n, replace(self.take(recv), tag='transaction'))
        elif tag in HANDLE and name in ('close', 'flush', 'commit', 'rollback'):
            self.take(recv)
            if tag == 'session' and name == 'close':
                self.detached.extend(v for v in self.ctx.locals.values() if v.tag == 'row')
        elif tag == 'session' and name == 'expunge' and obj and obj.tag == 'row':
            self.take(recv)
            self.detached.append(self.take(arg))
            if len(n.args) == 1 and not n.keywords and isinstance(arg, ast.Name):
                self.local_stores_after_expunge(n, obj)
        elif tag == 'session' and name == 'expunge_all':
            self.take(recv)
            self.detached.extend(v for v in self.ctx.locals.values() if v.tag == 'row')
        elif tag == 'session' and name == 'connection' and not n.args and not n.keywords:
            self.put(n, replace(self.take(recv), tag='connection'))
        elif tag == 'connection' and name == 'exec_driver_sql' and string(arg):
            self.take(recv)
            self.ctx.graph.setdefault('queries', []).append(
                dict(**self.site(n, name), sql=string(arg), database=owner.db, multi=False)
            )
        elif tag == 'session' and name in ('get', 'get_one', 'query') and obj and obj.tag == 'model':
            self.take(recv)
            model = replace(self.take(arg), db=owner.db)
            if name == 'query':
                self.put(n, replace(model, tag='query'))
            else:
                self.emit(n, model, 'read', name, 'Session.' + name)
                self.put(n, replace(model, tag='row'))
        elif tag == 'session' and name in OPERATIONS:
            items = (
                arg.elts
                if name in ('add_all', 'bulk_save_objects') and isinstance(arg, (ast.List, ast.Tuple))
                else [arg]
            )
            expected = ('model',) if name.endswith('_mappings') else ('fresh', 'row')
            if items and all(self.value(k) and self.value(k).tag in expected for k in items):
                self.take(recv)
                for item in items:
                    model = replace(self.take(item), db=owner.db)
                    self.emit(n, model, 'write', name, 'Session.' + name)
                    if name == 'merge':
                        self.put(n, replace(model, tag='row'))
        elif tag == 'table' and name in DML | {'select'}:
            self.put(n, replace(self.take(recv), tag='statement', op=name))
        elif tag == 'statement' and name in BUILDER:
            stmt = self.take(recv)
            if name == 'returning' and obj and obj.tag == 'model' and obj.key == stmt.key:
                self.take(arg)
                stmt = replace(stmt, rows=True)
            self.put(n, stmt)
        elif (
            tag == 'statement'
            and owner.op == 'select'
            and name == 'from_statement'
            and obj
            and obj.tag == 'statement'
            and obj.key == owner.key
        ):
            self.take(recv)
            self.put(n, replace(self.take(arg), rows=owner.rows))
        elif tag == 'query' and name in QUERY:
            self.put(n, self.take(recv))
        elif tag == 'query' and name in ROW_READ | {'count', 'delete', 'update'}:
            model = self.take(recv)
            self.emit(n, model, 'write' if name in DML else 'read', name, 'Query.' + name)
            if name in ROW_READ:
                self.put(n, replace(model, tag='row'))
        elif tag in ('result', 'scalar-result') and name in (
            'scalars',
            'scalar',
            'scalar_one',
            'scalar_one_or_none',
            'one',
            'one_or_none',
            'first',
            'close',
        ):
            result = self.take(recv)
            if name == 'scalars':
                self.put(n, result)
            elif name != 'close' and result.rows:
                self.put(n, replace(result, tag='row'))
        # Unknown operations leave a pending receiver. In particular, never
        # downgrade a wrapped DML operation to a read because it starts with select.
