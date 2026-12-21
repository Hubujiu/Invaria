"""Closed CPython sqlite3 bindings. No target imports, connections or executed queries."""
import ast
from collections import Counter
import re
from facts_python import dotted
from extra.sql_hints import CHANNELS, hint
from python_bindings import StringValues
from aiosqlite_facts import AsyncSQLite

EXECUTE = {'execute', 'executemany', 'executescript'}
CURSOR_READS = {'fetchone', 'fetchall', 'fetchmany'}


def string(node):
    if isinstance(node,ast.Constant) and isinstance(node.value,str):
        return node.value


class SQLite:
    def __init__(self, scope, files, graph, at, problem, parents):
        self.src, self.parents, self.graph, self.at = scope.src, parents, graph, at
        self.problem = lambda n,msg: problem(self.src,n,'sqlite3: '+msg)
        self.accepted, self.names, self.handles, self.imports = set(), set(), {}, set()
        self.reviewed=set()
        self.strings=StringValues(262144)
        self.aio = None
        supported = {m for m in ('sqlite3','aiosqlite')
                     if m not in files and not any(k.startswith(m+'.') for k in files)}
        for s in scope.statements:
            if not isinstance(s, (ast.Import, ast.ImportFrom)):
                continue
            for alias in s.names:
                module = isinstance(s,ast.Import) and alias.name in supported
                func = (isinstance(s,ast.ImportFrom) and not s.level and s.module in supported
                        and alias.name == 'connect')
                if module or func:
                    if (alias.name if module else s.module)=='aiosqlite' and not self.aio:
                        self.aio=AsyncSQLite(self)
                    name = alias.asname or alias.name
                    self.names.add(name)
                    self.imports.add(alias)
                    if len(scope.names[name]) != 1:
                        self.problem(s,'rebound SQLite module')

    def register(self, scope):
        if not self.names:
            return
        if self.aio:
            self.aio.register(scope)
        # Pre-index function-local handles. This also covers a nested function
        # capturing an outer handle before its assignment in source order.
        count = Counter(n.id for s in scope.statements for n in ast.walk(s)
                        if isinstance(n,ast.Name) and isinstance(n.ctx,(ast.Store,ast.Del)))
        for s in scope.statements:
            if isinstance(s,ast.Assign) and len(s.targets)==1:
                name=s.targets[0]
            elif isinstance(s,ast.AnnAssign):
                name=s.target
            else:
                continue
            call=s.value
            if (not isinstance(name,ast.Name) or count[name.id]!=1 or name.id in scope.parameters or
                    len(scope.names[name.id])!=1 or not isinstance(call,ast.Call)):
                continue
            handle=None
            if scope.lookup(dotted(call.func))==('import',['sqlite3.connect']):
                db=string(call.args[0]) if len(call.args)==1 and not call.keywords else None
                if not db or not re.fullmatch(r'(?:\./)?[A-Za-z0-9_-]+\.(?:db|sqlite3?)',db):
                    continue
                handle=(db.removeprefix('./'),'connection')
            elif (isinstance(call.func,ast.Attribute) and call.func.attr=='cursor' and
                  not call.args and not call.keywords and isinstance(call.func.value,ast.Name)):
                obj=self.handles.get((scope,call.func.value.id))
                if obj and obj[1]=='connection':
                    handle=(obj[0],'cursor')
            if handle:
                self.handles[scope,name.id]=handle
                self.accepted.add(name)
                self.accepted.update(n for n in ast.walk(call.func) if isinstance(n,ast.Name))

    def pending(self, call, caller, scope):
        # An injected handle has no proven connection. Only the linker knows
        # if the snapshot actually contains a SQLite domain to protect.
        if call in self.reviewed or not call.args:
            return
        if isinstance(call.func,ast.Attribute) and call.func.attr in EXECUTE:
            self.graph.setdefault('queries',[]).append(dict(**self.at(self.src,call),
                **{'from':caller},unbound=True))
        # Preserve the client-level fallback above for nonliteral arguments.
        # The linker replaces it with table evidence at the same location
        # when the SQL can be parsed and a declared relation actually matches.
        func,bound=call.func,scope
        for _ in range(16):
            if not isinstance(func,ast.Name):
                break
            while bound and func.id not in bound.names:
                bound=bound.parent
            if not bound or func.id in bound.parameters:
                break
            func=self.strings.bindings(bound).get(func.id)
        callback=isinstance(func,ast.Name) and bound and func.id in bound.parameters
        if not callback and not (isinstance(func,ast.Attribute) and func.attr.lower() in CHANNELS):
            return
        text=self.strings.literal(scope,call.args[0])
        partial=text is None
        if partial:
            text=self.strings.prefix(scope,call.args[0])
        if not text:
            return
        arg=dict(form='statement',name='callback',value=text) if callback else hint(func.attr,text)
        if arg:
            if partial:
                arg['partial']=True
            site=self.at(self.src,call)
            if func is not call.func:
                origin=self.at(self.src,func)
                origin.pop('proof',None)
                site['proof']=dict(kind='framework',detail='Python client alias',origin=origin)
            self.graph.setdefault('queries',[]).append(dict(**site,
                **{'from':caller},unbound=True,hint=arg))

    def use(self, n, scope, caller):
        if not self.names or not isinstance(n,ast.Name):
            return False
        if n in self.accepted:
            return True
        current=scope
        while current and n.id not in current.names:
            current=current.parent
        if not current:
            return False
        if self.aio and self.aio.use(n,current,scope,caller):
            return True
        handle=self.handles.get((current,n.id))
        if not handle:
            if n.id in self.names and any(kind=='import' and value in ('sqlite3','sqlite3.connect','aiosqlite','aiosqlite.connect')
                                           for kind,value in current.names[n.id]):
                self.problem(n,'unsupported connection, alias or dynamic database name')
                return True
            return False
        db,kind=handle
        expr=self.parents.get(n)
        if (isinstance(expr,ast.withitem) and expr.context_expr is n and expr.optional_vars is None
                and kind=='connection'):
            return True
        call=self.parents.get(expr)
        if not isinstance(expr,ast.Attribute) or not isinstance(call,ast.Call) or call.func is not expr:
            self.problem(n,'escaped '+kind)
            return True
        if expr.attr in ('close','commit','rollback') or (kind=='cursor' and expr.attr in CURSOR_READS):
            return True
        if expr.attr in EXECUTE and call.args and not call.keywords:
            self.reviewed.add(call)
            sql=string(call.args[0])
            if sql is None:
                self.problem(call,'dynamic SQL requires review')
                return True
            self.graph.setdefault('queries',[]).append(dict(**self.at(self.src,call),
                **{'from':caller},sql=sql,database=db,multi=expr.attr=='executescript'))
            outer=self.parents.get(call)
            if isinstance(outer,ast.Expr):
                return True
            if isinstance(outer,ast.Attribute) and isinstance(outer.ctx,ast.Load):
                if outer.attr in ('rowcount','description','lastrowid'):
                    return True
                p=self.parents.get(outer)
                if outer.attr in CURSOR_READS and isinstance(p,ast.Call) and p.func is outer:
                    return True
            self.problem(call,'escaped statement cursor')
        else:
            self.problem(call,'unresolved '+kind+' method '+expr.attr)
        return True
