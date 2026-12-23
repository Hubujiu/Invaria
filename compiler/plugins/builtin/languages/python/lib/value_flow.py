"""Produce syntax facts about first-class values without executing them."""
import ast
from hashlib import sha256
from .locations import Uses


def key(node):
    if isinstance(node, ast.Constant):
        if type(node.value) is str or type(node.value) is int and abs(node.value) < 2**53:
            return {'key': node.value}
    return {}


class Transfers:
    def __init__(self, scope, node, at, rows, outer_writes):
        self.scope, self.node, self.at, self.rows = scope, node, at, rows
        self.outer_writes = outer_writes
        self.methods = {}
        self.uses = Uses(self)

    def receiver(self, declaration):
        # The lexical owner of the first argument can nominate a method.
        # A subclass, descriptor or instance replacement can still override it.
        args = self.node.args.posonlyargs + self.node.args.args
        if not args or self.node.decorator_list or declaration.scope.star:
            return
        self.uses.fields = declaration.slots
        self.methods = {node.name: symbol['id'] for node,symbol in declaration.defs.items()
                        if symbol['kind']=='function' and len(declaration.scope.names[node.name])==1}

    def emit(self, n, kind, value, **extra):
        if value:
            if kind in ('invoke','receiver'):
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

    def value(self, node, depth=0):
        if node is None or depth > 12:
            return
        if isinstance(node,ast.Lambda):
            return dict(symbol=self.scope.anonymous_decl(node)[1]['id'],declared=True)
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
                        return
                    if name in scope.scope.parameters:
                        params = scope.flow.node.args
                        if name in scope.positions:
                            index = scope.positions[name]
                            result = dict(owner=scope.caller, index=index)
                            if index >= len(params.posonlyargs):
                                result['keyword'] = name
                            return result
                        if name in {p.arg for p in params.kwonlyargs}:
                            # Keyword-only slots have no positional index.
                            return dict(owner=scope.caller, index=name)
                        return
                    for decl, symbol in scope.defs.items():
                        if decl.name==name and symbol['kind']=='function' and decl.decorator_list:
                            return dict(symbol=symbol['id'], declared=True)
                    return scope.flow.value(scope.initializers.get(name), depth + 1)
                scope = scope.parent
        elif isinstance(node, ast.Attribute):
            location = self.uses.reference(node)
            if location:
                return location
            base = self.value(node.value, depth + 1)
            if base and base.get('index')==0 and base.get('owner')==self.scope.caller:
                ident = self.methods.get(node.attr)
                if ident:
                    return dict(symbol=ident, declared=True)
        elif isinstance(node, ast.Subscript):
            origin = self.symbol(node.value)
            if origin:
                return dict(registry=origin.pop('symbol'), **origin, **key(node.slice))
        elif isinstance(node, ast.Call):
            dest = self.symbol(node.func)
            if dest:
                return dict(result=dest.pop('symbol'), **dest)
            if isinstance(node.func, ast.Attribute) and node.func.attr == 'get' and node.args:
                origin = self.symbol(node.func.value)
                if origin:
                    return dict(registry=origin.pop('symbol'), **origin, **key(node.args[0]))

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
            origin = self.symbol(target.value)
            if origin:
                self.emit(target, 'store', self.value(source), to=origin.pop('symbol'), **origin, **key(target.slice))
        elif isinstance(target, ast.Name) and not self.scope.parent and self.scope.initializers.get(target.id) is source:
            origin = self.symbol(target)
            if not origin:
                return
            if isinstance(source, ast.Dict):
                for k, v in zip(source.keys, source.values):
                    if k:
                        self.emit(v, 'store', self.value(v), to=origin['symbol'], **key(k))
            elif isinstance(source, ast.List):
                for index, v in enumerate(source.elts):
                    if isinstance(v, ast.Starred):
                        break
                    self.emit(v, 'store', self.value(v), to=origin['symbol'], key=index)

    def call(self, n):
        target = self.value(n.func)
        if target and ('symbol' not in target or target.get('declared')):
            self.emit(n, 'invoke', target)
        if not self.uses.call(n) and not target and isinstance(n.func, ast.Attribute):
            base = self.value(n.func.value)
            if base and 'owner' in base:
                self.emit(n, 'receiver', base)
        self.arguments(n, target)

    def arguments(self, n, target, **fields):
        if target and 'symbol' in target:
            fields['to'] = target['symbol']
            if target.get('imported'):
                fields['imported'] = True
        for i, arg in enumerate(n.args):
            if isinstance(arg, ast.Starred):
                break
            self.emit(n, 'argument', self.value(arg), index=i, **fields)
        for arg in n.keywords:
            if arg.arg:
                self.emit(n, 'argument', self.value(arg.value), index=arg.arg, **fields)

    def result(self, n):
        if isinstance(self.node, ast.FunctionDef):
            self.emit(n, 'result', self.value(n.value))
