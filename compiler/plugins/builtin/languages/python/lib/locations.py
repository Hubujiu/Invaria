"""Instance locations are logical fields of a declaration, never object identities.

Python attribute access can run a descriptor, or a subclass can replace an
implementation. These locations only produce open operations. The core links
them to observed values and can never turn one into a static access by vote.
"""
import ast
from collections import defaultdict
from typing import NamedTuple
from .bindings import binding, member_change, origin, standard
from . import paths, path_roles


protocols = {
    'file': ({'read','readline','readlines','readinto','readinto1','read1'},
             {'write','writelines','truncate'}),
    'list': ({'count','index','copy'},
             {'append','clear','extend','insert','pop','remove','reverse','sort'}),
    'set': ({'copy','difference','intersection','isdisjoint','issubset','issuperset','union'},
            {'add','clear','difference_update','discard','intersection_update','pop','remove',
             'symmetric_difference_update','update'}),
    'dict': ({'get','items','keys','values','copy'}, {'clear','pop','popitem','setdefault','update'}),
    'deque': ({'count','index','copy'},
              {'append','appendleft','clear','extend','extendleft','insert','pop','popleft','remove','reverse','rotate'})
}
reads, writes = protocols['dict']
protocols.update(defaultdict=protocols['dict'], OrderedDict=(reads, writes | {'move_to_end'}),
                 Counter=(reads | {'elements','most_common','total'}, writes | {'subtract'}))

# Imported receivers carry the same method contract to the source linker.
# An unrelated declaration with a matching name does not supply the contract.
returned = {'pop','popitem','popleft','setdefault'}
operations = {name:[dict(method=method,kind=kind,**({'result':'previous'} if method in returned else {}))
                    for kind,methods in zip(('read','write'),groups) for method in sorted(methods)]
              for name,groups in protocols.items()}
effects = {op['method']:op['kind'] for name in ('dict','list','set') for op in operations[name]}
factories = {**{'builtins.'+name:name for name in ('dict','list','set')},
             **{'collections.'+name:name for name in ('defaultdict','OrderedDict','Counter','deque')}}

# Only built-in list, set and dict declarations offer static operations.
# Their positional-only signatures differ even for the same method name.
result_signatures = {
    'pop': {0: ('list','set'), 1: ('dict','list'), 2: ('dict',)},
    'popitem': {0: ('dict',)},
    'setdefault': {1: ('dict',), 2: ('dict',)}
}


def source_operation(node, method, receiver):
    """Check a local protocol now, or let the linker check the exported one."""
    imported = receiver.get('targetFile')
    protocol = receiver.get('protocol')
    if not imported and not any(op['method']==method for op in operations.get(protocol,())):
        return
    if method in returned:
        if node.keywords or any(isinstance(arg,ast.Starred) for arg in node.args):
            return
        allowed = result_signatures.get(method,{}).get(len(node.args))
        if not allowed or not imported and protocol not in allowed:
            return
        if imported:
            return dict(requiresOperation=True,operationProtocols=allowed)
    return dict(requiresOperation=True)


class Protocol(NamedTuple):
    name: str
    element: 'Protocol | None' = None
    inserts: bool = False
    actions: tuple = ('read','write')


def collection(scope, expr, depth=0):
    """Container expressions give a protocol, not an inferred element type.

    A defaultdict factory is a separate expression. In particular, get() does
    not run it. A nested operation may concern a previously created element,
    so even a known factory provides at most a candidate.
    """
    if depth > 8:
        return
    scope, expr = origin(scope, expr)
    if isinstance(expr, (ast.Dict,ast.DictComp)):
        return Protocol('dict')
    if isinstance(expr, (ast.List,ast.ListComp)):
        return Protocol('list')
    if isinstance(expr, (ast.Set,ast.SetComp)):
        return Protocol('set')
    if not isinstance(expr, ast.Call):
        return
    name = factories.get(standard(scope, expr.func))
    if not name:
        return
    if name != 'defaultdict' or not expr.args:
        return Protocol(name)
    scope, factory = origin(scope, expr.args[0])
    if isinstance(factory, ast.Lambda):
        args = factory.args
        if not (args.posonlyargs or args.args or args.kwonlyargs or args.vararg or args.kwarg):
            return Protocol(name, collection(scope, factory.body, depth+1), True)
    else:
        qualified = standard(scope, factory)
        if qualified in factories:
            return Protocol(name, Protocol(factories[qualified]), True)
        if qualified in ('builtins.int','builtins.float','builtins.str','builtins.bytes','builtins.tuple'):
            return Protocol(name, inserts=True)
    return Protocol(name)


