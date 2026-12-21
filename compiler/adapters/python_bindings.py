"""Normalize only source-proven builtin lookups, retaining physical coordinates."""

import ast
from collections import Counter
from facts_python import Scope


def assigned(stmt):
    if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
        return stmt.targets[0]
    if isinstance(stmt, ast.AnnAssign):
        return stmt.target


def counts(scope):
    """Count rebindings once per lexical scope for all Python consumers."""
    cached = getattr(scope, '_invaria_changes', None)
    if cached is not None:
        return cached
    changes = Counter()
    pending = list(scope.statements)
    while pending:
        n = pending.pop()
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            # Defaults, annotations and decorators run in the outer scope.
            # A nested local does not change its namesake here. A declaration
            # of global/nonlocal still invalidates proof of a stable value.
            for node in ast.walk(n):
                if isinstance(node, (ast.Global, ast.Nonlocal)):
                    changes.update(node.names)
            for key, value in ast.iter_fields(n):
                if key != 'body':
                    if isinstance(value, list):
                        pending.extend(e for e in value if isinstance(e, ast.AST))
                    elif isinstance(value, ast.AST):
                        pending.append(value)
            continue
        if isinstance(n, ast.comprehension):
            pending.extend([n.iter, *n.ifs])  # keep enclosing walrus bindings
            continue
        if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)):
            changes[n.id] += 1
        # These targets are strings in the CPython AST. Repeated dynamic
        # bindings otherwise collapse to one entry in Scope.names.
        elif isinstance(n, (ast.MatchAs, ast.MatchStar, ast.ExceptHandler)) and n.name:
            changes[n.name] += 1
        elif isinstance(n, ast.MatchMapping) and n.rest:
            changes[n.rest] += 1
        pending.extend(ast.iter_child_nodes(n))
    scope._invaria_changes = changes
    return changes


def unconditional(body):
    for stmt in body:
        yield stmt
        if isinstance(stmt, (ast.With, ast.AsyncWith)):
            yield from unconditional(stmt.body)


def proof(node):
    return getattr(node, '_invaria_proof', None)


def named_receiver(node):
    # Preserve the whole expression, including each call and its arguments.
    # Binding and effects remain the responsibility of the normal AST walk.
    for _ in range(32):
        if isinstance(node, ast.Name):
            return True
        if isinstance(node, ast.Call):
            node = node.func
        elif isinstance(node, ast.Attribute):
            node = node.value
        else:
            return False
    return False


class StringValues:
    """Track source constants without reading files, imports, or live objects."""

    def __init__(self, limit=512):
        self.constants = {}
        self.memo = {}
        self.limit = limit

    def prefix(self, scope, expr):
        # For unknown-client review only. A prefix is never valid for
        # method resolution, a concrete query or a declared table binding.
        for _ in range(16):
            if isinstance(expr, ast.Name):
                while scope and expr.id not in scope.names:
                    scope = scope.parent
                if not scope:
                    return
                expr = self.bindings(scope).get(expr.id)
            elif isinstance(expr, ast.JoinedStr) and expr.values:
                return self.literal(scope, expr.values[0])
            elif isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.Add):
                part = self.literal(scope, expr.left)
                if part:
                    return part
                expr = expr.left
            else:
                return

    def bindings(self, scope):
        if scope not in self.constants:
            changes = counts(scope)
            self.constants[scope] = {
                name.id: stmt.value
                for stmt in unconditional(scope.statements)
                if isinstance(name := assigned(stmt), ast.Name)
                and changes[name.id] == 1
                and name.id not in scope.parameters
                and len(scope.names[name.id]) == 1
            }
        return self.constants[scope]

    def literal(self, scope, expr, depth=0):
        if depth > 32 or scope is None:
            return None
        if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
            return expr.value
        if expr in self.memo:
            return self.memo[expr]
        self.memo[expr] = None
        value = None
        if isinstance(expr, ast.Name):
            while scope and expr.id not in scope.names:
                scope = scope.parent
            if not scope:
                return None
            source = self.bindings(scope).get(expr.id)
            if source:
                value = self.literal(scope, source, depth + 1)
        elif isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.Add):
            a = self.literal(scope, expr.left, depth + 1)
            b = self.literal(scope, expr.right, depth + 1)
            if a is not None and b is not None and len(a) + len(b) <= self.limit:
                value = a + b
        elif isinstance(expr, ast.JoinedStr):
            parts, length = [], 0
            for item in expr.values:
                if isinstance(item, ast.FormattedValue):
                    if item.conversion != -1 or item.format_spec is not None:
                        return None
                    item = item.value
                part = self.literal(scope, item, depth + 1)
                if part is None or length + len(part) > self.limit:
                    return None
                parts.append(part)
                length += len(part)
            value = ''.join(parts)
        self.memo[expr] = value
        return value


