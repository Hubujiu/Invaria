"""Produce syntax facts about first-class values without executing them."""
import ast
from hashlib import sha256
from .locations import Uses
from .return_guards import returning
from . import branches, paths
from .bindings import binding, origin


def key(node):
    if isinstance(node, ast.Constant):
        if type(node.value) is str or type(node.value) is int and abs(node.value) < 2**53:
            return {'key': node.value}
    return {}


def saved_calls(scope):
    """Index uses under an earlier, unique assignment in the same suite.

    A nested assignment cannot become a scope initializer. Only explicit
    consumers may use the index. A nested statement has its own suite, but
    its test, iterable and other eagerly evaluated expressions belong here.
    """
    pending, uses, possible = [scope.flow.node.body], {}, set()
    while pending:
        created = {}
        for stmt in pending.pop():
            nodes = [stmt]
            while nodes:
                n = nodes.pop()
                if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef,
                                  ast.Lambda, ast.GeneratorExp)):
                    continue
                if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load) and n.id in created:
                    uses[n] = created[n.id]
                for _, child in ast.iter_fields(n):
                    if isinstance(child, ast.AST):
                        nodes.append(child)
                    elif isinstance(child, list) and child:
                        if isinstance(child[0], ast.stmt):
                            pending.append(child)
                        else:
                            nodes.extend(part for part in child if isinstance(part, ast.AST))
            if isinstance(stmt, ast.Assign):
                targets = stmt.targets
            elif isinstance(stmt, ast.AnnAssign):
                targets = [stmt.target]
            else:
                continue
            value = stmt.value
            if isinstance(value, ast.Call):
                source = value
            elif isinstance(value, ast.Name):
                source = created.get(value.id, value if value.id in scope.initializers else None)
            else:
                continue
            for name in targets:
                if not isinstance(name, ast.Name):
                    continue
                possible.add(name.id)
                if (source is not None and len(scope.scope.names[name.id]) == 1
                        and name.id not in scope.flow.outer_writes):
                    created[name.id] = source
    return uses, possible