class Location(NamedTuple):
    ident: str
    initial: ast.AST
    protocol: Protocol | None
    handle: ast.Call | None = None
    path: bool = False
    direct: bool = False
    nonpath: bool = False

    def value(self):
        return dict(symbol=self.ident, declared=True)


def replacements(scopes):
    """A visible instance assignment can replace a member or its protocol."""
    stores = defaultdict(set)
    for method,scope in scopes.items():
        params = method.args.posonlyargs + method.args.args
        if not params or (method.decorator_list and not scope.flow.bound_decorator):
            continue
        for field in scope.scope.member_changes:
            base, name = member_change(scope,field)
            owner, receiver = origin(scope,base)
            if owner is scope and isinstance(receiver,ast.Name) and receiver.id == params[0].arg:
                stores[name].add(field)
    return stores


def locations(owner, declaration, init, stores, declare):
    """Only explicit constructor stores introduce a location. Do not infer a
    resource from an arbitrary same-named parameter, field use or annotation.
    """
    node = init.flow.node
    args = node.args.posonlyargs + node.args.args
    if not args:
        return {}
    receiver = args[0].arg
    if binding(init, receiver) is not init:
        return {}
    result = {}
    for statement in node.body:
        if isinstance(statement,ast.Assign) and len(statement.targets)==1:
            target = statement.targets[0]
        elif isinstance(statement,ast.AnnAssign) and statement.value is not None:
            target = statement.target
        else:
            continue
        if not (isinstance(target,ast.Attribute) and isinstance(target.value,ast.Name) and
                target.value.id==receiver and target.attr not in declaration.scope.names):
            continue
        name = target.attr
        if name in result:
            continue
        value = statement.value if None not in stores and len(stores[name]) == 1 else None
        protocol = collection(init, value)
        handle = None
        if opened := paths.opening(init.flow,value):
            handle = value
            protocol = Protocol('file', actions=paths.modes(init,value,opened[1],explicit=True))
        kind = 'file' if handle else 'collection' if protocol else 'value'
        symbol = declare(statement,owner+'.'+name,'state',False)
        symbol['slot'] = dict(owner=owner,member=name,kind=kind)
        if protocol:
            symbol.update(protocol=protocol.name, operations=[
                op for op in operations[protocol.name] if op['kind'] in protocol.actions])
        scalar = paths.value_kind(init,value)
        if scalar and not protocol:
            symbol['valueKind'] = scalar
        nonpath = scalar or isinstance(value,ast.Call) and standard(init,value.func) in paths.OPEN
        result[name] = Location(symbol['id'],target,protocol,handle,paths.path_object(init.flow,value),
                                nonpath=bool(nonpath))
        if handle and protocol.actions:
            path_roles.remember(init.flow,opened[0],result[name])
        elif not protocol and value is not None:
            path_roles.remember(init.flow,value,result[name])
    return result