class Reflection(StringValues, ast.NodeTransformer):
    def __init__(self, src, tree):
        self.src = src
        self.scope = Scope(src, tree)
        super().__init__()
        self.class_scopes = set()
        self.aliases = {
            name.id
            for stmt in ast.walk(tree)
            if isinstance(name := assigned(stmt), ast.Name) and isinstance(stmt.value, ast.Name)
        }
        self.visit(tree)

    def nested(self, n):
        previous = self.scope
        # A method does not close over attributes from its class namespace.
        self.scope = Scope(self.src, n, previous.parent if previous in self.class_scopes else previous)
        if isinstance(n, ast.ClassDef):
            self.class_scopes.add(self.scope)
        n.body[:] = [self.visit(stmt) for stmt in n.body]
        self.scope = previous
        return n

    visit_FunctionDef = visit_AsyncFunctionDef = visit_ClassDef = nested

    # Do not use the surrounding bindings in an implicit nested scope.
    def visit_Lambda(self, n):
        return n

    visit_ListComp = visit_DictComp = visit_SetComp = visit_GeneratorExp = visit_Lambda

    def builtin(self, expr, expected):
        # Follow immutable aliases in the scope in which each was bound.
        # A class attribute, argument, conditional assignment or an import
        # with the same name is not evidence for the Python builtin.
        scope = self.scope
        for _ in range(16):
            if not isinstance(expr, ast.Name):
                return False
            if expr.id != expected and expr.id not in self.aliases:
                return False
            while scope and expr.id not in scope.names:
                scope = scope.parent
            if not scope:
                return expr.id == expected
            value = self.bindings(scope).get(expr.id)
            if not value or (value.lineno, value.col_offset) >= (expr.lineno, expr.col_offset):
                return False
            expr = value
        return False

    def attribute(self, call, function, count):
        if not (
            isinstance(call, ast.Call)
            and isinstance(call.func, ast.Name)
            and len(call.args) == count
            and not call.keywords
            and self.builtin(call.func, function)
        ):
            return None
        obj, key = call.args[:2]
        if not named_receiver(obj):
            return None
        # A library handle has its own calling convention and prototype
        # checker. Do not rewrite indirect foreign symbol selection.
        scope = self.scope
        while scope:
            if scope.star or any(
                kind == 'import' and path.split('.')[0] == 'ctypes'
                for bindings in scope.names.values()
                for kind, path in bindings
            ):
                return None
            scope = scope.parent
        name = self.literal(self.scope, key)
        if not name or not name.isidentifier():
            # Keep the condition in the AST. It can have effects of its own.
            # A tuple of literal names is an obligation, never a call edge.
            if function == 'getattr' and isinstance(key, ast.IfExp) and isinstance(obj, ast.Name):
                names = [self.literal(self.scope, arm) for arm in (key.body, key.orelse)]
                if all(k and k.isidentifier() for k in names) and len(set(names)) == 2:
                    call._invaria_options = names
            return None
        attr = ast.Attribute(value=obj, attr=name, ctx=ast.Load() if count == 2 else ast.Store())
        via = '' if call.func.id == function else ' via ' + call.func.id
        attr._invaria_proof = dict(kind='reflection', detail=function + via + ' · ' + name)
        return ast.copy_location(attr, call)

    def visit_Call(self, n):
        self.generic_visit(n)
        return self.attribute(n, 'getattr', 2) or n

    def visit_Expr(self, n):
        self.generic_visit(n)
        target = self.attribute(n.value, 'setattr', 3)
        if target:
            return ast.copy_location(ast.Assign(targets=[target], value=n.value.args[2]), n)
        return n


