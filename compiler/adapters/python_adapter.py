"""Translate a closed CPython source snapshot. Never import a target module."""
import ast
import json
import sys
from collections import Counter
from pathlib import Path

# Reuse the repository's tested Python package index, lexical scopes, explicit
# re-export resolver and function collection. This path is in the trusted tool.
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'skills/invaria-flow/scripts'))
from facts_python import Project, Scope, Source, module_index, dotted, FUNCTIONS
sys.path.insert(0, str(Path(__file__).resolve().parent))
from ctypes_facts import Ctypes
from sqlite_facts import SQLite
from django_facts import Managers, model_declaration, ORM_NAMES
from python_payloads import Payloads
from python_bindings import DeferredCalls, Reflection, Receivers, assigned, proof
from sqlalchemy_facts import Catalog, Sessions, imported as sqlalchemy_name

sources = json.load(sys.stdin)
modules, ambiguous = module_index(sources, ())
files = {module: f for f, names in modules.items() for module in names}
packages = {module.rsplit('.', n)[0] for module in files for n in range(1, module.count('.') + 1)}
project = Project(ambiguous)
graph = dict(engine='cpython-ast@' + sys.version.split()[0], files=list(sources),
             symbols=[], exports={}, imports=[], accesses=[], calls=[], problems=[])
units, state, scopes, initializers, aliases = {}, set(), {}, set(), set()
libraries = set()
models = set()
payloads = Payloads()
shadow_django = 'django' in files or 'django' in packages
write_methods = {'clear', 'update', 'pop', 'popitem', 'setdefault', '__setitem__', '__delitem__', '__ior__'}
read_methods = {'get', 'keys', 'values', 'items', '__getitem__', '__contains__', 'copy'}
# A reference to these builtins is itself relevant. Looking only at the
# callee of ast.Call loses aliases, callbacks and container handoffs.
dynamic_builtins = {'__import__', '__builtins__', 'eval', 'exec', 'globals', 'locals', 'vars'}


def at(src, node):
    # CPython reports UTF-8 bytes. All adapter positions are one-based UTF-16.
    line = node.lineno
    before = src.lines[line - 1][:node.col_offset].decode('utf8')
    site = dict(file=src.file, line=line, end=node.end_lineno, column=1 + len(before.encode('utf-16-le')) // 2)
    evidence = proof(node) or proof(getattr(node, 'func', None))
    if evidence:
        site['proof'] = evidence
    return site


def signature(node):
    params = getattr(node, 'type_params', None)
    generics = '[' + ', '.join(map(ast.unparse, params)) + ']' if params else ''
    prefix = 'async ' if isinstance(node, ast.AsyncFunctionDef) else ''
    result = ' -> ' + ast.unparse(node.returns) if node.returns else ''
    return prefix + generics + '(' + ast.unparse(node.args) + ')' + result


def problem(src, node, msg):
    graph['problems'].append(dict(**at(src, node), message=msg))


def resolve(scope, node, *, report=True):
    name = dotted(node)
    if not name:
        return None
    kind, keys = scope.lookup(name)
    found = set()
    conflict = kind == 'ambiguous'
    for key in keys:
        targets, uncertain = project.resolve(key)
        found.update(targets)
        conflict |= uncertain
    if conflict or len(found) > 1:
        if report:
            problem(scope.src, node, 'Ambiguous Python reference ' + name)
    elif len(found) == 1 and kind in ('local', 'import'):
        return next(iter(found))


receivers = Receivers(project,resolve,problem)


def assignments(scope):
    # A transparent alias requires a single unconditional assignment.
    counts = Counter(n.id for stmt in scope.statements for n in ast.walk(stmt)
                     if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)))
    for stmt in scope.statements:
        target = assigned(stmt)
        if isinstance(target, ast.Name) and counts[target.id] == 1 and target.id not in scope.parameters:
            if scope.names[target.id] == {('dynamic', '')} and dotted(stmt.value):
                yield scope, target, stmt.value