class Uses:
    def __init__(self, flow):
        self.flow = flow
        self.fields = {}
        self.containers = {}
        self.handles = set()
        self.consumed = set()
        self.observed = set()
        self.augmented = {}
        self.saved_paths = {}
        self.path_domains = None

    def receiver(self, node):
        scope, node = origin(self.flow.scope, node)
        if (isinstance(node, ast.Name) and binding(scope, node.id) is scope and
                scope.flow.instance and scope.positions.get(node.id) == 0):
            return scope.flow

    def method(self, node, method):
        ident = self.flow.scope.instance_method(node,method)
        if ident:
            return dict(symbol=ident, declared=True)

    def field(self, node):
        if not isinstance(node, ast.Attribute) or not isinstance(node.value, ast.Name):
            return
        owner = self.receiver(node.value)
        if owner:
            return owner.uses.fields.get(node.attr)

    def lookup(self, node, depth=0):
        if depth > 12:
            return
        scope = self.flow.scope
        if isinstance(node, ast.Name):
            owner = binding(scope, node.id)
            if not owner or node.id in owner.context_bindings:
                return
            location = owner.flow.uses.containers.get(node.id)
            if location:
                return location
            initial = owner.initializers.get(node.id)
            if initial is not None and (owner is not scope or
                    (initial.lineno,initial.col_offset)<(node.lineno,node.col_offset)):
                return owner.flow.uses.lookup(initial,depth+1)
            return
        if isinstance(node, ast.Attribute):
            return self.field(node)
        if isinstance(node, ast.Subscript):
            item = self.lookup(node.value, depth+1)
        elif (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and
              node.func.attr in ('get','setdefault') and len(node.args) in (1,2) and
              not node.keywords and not any(isinstance(arg, ast.Starred) for arg in node.args)):
            item = self.lookup(node.func.value, depth+1)
            if not item or not item.protocol or 'get' not in protocols[item.protocol.name][0]:
                return
            if node.func.attr == 'setdefault' and len(node.args) == 2:
                default = collection(scope, node.args[1])
                if default:
                    return item._replace(protocol=default,direct=False)
        else:
            return
        if item and item.protocol and (item.protocol.element or item.protocol.name in
                                      ('dict','list','defaultdict','deque','OrderedDict','Counter')):
            return item._replace(protocol=item.protocol.element, direct=False)

    def reference(self, n):
        slot = self.lookup(n)
        if slot:
            return slot.value()

    def operation(self, node, ref, kind, method, producer=None, **extra):
        # The same entry may be created and then mutated by a single nested
        # expression. Retain its outermost read and write per nominal slot.
        if ref.get('symbol') and not extra.get('resourceKind'):
            key = (node.lineno,node.col_offset,kind,ref['symbol'])
            if key in self.observed:
                return
            self.observed.add(key)
        text = self.flow.scope.scope.src.expr(node)[:360]
        if kind=='write' and node in self.augmented:
            extra['previous'] = dict(self.flow.at(node),expression=text)
            node = self.augmented[node]
            text = self.flow.scope.scope.src.expr(node)[:360]
        at = self.flow.producer(producer,ref) if producer else {}
        self.flow.emit(node,'receiver',ref,**at,operation=dict(kind=kind,method=method,certainty='open',expression=text,**extra))

    def attribute(self, n):
        if n in self.consumed:
            return
        slot = self.field(n)
        if not slot:
            return
        if n is slot.initial:
            if slot.handle:
                _, index = paths.opening(self.flow,slot.handle)
                flags = paths.mode_flags(self.flow.scope,slot.handle,index)
                if flags and flags & set('awx'):
                    self.operation(n,slot.value(),'write','open')
        elif not slot.handle:
            self.operation(n,slot.value(),'read' if isinstance(n.ctx,ast.Load) else 'write',
                           'del' if isinstance(n.ctx,ast.Del) else '.' if isinstance(n.ctx,ast.Load) else '=')

    def nested_write(self, node):
        """A selected element can be shared independently of its container.

        Preserve the formal or declared source as a candidate only. A slice,
        call or arbitrary attribute can introduce a different container.
        """
        for _ in range(12):
            if isinstance(node,ast.Subscript):
                if isinstance(node.slice,ast.Slice):
                    return
                node = node.value
                continue
            item = self.lookup(node)
            if item and item.protocol and item.protocol.name in ('dict','list','defaultdict','deque','OrderedDict','Counter'):
                return item.value()
            if isinstance(node,ast.Name) and not self.receiver(node):
                ref = self.flow.value(node)
                if ref and 'owner' in ref:
                    return ref
            return

    def subscript(self, n):
        if isinstance(n.value,ast.Subscript) and isinstance(n.value.slice,ast.Slice) and not isinstance(n.ctx,ast.Load):
            return
        item = self.lookup(n.value)
        if item:
            self.consumed.add(n.value)
            if item.protocol and item.protocol.inserts and isinstance(n.ctx,ast.Load):
                self.operation(n,item.value(),'write','__missing__')
            if item.direct:
                return
            ref = item.value()
        elif isinstance(n.value,ast.Name):
            ref = self.flow.value(n.value)
            if not ref or 'owner' not in ref and not ref.get('declared'):
                return
        elif isinstance(n.value,ast.Subscript) and not isinstance(n.ctx,ast.Load):
            ref = self.nested_write(n.value)
            if not ref:
                return
        else:
            return
        read = isinstance(n.ctx,ast.Load)
        self.operation(n,ref,'read' if read else 'write','[]' if read else 'del[]' if isinstance(n.ctx,ast.Del) else '[]=')

    def call(self, n):
        path_roles.forward(self.flow,n)
        paths.observe(self.flow, n)
        if not isinstance(n.func,ast.Attribute):
            return False
        receiver = n.func.value
        slot = self.lookup(receiver)
        method = n.func.attr
        if not slot or slot.direct:
            for kind, methods in zip(('read','write'),protocols['file']):
                if method in methods:
                    return paths.via_handle(self.flow,n,receiver,kind,method)
            return False
        self.consumed.add(receiver)
        reads,writes = protocols[slot.protocol.name] if slot.protocol else ((),())
        action = 'read' if method in reads else 'write' if method in writes else None
        if action and action in slot.protocol.actions:
            extra = {}
            if method in returned and n not in self.flow.discarded:
                extra['contract'] = dict(basis='protocol',role='receiver',result='previous')
            self.operation(n,slot.value(),action,method,**extra)
        else:
            self.flow.emit(n,'receiver',slot.value())
            if not slot.protocol:
                self.flow.scope.providers.pending[n] = self.flow.rows[-1]
        return True