class Receivers:
    """Only plain classes with ordinary instance methods and a default constructor.

    We never infer identity from type hints or from the set of known subclasses.
    An escaping receiver can be monkey-patched, so it invalidates the proof.
    """

    def __init__(self, project, resolve, problem):
        self.project, self.resolve, self.problem = project, resolve, problem
        self.classes = {}
        self.methods = set()
        self.unstable = set()
        self.bindings = {}
        self.bound = set()
        self.alias_proofs = {}

    def register(self, scope, node):
        if (
            scope.parent
            or node not in scope.direct
            or node.bases
            or node.keywords
            or node.decorator_list
            or getattr(node, 'type_params', None)
            or len(scope.names[node.name]) != 1
        ):
            return False
        key = scope.src.file + '::' + node.name
        methods = {}
        for stmt in node.body:
            if isinstance(stmt, ast.Pass) or (
                isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant)
            ):
                continue
            if (
                not isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef))
                or stmt.decorator_list
                or stmt.name.startswith('__')
                or stmt.name in methods
            ):
                return False
            args = stmt.args
            if (
                not (args.posonlyargs or args.args)
                or args.vararg
                or args.kwarg
                or args.kwonlyargs
                or args.defaults
            ):
                return False
            methods[stmt.name] = len(args.posonlyargs) + len(args.args) - 1
        if key in self.classes or self.project.index[key]:
            return False
        self.classes[key] = methods
        self.methods.update(methods)
        self.project.index[key].append(key)
        for mod in scope.src.modules:
            self.project.index[mod + '.' + node.name].append(key)
        return True

    def concrete(self, scope, node):
        if not self.classes:
            return
        if isinstance(node, ast.Call) and not node.args and not node.keywords:
            key = self.resolve(scope, node.func, report=False)
            if key in self.classes:
                return key
        if isinstance(node, ast.Name):
            while scope and node.id not in scope.names:
                scope = scope.parent
            if not scope or scope.star or len(scope.names[node.id]) != 1:
                return
            kind, owner = next(iter(scope.names[node.id]))
            if kind == 'self':
                key = scope.src.file + '::' + owner
                if key in self.classes:
                    return key
            return self.bindings.get((scope, node.id))

    def index(self, scope):
        if not self.classes:
            return
        changes = counts(scope)
        for stmt in scope.statements:
            var = assigned(stmt)
            if (
                not isinstance(var, ast.Name)
                or changes[var.id] != 1
                or var.id in scope.parameters
                or len(scope.names[var.id]) != 1
            ):
                continue
            key = self.concrete(scope, stmt.value)
            if key:
                self.bindings[scope, var.id] = key
                self.bound.add(stmt.value)

    def call(self, scope, node, parents, skip):
        """Return (handled, symbol). Use the invocation's coordinates even for aliases."""
        if not self.classes:
            return False, None
        func = node.func
        key = self.concrete(scope, node)
        if key:
            parent = parents[node]
            if node not in self.bound and not (isinstance(parent, ast.Attribute) and parent.value is node):
                self.invalidate(scope.src, node, key)
            return True, None
        if not isinstance(func, ast.Attribute):
            return False, None
        key = self.concrete(scope, func.value)
        if key:
            if (
                self.classes[key].get(func.attr) != len(node.args)
                or node.keywords
                or any(isinstance(x, ast.Starred) for x in node.args)
            ):
                self.problem(scope.src, node, 'Unresolved Python instance method ' + func.attr)
                return True, None
            if not proof(func):
                node._invaria_proof = dict(kind='dispatch', detail=key.split('::')[-1] + '.' + func.attr)
            return True, key + '.' + func.attr
        if func.attr in self.methods:
            ref = self.resolve(scope, func.value, report=False)
            if ref not in skip and not self.resolve(scope, func, report=False):
                self.problem(scope.src, node, 'Unresolved Python dispatch ' + func.attr)
                return True, None
        return False, None

    def invalidate(self, src, node, key):
        self.problem(src, node, 'Python receiver may escape or change ' + key.split('::')[-1])
        self.unstable.update(key + '.' + method for method in self.classes[key])

    def use(self, scope, node, parent, parents, target):
        if target in self.classes:
            if not (
                isinstance(parent, ast.Call) and parent.func == node and not parent.args and not parent.keywords
            ):
                self.invalidate(scope.src, node, target)
        elif key := self.concrete(scope, node):
            if node in self.bound or not isinstance(node.ctx, ast.Load):
                return
            if isinstance(parent, ast.Attribute) and isinstance(parent.ctx, ast.Load):
                call = parents[parent]
                if isinstance(call, ast.Call) and call.func == parent:
                    return
            self.invalidate(scope.src, node, key)
        elif target and isinstance(node, ast.Attribute) and not isinstance(node.ctx, ast.Load):
            self.unstable.add(target)
            self.problem(scope.src, node, 'Replaced Python module member ' + node.attr)

    def finish(self, graph):
        if self.unstable:
            changed = {key.replace('::', '#') for key in self.unstable}
            graph['calls'][:] = [c for c in graph['calls'] if c['to'] not in changed]