def bind_aliases(pending):
    # The importer can precede its provider in the snapshot. Resolve a finite
    # set of declarations to a fixed point before visiting any use sites.
    pending = list(pending)
    while pending:
        deferred = []
        for scope, target, value in pending:
            key = resolve(scope, value, report=False)
            if not key:
                deferred.append((scope, target, value))
                continue
            scope.names[target.id] = {('import', key)}
            if proof(value):
                origin = at(scope.src,value)
                origin.pop('proof')
                receivers.alias_proofs[scope,target.id] = dict(proof(value), origin=origin)
            if not scope.parent:
                for prefix in scope.src.modules:
                    project.exports[prefix + '.' + target.id].add(key)
            aliases.update((value, target))
        if len(pending) == len(deferred):
            break
        pending = deferred


def declare(scope, owner=''):
    for func, name in scope.definitions:
        if not isinstance(func, FUNCTIONS):
            if func in catalog.classes:
                continue
            if scope.src.file+'::'+name in models or receivers.register(scope,func):
                declare(Scope(scope.src, func, scope, name+'.'),name)
                continue
            if owner and func.name == 'Meta' and not func.bases and not func.decorator_list:
                continue
            problem(scope.src, func, 'Class dispatch is outside the Python adapter subset')
            continue
        key = scope.src.file + '::' + name
        matches = project.index[key]
        if len(matches) != 1:
            problem(scope.src, func, 'Ambiguous definition ' + name)
            continue
        sid = key.replace('::', '#')
        graph['symbols'].append(dict(**at(scope.src, func), id=sid, kind='function',
                                     signature=signature(func), signatureKind='syntax',
                                     name=name, doc=ast.get_docstring(func) or ''))
        if not scope.parent and not name.startswith('_'):
            graph['exports'][sid] = sid
        local = Scope(scope.src, func, scope.parent if owner else scope, name + '.<locals>.', owner=owner)
        scopes[func] = (local, sid)
        payloads.function(local, func)
        declare(local)


for file, body in sources.items():
    src = Source(file, body, modules[file])
    try:
        tree = ast.parse(body, filename=file)
        compile(tree, file, 'exec', dont_inherit=True)  # semantic checks, no execution
    except (SyntaxError, ValueError, RecursionError) as err:
        line = max(1, min(len(src.lines), getattr(err, 'lineno', 1) or 1))
        graph['problems'].append(dict(file=file, line=line, column=1,
                                      message='Python syntax: ' + getattr(err, 'msg', type(err).__name__)))
        continue
    if 'getattr' in body or 'setattr' in body:
        Reflection(src, tree)
    scope = Scope(src, tree)
    units[file] = (tree, scope)
    project.collect(scope)
    for stmt in tree.body:
        if model_declaration(scope, stmt, shadow_django):
            name = stmt.name
            key = file+'::'+name
            if key in state or len(scope.names[name]) > 1:
                problem(src, stmt, 'Ambiguous Django model ' + name)
                continue
            if len(stmt.bases) != 1 or stmt.decorator_list or stmt.keywords:
                problem(src, stmt, 'Custom Django model base or decorator requires review')
            for member in stmt.body:
                if getattr(assigned(member),'id',None) == 'objects':
                    problem(src, member, 'Custom Django manager requires review')
            state.add(key)
            models.add(key)
            for prefix in modules[file]:
                project.index[prefix+'.'+name].append(key)
            project.index[key].append(key)
            sid = key.replace('::','#')
            graph['symbols'].append(dict(**at(src, stmt), id=sid, name=name, kind='state',
                                         storage='django-model', doc=ast.get_docstring(stmt) or ''))
            if not name.startswith('_'):
                graph['exports'][sid] = sid
            continue
        target = assigned(stmt)
        if not isinstance(target, ast.Name):
            continue
        val = stmt.value
        if not (isinstance(val, ast.Dict) or (isinstance(val, ast.Call) and dotted(val.func) == 'dict' and 'dict' not in scope.names)):
            continue
        name = target.id
        key = file + '::' + name
        if key in state or len(scope.names[name]) > 1:
            problem(src, target, 'Ambiguous dictionary binding ' + name)
            continue
        state.add(key)
        initializers.add(target)
        scope.names[name] = {('local', name)}
        for prefix in modules[file]:
            project.index[prefix + '.' + name].append(key)
        project.index[key].append(key)
        sid = key.replace('::', '#')
        payloads.initial.append((sid, scope, val))
        graph['symbols'].append(dict(**at(src, target), id=sid, name=name, kind='state', doc=''))
        if not name.startswith('_'):
            graph['exports'][sid] = sid

