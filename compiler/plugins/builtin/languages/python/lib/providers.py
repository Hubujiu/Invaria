"""Open method dispatch through locally constructed instance fields.

Resolve a declaration only when there is a source-backed constructor for the
field. This never makes a factory, a descriptor or an instance a static call.
"""
import ast
from collections import defaultdict
from .bindings import member_change, origin


class Providers:
    def __init__(self):
        self.classes = {}
        self.methods = {}
        self.stores = {}
        self.invocations = []
        self.pending = {}
        self.constructors = []
        self.scopes = []
        self.patches = defaultdict(set)

    def register(self, decl, node, child, stores):
        if node.decorator_list or node.keywords or child.scope.star:
            return
        self.classes[decl] = child.methods
        for fn, scope in child.method_scopes.items():
            self.methods[child.defs[fn]['id']] = scope
        if None in stores:
            return
        # Limit this to stores of the actual receiver. A branch writing
        # None can disable a delegate. It cannot introduce another method.
        for name, slot in child.slots.items():
            if not slot.protocol and stores.get(name):
                self.stores[slot.ident] = set(stores[name])

    def changed(self, scope, target):
        base, name = member_change(scope, target)
        if base is None:
            return
        source, base = origin(scope, base)
        if isinstance(base, ast.Name):
            ref = source.shape(base)
            if ref.get('kind')=='type' and not ref.get('chain'):
                self.patches[ref.get('target')].add(name)
        elif isinstance(base, ast.Attribute):
            slot = source.flow.uses.field(base)
            if slot:
                self.patches[slot.ident].add(name)

    def method(self, owner, name):
        changed = self.patches.get(owner, ())
        if name not in changed and None not in changed:
            return self.classes.get(owner, {}).get(name)

    @staticmethod
    def bind(args, owner, target):
        # Reuse the actual input rows. Adding a second argument for the
        # provisional callee would also duplicate callback evidence.
        for row in args:
            if row['kind']=='argument' and row.get('to')==owner:
                row.update(to=target,declared=True)
                if isinstance(row.get('index'),int):
                    row['index'] += 1

    def provider(self, scope, value, depth=0):
        if depth>=8:
            return
        scope, node = origin(scope,value)
        if not isinstance(node, ast.Call):
            return
        ref = scope.shape(node.func)
        if ref.get('kind')=='type' and not ref.get('chain') and ref.get('target') in self.classes:
            return ref['target'], scope, node
        if not isinstance(node.func,ast.Attribute):
            return
        target = scope.instance_method(node.func.value,node.func.attr)
        factory = self.methods.get(target)
        if not factory or factory.scope.generator or not isinstance(factory.flow.node, ast.FunctionDef):
            return
        body = factory.flow.node.body
        if not isinstance(body[-1],ast.Return) or any(
                not isinstance(stmt,(ast.Assign,ast.AnnAssign,ast.Expr)) for stmt in body[:-1]):
            return
        return self.provider(factory,body[-1].value,depth+1)

    def sources(self, writes, assignments):
        sources = []
        for target in sorted(writes,key=lambda t:(t.lineno,t.col_offset)):
            if target not in assignments:
                return []
            scope, value = assignments[target]
            if isinstance(value,ast.Constant) and value.value is None:
                continue
            found = self.provider(scope,value)
            if not found:
                return []
            sources.append(found)
        return sources

    def finish(self, dependencies):
        if not self.classes:
            return
        for scope in self.scopes:
            for target in scope.scope.member_changes:
                self.changed(scope,target)
        for scope, call, owner, args in self.constructors:
            target = self.method(owner,'__init__')
            if target:
                scope.flow.emit(call,'invoke',dict(symbol=target,declared=True))
                self.bind(args,owner,target)
        if not self.invocations or not self.stores:
            return
        assignments = {}
        for scope in self.methods.values():
            for stmt in ast.walk(scope.flow.node):
                if isinstance(stmt,ast.Assign) and len(stmt.targets)==1 and isinstance(stmt.targets[0],ast.Attribute):
                    assignments[stmt.targets[0]] = scope,stmt.value
                elif isinstance(stmt,ast.AnnAssign) and isinstance(stmt.target,ast.Attribute):
                    assignments[stmt.target] = scope,stmt.value
        cache, registered = {}, set()
        for call, row, args in self.invocations:
            holder, name = row['value']['symbol'],call.func.attr
            if holder not in self.stores or name in self.patches.get(holder,()) or None in self.patches.get(holder,()):
                continue
            if holder not in cache:
                cache[holder] = self.sources(self.stores[holder],assignments)
            origins = cache[holder]
            if not origins or len({owner for owner,_,_ in origins})!=1:
                continue
            owner = origins[0][0]
            method = self.method(owner,name)
            if not method:
                continue
            if (holder,name) not in registered:
                registered.add((holder,name))
                dependencies.setdefault(holder,set()).add(owner)
                for _, producer, creation in origins:
                    producer.flow.emit(creation,'store',dict(symbol=method,declared=True),
                                       to=holder,channel='property',key=name)
            row.update(kind='invoke',value=dict(registry=holder,channel='property',key=name))
            self.bind(args,None,method)
