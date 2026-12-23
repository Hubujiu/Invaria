"""Open method dispatch through locally constructed instance fields.

Resolve a declaration only when there is a source-backed constructor for the
field. This never makes a factory, a descriptor or an instance a static call.
"""
import ast
from collections import defaultdict
from .bindings import member_change, origin

HOOKS = {'__new__','__init__','__getattribute__','__setattr__'}


class Providers:
    def __init__(self):
        self.classes = {}
        self.static_methods = {}
        self.static = set()
        self.delete_hooks = set()
        self.owners = {}
        self.intercepted = set()
        self.methods = {}
        self.stores = {}
        self.members = {}
        self.invocations = []
        self.pending = {}
        self.constructors = []
        self.scopes = []
        self.patches = defaultdict(set)

    def register(self, decl, node, child, stores):
        if node.decorator_list or node.keywords or child.scope.star:
            return
        self.classes[decl] = child.methods
        self.static_methods[decl] = child.static_methods
        self.static.update(child.static_methods.values())
        if '__delattr__' in child.scope.names:
            self.delete_hooks.add(decl)
        if any(hook in child.scope.names for hook in ('__new__','__getattribute__','__setattr__')):
            self.intercepted.add(decl)
        for fn, scope in child.method_scopes.items():
            ident = child.defs[fn]['id']
            self.methods[ident] = scope
            self.owners[ident] = decl
        if None in stores:
            return
        # Limit this to stores of the actual receiver. A branch writing
        # None can disable a delegate. It cannot introduce another method.
        for name, slot in child.slots.items():
            if not slot.protocol and stores.get(name):
                self.stores[slot.ident] = set(stores[name])
                self.members[slot.ident] = name
                self.owners[slot.ident] = decl

    def changed(self, scope, target):
        base, name = member_change(scope, target)
        if base is None:
            return
        source, base = origin(scope, base)
        if isinstance(base,(ast.Name,ast.Attribute)):
            ref = source.shape(base)
            if ref.get('targetFile') and ref.get('target') and not ref.get('chain'):
                # The class may be imported through an export alias.
                scope.flow.emit(target,'replace',dict(symbol=ref['target'],imported=True),
                                **({'key':name} if name and name.strip() else {}))
                return
        if isinstance(base, ast.Name):
            if ref.get('kind')=='type' and not ref.get('chain'):
                self.patches[ref.get('target')].add(name)
        elif isinstance(base, ast.Attribute):
            slot = source.flow.uses.field(base)
            if slot:
                self.patches[slot.ident].add(name)
        elif isinstance(base,ast.Call):
            self.patches[base].add(name)

    def available(self, key, name):
        changes = self.patches.get(key)
        return key not in self.intercepted and not (changes and
                (name in changes or None in changes or not HOOKS.isdisjoint(changes)))

    def method(self, owner, name):
        if self.available(owner,name):
            return self.classes.get(owner, {}).get(name)

    def guards(self, *ids, member=None, deleting=False):
        touched = defaultdict(set)
        if member:
            touched[self.owners[ids[0]]].add(member)
        if deleting:
            if self.owners[ids[0]] in self.delete_hooks:
                return
            touched[self.owners[ids[0]]].add('__delattr__')
        for ident in ids:
            member = self.members.get(ident) or self.methods[ident].flow.node.name
            touched[self.owners[ident]].add(member)
        if len(touched)>16 or any(len(names|HOOKS)>16 for names in touched.values()):
            return
        return [dict(owner=owner,members=sorted(names|HOOKS)) for owner,names in sorted(touched.items())]

    @staticmethod
    def bind(args, owner, target, guards):
        # Reuse the actual input rows. Adding a second argument for the
        # provisional callee would also duplicate callback evidence.
        for row in args:
            if row['kind']=='argument' and row.get('to')==owner:
                row.update(to=target,declared=True,guards=guards)
                # This provisional constructor has no static parameter
                # transfer at which the saved result could be substituted.
                row.pop('producerSite',None)
                if isinstance(row.get('index'),int):
                    row['index'] += 1

    def provider(self, scope, value, factories=()):
        if len(factories)>=8:
            return
        scope, node = origin(scope,value)
        if not isinstance(node, ast.Call):
            return
        ref = scope.shape(node.func)
        if ref.get('kind')=='type' and not ref.get('chain') and ref.get('target') in self.classes:
            return ref['target'], scope, node, factories
        if not isinstance(node.func,ast.Attribute):
            return
        target = scope.instance_method(node.func.value,node.func.attr)
        if not target or target != self.method(self.owners.get(target),node.func.attr):
            return
        factory = self.methods.get(target)
        if not factory or factory.scope.generator or not isinstance(factory.flow.node, ast.FunctionDef):
            return
        body = factory.flow.node.body
        if not isinstance(body[-1],ast.Return) or any(
                not isinstance(stmt,(ast.Assign,ast.AnnAssign,ast.Expr)) for stmt in body[:-1]):
            return
        return self.provider(factory,body[-1].value,(*factories,target))

    def sources(self, writes, assignments):
        sources = []
        cleared = False
        for target in sorted(writes,key=lambda t:(t.lineno,t.col_offset)):
            if target not in assignments:
                return []
            scope, stmt = assignments[target]
            value = stmt.value
            if scope.flow.node.name=='__init__' and stmt in scope.flow.node.body:
                cleared = isinstance(value,ast.Constant) and value.value is None
            if isinstance(value,ast.Constant) and value.value is None:
                continue
            found = self.provider(scope,value)
            if not found:
                return []
            sources.append(found)
        return [] if cleared else sources

    @staticmethod
    def cleared_before(call,writes,assignments):
        # Only a straight-line assignment in the same method can kill the
        # value here. A reset in a different method retains the open path.
        for target in sorted(writes,key=lambda t:(t.lineno,t.col_offset),reverse=True):
            if target not in assignments or (target.lineno,target.col_offset)>=(call.lineno,call.col_offset):
                continue
            scope, stmt = assignments[target]
            node = scope.flow.node
            if not node.lineno<=call.lineno<=node.end_lineno:
                continue
            return stmt in node.body and isinstance(stmt.value,ast.Constant) and stmt.value.value is None
        return False

    def finish(self, dependencies, transfers):
        for scope in self.scopes:
            for target in scope.scope.member_changes:
                self.changed(scope,target)
        if not self.classes:
            return
        # Receiver uses are emitted before the end of their module. Revoke
        # even an earlier hint if a later declaration can replace its method.
        def producer(row):
            value = row['value']
            result = value.get('result')
            if result in self.methods and not value.get('imported'):
                return result

        def allowed(row):
            if row['kind']=='store' and row.get('channel')=='iterator':
                # A patch can sever references to the producer, but its
                # original body must remain a deferred declaration.
                return True
            for guard in row.get('guards', ()):
                if any(not self.available(guard['owner'], name) for name in guard['members']):
                    return False
            for ident in (row['value'].get('symbol'), row.get('to'), producer(row)):
                if ident in self.methods and not self.available(self.owners[ident],self.methods[ident].flow.node.name):
                    operation = row.get('operation',{})
                    if operation.get('certainty')=='open' and operation.get('resourceKind'):
                        # The path provider changed, but open(...) is still
                        # an operation on a now unidentified resource.
                        row['value'] = dict(literal=True)
                        row.pop('producerSite',None)
                        return True
                    return False
            return True
        if self.intercepted or self.patches:
            transfers[:] = [row for row in transfers if allowed(row)]
        for row in transfers:
            result = producer(row)
            if result and (row['kind'] in ('argument','store','result','default') or
                           row.get('operation',{}).get('certainty')=='open'):
                # Both ends of self.consume(self.make()) can be replaced.
                # A known source says nothing about the receiving callee.
                row['sourceGuards'] = self.guards(result)
            if result and row.get('channel') in ('iterator','await') and row['kind']=='invoke':
                # The original factory call and later consumption are
                # separate review sites. Guard both against replacement.
                row.update(guards=self.guards(result),declared=True)
                continue
            if row.get('channel') or row['kind'] not in ('argument','invoke','store'):
                continue
            target = row.get('to') if row.get('declared') else None
            if not target and row['value'].get('declared'):
                target = row['value'].get('symbol')
            if target in self.methods and not row.get('guards'):
                row['guards'] = self.guards(target)
        for scope, call, owner, args in self.constructors:
            target = self.method(owner,'__init__')
            if target:
                guards = self.guards(target)
                scope.flow.emit(call,'invoke',dict(symbol=target,declared=True),guards=guards)
                self.bind(args,owner,target,guards)
        if not self.invocations or not self.stores:
            return
        assignments = {}
        for scope in self.methods.values():
            for stmt in ast.walk(scope.flow.node):
                if isinstance(stmt,ast.Assign) and len(stmt.targets)==1 and isinstance(stmt.targets[0],ast.Attribute):
                    assignments[stmt.targets[0]] = scope,stmt
                elif isinstance(stmt,ast.AnnAssign) and isinstance(stmt.target,ast.Attribute):
                    assignments[stmt.target] = scope,stmt
        cache, registered = {}, set()
        for call, row, args in self.invocations:
            holder, name = row['value']['symbol'],call.func.attr
            if (holder not in self.stores or not self.available(holder,name) or
                    not self.available(self.owners[holder],self.members[holder]) or
                    self.cleared_before(call,self.stores[holder],assignments)):
                continue
            if holder not in cache:
                cache[holder] = self.sources(self.stores[holder],assignments)
            origins = cache[holder]
            if not origins or len({item[0] for item in origins})!=1:
                continue
            owner = origins[0][0]
            method = self.method(owner,name)
            if not method or any(not self.available(item[2],name) for item in origins):
                continue
            guards = self.guards(holder,method,*(f for item in origins for f in item[3]))
            if not guards:
                continue
            if (holder,name) not in registered:
                registered.add((holder,name))
                dependencies.setdefault(holder,set()).update((owner,self.owners[holder]))
                for _, producer, creation, _ in origins:
                    producer.flow.emit(creation,'store',dict(symbol=method,declared=True),
                                       to=holder,channel='property',key=name,guards=guards)
            row.update(kind='invoke',value=dict(registry=holder,channel='property',key=name))
            self.bind(args,None,method,guards)