class Transfers:
    def __init__(self, scope, node, at, rows, outer_writes, syntax):
        self.scope, self.node, self.at, self.rows = scope, node, at, rows
        self.syntax = syntax
        self.outer_writes = outer_writes
        self.methods = {}
        self.assignments = {}
        self.descriptors, self.static_methods = {}, {}
        self.bound_decorator = False
        self.awaited_calls = set()
        self.saved_calls = None
        self.instance = False
        self.missing_results = []
        self.uses = Uses(self)

    def receiver(self, declaration):
        # The lexical owner of the first argument can nominate a method.
        # A subclass, descriptor or instance replacement can still override it.
        args = self.node.args.posonlyargs + self.node.args.args
        if not args or (self.node.decorator_list and not self.bound_decorator) or declaration.scope.star:
            return
        self.instance = True
        self.uses.fields = declaration.slots
        self.uses.handles = {item.handle for item in declaration.slots.values() if item.handle}
        self.methods = declaration.methods
        self.descriptors = declaration.descriptors
        self.static_methods = declaration.static_methods

    def emit(self, n, kind, value, **extra):
        if value:
            if kind in ('invoke','receiver') or kind=='argument' and extra.get('declared'):
                expr = self.scope.scope.src.expr(n)[:360]
                extra['expressionHash'] = sha256(expr.encode()).hexdigest()
            self.rows.append({**self.at(n), 'from': self.scope.caller, 'kind': kind, 'value': value, **extra})

    def symbol(self, node):
        if not isinstance(node, (ast.Name, ast.Attribute)):
            return
        ref = self.scope.shape(node)
        if not ref.get('chain') and not ref.get('dynamic') and ref.get('target'):
            result = {'symbol': ref['target']}
            if ref.get('targetFile'):
                result['imported'] = True
            return result

    def implementation(self, node):
        """An open callee and the positional slots bound before the call."""
        scope, node = origin(self.scope,node)
        if isinstance(node,ast.Attribute):
            method = scope.instance_method(node.value,node.attr)
            if method:
                return method, 0 if method in scope.providers.static else 1
        elif isinstance(node,ast.Name):
            while scope:
                if node.id in scope.masked or scope.scope.star or node.id in self.outer_writes:
                    return
                if node.id in scope.scope.names:
                    impl = scope.implementations.get(node.id)
                    if impl and (len(scope.scope.names[node.id]) > 1 or node.id in scope.contexts):
                        return scope.defs[impl]['id'], 0
                    return
                scope = scope.parent

    def saved(self, node, site=None):
        """A missing or competing producer cannot establish an execution."""
        scope = self.scope
        if (not isinstance(node, ast.Name) or node.id in scope.initializers
                or node.id not in scope.scope.names or node.id in scope.masked
                or node.id in scope.scope.parameters and len(scope.scope.names[node.id]) == 1):
            return node
        if self.saved_calls is None:
            self.saved_calls = saved_calls(scope)
        uses, possible = self.saved_calls
        if node in uses and binding(scope, node.id) is scope:
            return uses[node]
        if site is not None and node.id in possible:
            scope.unresolved_resume(site)
        return node

    def producer(self, node, value, scope=None):
        if value and value.get('result'):
            owner, expr = origin(scope or self.scope,node)
            for _ in range(12):
                if owner is not self.scope or not (path := paths.derived(self,expr)):
                    break
                owner, expr = origin(owner,path[0])
            if isinstance(expr,ast.Call) and owner.caller == self.scope.caller:
                return dict(producerSite=self.at(expr))
        return {}

    def deferred_source(self, node, depth=0):
        # A consumer needs a value slot. A bare declaration or a path
        # projection cannot identify a generator or coroutine instance.
        value = self.value(node,depth)
        if value and not value.get('resourceKind') and ('result' in value or 'owner' in value or 'registry' in value):
            return value

    def value(self, node, depth=0):
        if node is None or depth > 12:
            return
        if isinstance(node,ast.Lambda):
            return dict(symbol=self.scope.anonymous_decl(node)[1]['id'],declared=True)
        if isinstance(node,ast.Await):
            source = self.deferred_source(node.value,depth+1)
            if source and not source.get('awaited'):
                return dict(source,awaited=True)
            return
        if isinstance(node,ast.Name):
            owner = binding(self.scope,node.id)
            if owner and node.id in owner.context_bindings:
                return
        direct = self.symbol(node)
        if direct:
            return direct
        if isinstance(node, ast.Name):
            name, scope = node.id, self.scope
            while scope:
                if name in scope.masked or scope.scope.star or name in self.outer_writes:
                    return
                if name in scope.scope.names:
                    if len(scope.scope.names[name]) != 1:
                        impl = scope.implementations.get(name)
                        if impl:
                            return dict(symbol=scope.defs[impl]['id'], declared=True)
                        return
                    if name in scope.scope.parameters:
                        params = scope.flow.node.args
                        if name in scope.positions:
                            index = scope.positions[name]
                            result = dict(owner=scope.parameter_owner, index=index, stable=True)
                            if index >= len(params.posonlyargs):
                                result['keyword'] = name
                            return result
                        if name in {p.arg for p in params.kwonlyargs}:
                            # Keyword-only slots have no positional index.
                            return dict(owner=scope.parameter_owner, index=name, stable=True)
                        return
                    impl = scope.implementations.get(name)
                    if impl and impl.decorator_list:
                        return dict(symbol=scope.defs[impl]['id'], declared=True)
                    initial = scope.initializers.get(name)
                    if initial is None or (scope is self.scope and
                            (initial.lineno,initial.col_offset)>=(node.lineno,node.col_offset)):
                        return
                    if name in scope.flow.uses.containers:
                        return scope.flow.uses.containers[name].value()
                    value = scope.flow.value(initial, depth + 1)
                    if not value and not scope.parent and (
                            isinstance(initial,ast.Constant) and isinstance(initial.value,(str,bytes)) or
                            paths.derived(scope.flow,initial)):
                        # A module declaration can name a path even when the
                        # string it holds provides no callable or state fact.
                        owner = scope.receiver_names.get(initial,name)
                        return dict(symbol=scope.scope.src.file+'#'+owner)
                    return value
                scope = scope.parent
        elif isinstance(node, ast.Attribute):
            location = self.uses.reference(node)
            if location:
                return location
            return self.uses.method(node.value, node.attr)
        elif isinstance(node, ast.Subscript):
            method = self.uses.method(node.value, '__getitem__')
            if method:
                return dict(result=method['symbol'])
            registry = self.registry(node.value)
            if registry:
                return dict(registry=registry.pop('symbol'), **registry, **key(node.slice))
        elif (base := paths.derived(self,node)):
            path, directory = base
            value = self.value(path, depth+1)
            if value:
                return dict(value,resourceKind='directory') if directory else value
        elif isinstance(node, ast.Call):
            dest = self.symbol(node.func)
            if dest:
                return dict(result=dest.pop('symbol'), **dest)
            if implementation := self.implementation(node.func):
                return dict(result=implementation[0])
            if isinstance(node.func, ast.Attribute) and node.func.attr == 'get' and node.args:
                registry = self.registry(node.func.value)
                if registry:
                    return dict(registry=registry.pop('symbol'), **registry, requiresMethod='get', **key(node.args[0]))

    def registry(self, node):
        direct = self.symbol(node)
        if direct:
            return direct
        _, initial = origin(self.scope,node)
        if isinstance(initial,ast.Subscript) or (isinstance(initial,ast.Call) and
                isinstance(initial.func,ast.Attribute) and initial.func.attr in ('get','setdefault')):
            # A second selector cannot be flattened into the outer table.
            return
        slot = self.uses.lookup(node)
        if slot and slot.protocol and slot.protocol.name not in ('set','file'):
            return dict(symbol=slot.ident)

    def declaration(self, n, ident, positional):
        for i, default in enumerate(n.args.defaults, len(positional) - len(n.args.defaults)):
            self.emit(default, 'default', self.value(default), to=ident, index=i)
        for p, default in zip(n.args.kwonlyargs, n.args.kw_defaults):
            self.emit(default, 'default', self.value(default), to=ident, index=p.arg)
        for d in n.decorator_list:
            self.emit(d, 'decorate', dict(symbol=ident))
            if isinstance(d, ast.Call):
                # The decorator expression is distinct from the subsequent
                # application of its result to the declaration.
                self.arguments(d, self.symbol(d.func), declared=True)

    def store(self, target, source):
        if source is None:
            return
        if isinstance(target, ast.Subscript):
            registry = self.registry(target.value)
            if registry:
                self.emit(target, 'store', self.value(source), to=registry.pop('symbol'), **registry, **key(target.slice))
        elif isinstance(source,(ast.Dict,ast.List)):
            if isinstance(target,ast.Name) and not self.scope.parent and self.scope.initializers.get(target.id) is source:
                table = self.symbol(target)
            elif (slot := self.uses.field(target)) and slot.initial is target and slot.protocol:
                table = slot.value()
            else:
                return
            if not table:
                return
            if isinstance(source, ast.Dict):
                for k, v in zip(source.keys, source.values):
                    if k:
                        self.emit(v, 'store', self.value(v), to=table['symbol'], **key(k))
            elif isinstance(source, ast.List):
                for index, v in enumerate(source.elts):
                    if isinstance(v, ast.Starred):
                        break
                    self.emit(v, 'store', self.value(v), to=table['symbol'], key=index)

    def awaited(self, n):
        """Distinguish creating a coroutine, advancing it and using its result."""
        source = self.saved(n.value)
        value = self.deferred_source(source)
        direct = isinstance(n.value,ast.Call)
        if value:
            if direct and value.get('awaited'):
                return
            # A lookup can return a saved coroutine. Only a result whose
            # callee was identified may retain the direct call at this site.
            called = direct and 'result' in value
            site = n.value if called else n
            self.emit(site,'invoke',value,channel='await',expression=self.scope.scope.src.expr(site)[:360],
                      **self.producer(source,value),
                      **({'direct':True} if called else {}))
        elif direct:
            # await callback() consumes the result of invoking the callable,
            # whereas await pending consumes the value in the parameter.
            self.awaited_calls.add(n.value)
        else:
            self.scope.unresolved_resume(n)

    def call(self, n):
        target = self.value(n.func)
        if target and ('symbol' not in target or target.get('declared')):
            self.emit(n,'invoke',target,**({'direct':True} if n in self.awaited_calls else {}))
        if not self.uses.call(n) and not target and isinstance(n.func, ast.Attribute):
            base = self.value(n.func.value)
            if base and ('owner' in base or base.get('imported') or 'result' in base):
                self.emit(n, 'receiver', base, method=n.func.attr)
        if target and target.get('declared') and 'symbol' in target:
            implementation = self.implementation(n.func)
            if implementation and implementation[0] == target['symbol']:
                # The first parameter is bound by descriptor lookup, not
                # passed by the caller. A local implementation can explain
                # a parameter flow without becoming a static call.
                self.arguments(n,target,offset=implementation[1],declared=True)
                return
        self.arguments(n, target)

    def arguments(self, n, target, offset=0, **fields):
        if target and 'symbol' in target:
            fields['to'] = target['symbol']
            if target.get('imported'):
                fields['imported'] = True
            branches.arguments(self,n,fields['to'],offset,fields.get('imported'))
        def send(expr, index):
            value = self.value(expr)
            at = self.producer(expr,value) if fields.get('to') and not fields.get('declared') else {}
            self.emit(n, 'argument', value, index=index, **fields, **at)
        for i, arg in enumerate(n.args,offset):
            if isinstance(arg, ast.Starred):
                break
            send(arg,i)
        for arg in n.keywords:
            if arg.arg:
                send(arg.value,arg.arg)

    def result(self, n):
        if (not isinstance(self.node,(ast.FunctionDef,ast.AsyncFunctionDef)) or self.scope.scope.generator
                or not returning(self.node,n)):
            return
        pending = [n.value]
        while pending:
            expr = pending.pop()
            if isinstance(expr, ast.IfExp):
                if isinstance(expr.test, ast.Constant):
                    pending.append(expr.body if expr.test.value else expr.orelse)
                else:
                    pending.extend((expr.orelse, expr.body))
            else:
                value = self.value(expr)
                if not value and expr is not None and not (isinstance(expr,ast.Constant) and expr.value is None):
                    root = self.scope
                    while root.parent:
                        root = root.parent
                    root.flow.missing_results.append((self.scope.caller,expr))
                single = value and not value.get('awaited') and expr is n.value and self.node.body == [n] and (
                    value.get('owner') == self.scope.caller and value.get('stable')
                    or value.get('result') and isinstance(expr, ast.Call))
                self.emit(expr if isinstance(expr, ast.Call) else n, 'result', value,
                          **({'singleReturn': True} if single else {}))
                if isinstance(expr, ast.Call):
                    key = sha256(self.scope.scope.src.expr(expr)[:360].encode()).hexdigest()
                    self.emit(expr, 'result', dict(invocation=key))

    def finish(self):
        """Keep a missing return arm only where a tracked sibling can reach the same consumer."""
        if not self.missing_results:
            return
        known, parents, children = set(), {}, {}
        for row in self.rows:
            value = row['value']
            if row['kind'] != 'result' or 'invocation' in value:
                continue
            owner = row['from']
            if 'result' not in value or value.get('imported'):
                known.add(owner)
            else:
                parents.setdefault(value['result'], []).append(owner)
                children.setdefault(owner, []).append(value['result'])
        # Discover wrappers of real origins first. Then visit their other
        # return arms, including local helpers returning only opaque values.
        for graph in (parents, children):
            pending = list(known)
            for owner in pending:
                for target in graph.get(owner, ()):
                    if target not in known:
                        known.add(target)
                        pending.append(target)
        for owner, expr in self.missing_results:
            if owner in known:
                self.rows.append({**self.at(expr), 'from': owner, 'kind': 'result', 'value': {'unknown': True}})