catalog = Catalog(units, files, packages, problem)
for stmt, (scope, site, name, key, value) in catalog.nodes.items():
    is_store = value.tag in ('table', 'model')
    if key in state or project.index[key]:
        problem(scope.src, site, 'Ambiguous SQLAlchemy binding '+name)
        continue
    if is_store:
        state.add(key)
    initializers.add(site)
    for prefix in scope.src.modules:
        project.index[prefix+'.'+name].append(key)
    project.index[key].append(key)
    sid = key.replace('::','#')
    symbol = dict(**at(scope.src, site), id=sid, name=name, kind='state' if is_store else 'value',
                  storage='sqlalchemy-'+value.tag, doc=ast.get_docstring(stmt) or '' if isinstance(stmt,ast.ClassDef) else '')
    if is_store:
        symbol['table'] = value.op
    if value.db:
        symbol['database'] = value.db
    graph['symbols'].append(symbol)
    if not name.startswith('_'):
        graph['exports'][sid] = sid

for tree, scope in units.values():
    # The general resolver treats all augmented assignments as rebindings.
    # In-place dict union on a directly imported module-level dictionary
    # preserves identity. Verify that removing just those stores would leave
    # one unambiguous import, including in branches and exception handlers.
    merges = {s for s in tree.body if isinstance(s, ast.AugAssign)
              and isinstance(s.op, ast.BitOr) and isinstance(s.target, ast.Name)}
    if not merges:
        continue
    plain = Scope(scope.src, ast.Module(body=[ast.Expr(value=s.value) if s in merges else s
                                              for s in tree.body], type_ignores=[]))
    for stmt in merges:
        name = stmt.target.id
        bindings = plain.names.get(name, ())
        if len(bindings) == 1 and next(iter(bindings))[0] == 'import':
            key = resolve(plain, stmt.target, report=False)
            if key in state and key not in models:
                scope.names[name] = set(bindings)

bind_aliases(item for _, scope in units.values() for item in assignments(scope))
for tree, scope in units.values():
    declare(scope)
declared = {s['id']:s for s in graph['symbols']}
deferred_calls = DeferredCalls(scopes)
nonreceivers = state | set(catalog.values)
for tree, scope in units.values():
    receivers.index(scope)
    # Preserve the public name on a package facade; point it at the definition.
    for name, bindings in scope.names.items():
        if len(bindings) == 1 and not name.startswith('_'):
            origin, key = next(iter(bindings))
            if origin == 'import':
                choices = project.targets(key)
                if len(choices) == 1 and choices[0].replace('::','#') in declared:
                    graph['exports'][scope.src.file + '#' + name] = choices[0].replace('::', '#')