class DeferredCalls:
    """Separate construction of a coroutine or generator from its execution.

    Only follow a single local consumer. A global cache, task hand-off or
    repeated use is a reference, never proof of synchronous execution.
    """

    def __init__(self, scopes):
        self.deferred = {}
        self.reads = {}
        for fn, (_, symbol) in scopes.items():
            if self.generates(fn.body):
                kind = 'async generator' if isinstance(fn, ast.AsyncFunctionDef) else 'generator'
            elif isinstance(fn, ast.AsyncFunctionDef):
                kind = 'coroutine'
            else:
                continue
            self.deferred[symbol] = kind

    @staticmethod
    def generates(body):
        pending = list(body)
        while pending:
            item = pending.pop()
            if isinstance(item, (ast.Yield, ast.YieldFrom)):
                return True
            if not isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)):
                pending.extend(ast.iter_child_nodes(item))
        return False

    def consumer(self, scope, stmt, parents):
        name = assigned(stmt)
        if not scope.parent or not isinstance(name, ast.Name) or name.id in scope.parameters:
            return
        if scope not in self.reads:
            changes = counts(scope)
            direct = set(unconditional(scope.statements))
            singles = {}
            for st in scope.statements:
                for node in ast.walk(st):
                    if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
                        singles[node.id] = None if node.id in singles else node
            self.reads[scope] = changes, direct, singles
        changes, direct, singles = self.reads[scope]
        if stmt not in direct or changes[name.id] != 1 or len(scope.names[name.id]) != 1:
            return
        read = singles.get(name.id)
        if not read or (read.lineno, read.col_offset) <= (stmt.lineno, stmt.col_offset):
            return
        # Exclude conditionals, closures, loops and implicit comprehension scopes.
        current = read
        while current is not None and not isinstance(current, ast.stmt):
            if isinstance(
                current, (ast.Lambda, ast.IfExp, ast.ListComp, ast.DictComp, ast.SetComp, ast.GeneratorExp)
            ):
                return
            current = parents.get(current)
        if current in direct:
            return read

    def record(self, scope, call, symbol, parents, graph, caller, at):
        site = at(scope.src, call)
        # Preserve the established serialized order of synchronous call facts.
        edge = {'to': symbol, 'from': caller}
        kind = self.deferred.get(symbol)
        if not kind:
            graph['calls'].append(dict(**site, **edge))
            return
        current = call
        for _ in range(16):
            parent = parents.get(current)
            if isinstance(parent, ast.Expr):
                return
            if isinstance(parent, ast.Attribute) and parent.attr == 'close':
                outer = parents.get(parent)
                if (
                    isinstance(outer, ast.Call)
                    and outer.func is parent
                    and not outer.args
                    and not outer.keywords
                ):
                    return
            if isinstance(parent, (ast.Assign, ast.AnnAssign)) and parent.value is current:
                current = self.consumer(scope, parent, parents)
                if current:
                    continue
                break
            if (
                isinstance(parent, ast.Await)
                and kind == 'coroutine'
                or isinstance(parent, ast.YieldFrom)
                and kind == 'generator'
                or isinstance(parent, ast.For)
                and parent.iter is current
                and kind == 'generator'
                or isinstance(parent, ast.AsyncFor)
                and parent.iter is current
                and kind == 'async generator'
            ):
                verb = 'await' if isinstance(parent, ast.Await) else 'iterate'
                dispatch = site.pop('proof', None)
                origin = at(scope.src, parent)
                evidence = dict(kind='dispatch', detail='Python · ' + verb + ' ' + kind, origin=site)
                if dispatch:
                    evidence['kind'] = dispatch['kind']
                    evidence['detail'] += ' · ' + dispatch['detail']
                    if 'origin' in dispatch:
                        evidence['spelling'] = dispatch['origin']
                origin['proof'] = evidence
                graph['calls'].append(dict(**origin, **edge))
                return
            break
        graph.setdefault('references', []).append(
            dict(**site, **edge, context='callback', container=kind + ' · ' + symbol.split('#', 1)[1])
        )