class Visitor(ast.NodeVisitor):
    def __init__(self, tree, scope):
        self.src = scope.src
        self.parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
        self.scope, self.caller = scope, self.src.file + '#<module>'
        self.native = Ctypes(scope, files, graph, at, problem, libraries)
        self.sqlite = SQLite(scope, files, graph, at, problem, self.parents)
        self.orm = Managers(models, self.parents, graph, at)
        self.sessions = Sessions(catalog, self.parents, graph, at, resolve, self.sqlite)
        self.sessions.inspect(scope, self.caller)
        self.visit(tree)

    def visit_Global(self, n):
        problem(self.src, n, 'Global or nonlocal rebinding requires review')

    visit_Nonlocal = visit_Global

    def visit_FunctionDef(self, n):
        if n not in scopes:
            return
        for dec in n.decorator_list:
            problem(self.src, dec, 'Decorated function requires review')
        # Defaults and annotations belong to the enclosing scope.
        self.visit(n.args)
        if n.returns:
            self.visit(n.returns)
        previous = self.scope, self.caller
        self.scope, self.caller = scopes[n]
        bind_aliases(assignments(self.scope))
        receivers.index(self.scope)
        self.sqlite.register(self.scope)
        self.orm.parameters(self.scope, n, project, problem)
        self.sessions.inspect(self.scope, self.caller, n)
        # Closures capture by name and can see a handle bound after the nested
        # function was declared. Finish indexing the parent body first.
        for stmt in n.body:
            if not isinstance(stmt, FUNCTIONS):
                self.visit(stmt)
        for stmt in n.body:
            if isinstance(stmt, FUNCTIONS):
                self.visit(stmt)
        self.scope, self.caller = previous

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ImportFrom(self, n):
        prefix = self.src.package[:len(self.src.package) + 1 - n.level] if n.level else ()
        module = '.'.join(part for part in (*prefix, n.module) if part)
        if not n.level and module in ('__future__', 'typing'):
            return
        for alias in n.names:
            if alias in self.sqlite.imports or alias in catalog.imports:
                continue
            if not shadow_django and not n.level and alias.name in ORM_NAMES.get(module, ()):
                continue
            if alias.name == '*' or n.level > len(self.src.package):
                problem(self.src, n, 'Unresolved Python import ' + module)
            elif module + '.' + alias.name in files:
                continue
            elif module in files and project.targets(module + '.' + alias.name):
                self.dependency(n, files[module], alias.name)
            else:
                problem(self.src, n, 'Unresolved Python import ' + module + '.' + alias.name)

    def visit_Import(self, n):
        for alias in n.names:
            if alias in catalog.imports:
                continue
            if not shadow_django and alias.name == 'django.db.models' and alias.asname:
                continue
            if alias not in self.native.imports and alias not in self.sqlite.imports and alias.name not in files:
                problem(self.src, n, 'Unresolved Python module ' + alias.name)

    def dependency(self, node, file, name):
        if file != self.src.file:
            graph['imports'].append(dict(**at(self.src, node), target=file, names=[name]))

    def dynamic_module(self, node, parent, module):
        site = at(self.src, node)
        names = getattr(parent, '_invaria_options', ())
        if names and parent.args[0] is node:
            options = {}
            for name in names:
                matches = project.targets(module+'.'+name)
                if len(matches)!=1:
                    break
                target = declared.get(matches[0].replace('::','#'))
                if not target or target['kind']!='function':
                    break
                options[target['id']] = {k:target[k] for k in ('name','file','line','column','end')}
            if len(options)==len(names):
                site['proof'] = dict(kind='reflection', detail='getattr', origin=at(self.src,parent.args[1]),
                    candidates=[options[k] for k in sorted(options)])
        graph['problems'].append(dict(**site, message='Dynamic module access'))

    def visit_Call(self, n):
        if dotted(n.func) == 'importlib.import_module':
            problem(self.src, n, 'Dynamic code or namespace access')
        handled, target = receivers.call(self.scope,n,self.parents,nonreceivers)
        if not handled:
            target = resolve(self.scope, n.func, report=False)
        if isinstance(n.func,ast.Name):
            scope=self.scope
            while scope and n.func.id not in scope.names:
                scope=scope.parent
            if evidence:=receivers.alias_proofs.get((scope,n.func.id)):
                n._invaria_proof=evidence
        if target and target not in state and target not in catalog.values and target.replace('::','#') in declared:
            deferred_calls.record(self.scope, n, target.replace('::','#'), self.parents, graph, self.caller, at)
        self.generic_visit(n)
        # SQLAlchemy owns the declarative Table and lightweight table slots.
        # They are not uses of an injected, unknown query builder.
        if not (isinstance(n.func,ast.Attribute) and n.func.attr in ('Table','table') and
                sqlalchemy_name(self.scope,n.func) in ('sqlalchemy.Table','sqlalchemy.table')):
            self.sqlite.pending(n,self.caller,self.scope)

    def visit_Name(self, n):
        if isinstance(n.ctx, ast.Load):
            if isinstance(n, ast.Name) and n.id in dynamic_builtins and self.scope.lookup(n.id)[0] == 'unknown':
                problem(self.src, n, 'Dynamic code or namespace access')
            elif isinstance(n, ast.Attribute) and n.attr in ('__globals__', '__builtins__'):
                problem(self.src, n, 'Dynamic namespace access')
        if self.sqlite.use(n, self.scope, self.caller):
            return
        if self.native.use(n, self.scope, self.caller, self.parents):
            return
        if n in initializers or n in aliases:
            return
        parent = self.parents[n]
        kind, paths = self.scope.lookup(dotted(n))
        if kind == 'import' and paths and (paths[0] in files or paths[0] in packages):
            if not isinstance(parent, ast.Attribute):
                self.dynamic_module(n,parent,paths[0])
            else:
                qualified = paths[0] + '.' + parent.attr
                if qualified not in files and qualified not in packages:
                    if not project.targets(qualified):
                        problem(self.src, parent, 'Unresolved Python member ' + qualified)
                    if paths[0] in files:
                        self.dependency(parent, files[paths[0]], parent.attr)
        target = resolve(self.scope, n)
        if target in catalog.values:
            return
        if self.orm.use(self.scope, self.caller, n, target):
            return
        if target not in state:
            receivers.use(self.scope,n,parent,self.parents,target)
            if (target and target.replace('::','#') in declared and isinstance(n.ctx, ast.Load)
                    and not (isinstance(parent,ast.Call) and parent.func is n)):
                graph.setdefault('references',[]).append(dict(**at(self.src,n), context='callback',
                    container=dotted(n),to=target.replace('::','#'),**{'from':self.caller}))
            return
        operation, method = 'unknown', '?'
        if isinstance(n,ast.Attribute) and isinstance(n.ctx,(ast.Store,ast.Del)):
            operation, method = 'write', 'setattr' if isinstance(n.ctx,ast.Store) else 'delattr'
            # A replacement invalidates other uses of the original binding.
            if not proof(n):
                problem(self.src,n,'Python module state is rebound')
        elif isinstance(parent, ast.Subscript) and parent.value is n:
            if isinstance(parent.ctx, ast.Load):
                # A second subscript or attribute can mutate a nested value.
                outer = self.parents[parent]
                if not isinstance(outer, (ast.Subscript, ast.Attribute)) or outer.value is not parent:
                    operation, method = 'read', '__getitem__'
            elif isinstance(parent.ctx, ast.Del):
                operation, method = 'write', '__delitem__'
            else:
                operation, method = 'write', '__setitem__'
        elif isinstance(parent, ast.Attribute) and parent.value is n:
            call = self.parents[parent]
            method = parent.attr
            if isinstance(call, ast.Call) and call.func is parent:
                if method in write_methods:
                    operation = 'write'
                if method in read_methods:
                    operation = 'read'
        elif isinstance(parent, ast.AugAssign) and parent.target is n:
            operation, method = 'write', '__ior__'
        elif isinstance(parent, ast.Call) and dotted(parent.func) == 'len' and self.scope.lookup('len')[0] == 'unknown':
            operation, method = 'read', '__len__'
        elif isinstance(parent, ast.Compare) and parent.comparators == [n] and isinstance(parent.ops[0], (ast.In, ast.NotIn)):
            operation, method = 'read', '__contains__'
        graph['accesses'].append(dict(**at(self.src, parent if proof(parent) else n), binding=target.replace('::','#'),
                                      kind=operation, method=method, **{'from':self.caller}))
        payloads.observe(graph['accesses'][-1], self.scope, parent, self.parents)

    def visit_Attribute(self, n):
        self.visit_Name(n)
        self.visit(n.value)


for tree, scope in units.values():
    Visitor(tree, scope)

receivers.finish(graph)
payloads.finish(graph['accesses'])
print(json.dumps(graph, ensure_ascii=True))
