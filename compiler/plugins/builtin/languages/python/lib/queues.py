"""Conditional, same-source delivery on explicitly allocated standard queues."""
import ast
from collections import defaultdict
from typing import NamedTuple

from .bindings import binding, origin, standard
from .messages import receive
from .paths import accepts, argument


class Mailbox(NamedTuple):
    ident: str
    factory: str
    owner: str | None
    imports: frozenset


def imported(scope, func, name):
    return standard(scope,func)==name and not scope.shape(func).get('beforeBinding')


def thread_init(scope, stmt, owner):
    if not isinstance(stmt,ast.Expr) or not isinstance(stmt.value,ast.Call):
        return False
    call = stmt.value
    if not isinstance(call.func,ast.Attribute) or call.func.attr!='__init__':
        return False
    base = call.func.value
    named = ('name','daemon')
    def receiver(node):
        return scope.flow.uses.receiver(node) is scope.flow
    if imported(scope,base,'threading.Thread'):
        return len(call.args)==1 and receiver(call.args[0]) and accepts(call,('self',),named)
    if not (isinstance(base,ast.Call) and scope.builtin_call(base,('super',)) and
            not base.keywords and accepts(call,(),named)):
        return False
    return not base.args or (len(base.args)==2 and scope.shape(base.args[0]).get('target')==owner and
                             receiver(base.args[1]))


def protocol_keys(name, methods):
    package, member = name.split('.')
    root = 'import:'+package+'#'+member+'.'
    return {root+m for m in ('__init__','__new__','__getattribute__',*methods)}


def launches(scope):
    """Only directly evaluated starts, excluding a dormant generator or dead suite."""
    owner = scope.flow.node
    if not isinstance(owner,(ast.Module,ast.FunctionDef)) or scope.scope.generator or getattr(owner,'decorator_list',None):
        return
    pending = [owner.body]
    for body in pending:
        for stmt in body:
            if isinstance(stmt,(ast.Expr,ast.Assign,ast.AnnAssign,ast.Return)) and isinstance(stmt.value,ast.Call):
                yield stmt.value
            if isinstance(stmt,ast.If):
                if isinstance(stmt.test,ast.Constant):
                    pending.append(stmt.body if stmt.test.value else stmt.orelse)
                else:
                    pending.extend((stmt.body,stmt.orelse))
            if isinstance(stmt,(ast.Return,ast.Raise)):
                break


class Queues:
    def __init__(self, file, providers, aliases):
        self.file, self.providers, self.aliases = file,providers,aliases
        self.starts, self.sends, self.waits = [],[],defaultdict(list)
        self.classes = {}
        self.possible = {}

    def register(self, child, node, stores):
        if child.class_owner not in self.providers.classes:
            return
        bases = node.bases
        thread = (len(bases)==1 and imported(child.parent,bases[0],'threading.Thread') and
                  'start' not in stores and None not in stores)
        if not bases or thread or len(bases)==1 and standard(child.parent,bases[0])=='builtins.object':
            self.classes[child.class_owner] = child,bases[0] if thread else None

    def call(self, scope, node, anchor):
        if not anchor.get('boundary') or not isinstance(node.func,ast.Attribute) or scope.masked or scope.scope.star:
            return
        method = node.func.attr
        if method=='start' and accepts(node):
            if scope not in self.possible:
                self.possible[scope] = set(launches(scope))
            if node in self.possible[scope]:
                self.starts.append((scope,node,anchor))
        elif method in ('put','put_nowait') and accepts(node,('item',)):
            message = argument(node,0,'item')
            if message:
                self.sends.append((scope,node,anchor,message))
        elif method in ('get','get_nowait') and accepts(node):
            self.waits[scope.caller].append((scope,node))

    def import_keys(self, scope, expr):
        ref = scope.shape(expr)
        keys = {self.file+'#'+ref['root']}
        if alias:=ref.get('aliasTarget'):
            keys.update(self.aliases.get(alias,[alias]))
        return keys

    def mailbox(self, scope, expr):
        """Resolve a unique allocation or an unchanged field of this receiver."""
        source,node = origin(scope,expr)
        owner = None
        keys = set()
        if isinstance(node,ast.Attribute):
            field = source.flow.uses.field(node)
            if not field or field.ident not in self.providers.stores:
                return
            ident = field.ident
            owner = self.providers.owners[ident]
            if (owner not in self.classes or len(self.providers.stores[ident])!=1 or
                    not self.providers.available(owner,node.attr) or self.providers.patches.get(ident)):
                return
            init = self.providers.method(owner,'__init__')
            if not init:
                return
            source = self.providers.methods[init]
            _,node = source.flow.assignments.get(field.initial,(None,None))
        elif isinstance(node,ast.Call) and node in source.receiver_names:
            name = source.receiver_names[node]
            if binding(source,name) is not source or node in self.providers.patches:
                return
            ident = (source.caller+':' if source.parent else self.file+'#')+name
            if not source.parent:
                keys.update(self.aliases.get(ident,[ident]))
        else:
            return
        if not isinstance(node,ast.Call):
            return
        name = standard(source,node.func)
        if name not in ('queue.Queue','queue.SimpleQueue') or not accepts(node,('maxsize',) if name=='queue.Queue' else ()):
            return
        if source.shape(node.func).get('beforeBinding'):
            return
        keys.update(self.import_keys(source,node.func))
        return Mailbox(ident,name,owner,frozenset(keys))

    def launch(self, scope, call):
        """A constructor or callback argument alone cannot launch a worker."""
        p = self.providers
        source,node = origin(scope,call.func.value)
        keys = set()
        if source.flow.uses.receiver(node) is source.flow:
            owner = p.owners.get(source.parameter_owner)
            child,thread = self.classes.get(owner,(None,False))
            if not thread or 'start' in child.scope.names or not p.available(owner,'start'):
                return
            target = p.method(owner,'run')
            init = p.method(owner,'__init__')
            if not init:
                return
            constructor = p.methods[init]
            if not any(thread_init(constructor,stmt,owner) and (constructor is not scope or
                    (stmt.lineno,stmt.col_offset)<(call.lineno,call.col_offset)) for stmt in constructor.flow.node.body):
                return
            keys.update(self.import_keys(child.parent,thread))
            return target,[],True,keys
        if not (isinstance(node,ast.Call) and imported(source,node.func,'threading.Thread') and
                accepts(node,('group','target','name','args'),('daemon',)) and node not in p.patches):
            return
        group = argument(node,0,'group')
        if group and not (isinstance(group,ast.Constant) and group.value is None):
            return
        target, args = argument(node,1,'target'),argument(node,3,'args')
        if not target or args and (not isinstance(args,ast.Tuple) or any(isinstance(a,ast.Starred) for a in args.elts)):
            return
        keys.update(self.import_keys(source,node.func))
        if not source.parent and node in source.receiver_names:
            alias = self.file+'#'+source.receiver_names[node]
            keys.update(self.aliases.get(alias,[alias]))
        origin_scope,func = origin(source,target)
        if isinstance(func,ast.Attribute) and origin_scope.flow.uses.receiver(func.value) is origin_scope.flow:
            owner = p.owners.get(origin_scope.parameter_owner)
            if owner not in self.classes:
                return
            ident = p.method(owner,func.attr)
        elif isinstance(func,ast.Name):
            ref = origin_scope.shape(func)
            if ref.get('kind')!='function' or ref.get('chain') or ref.get('beforeBinding'):
                return
            ident = ref.get('target')
            keys.update(self.import_keys(source,target))
            keys.add(ident)
        else:
            return
        return ident,[(source,arg) for arg in args.elts] if args else [],False,keys

    def plan(self, start):
        caller,call,_ = start
        launch = self.launch(caller,call)
        if not launch:
            return
        worker,args,inherited,keys = launch
        if not worker or len(self.waits.get(worker,()))!=1:
            return
        scope,wait = self.waits[worker][0]
        delivery = receive(scope,wait)
        if not delivery:
            return
        signature = scope.flow.node.args
        owner = self.providers.owners.get(worker)
        offset = int(owner is not None)
        if (signature.vararg or signature.kwarg or signature.kwonlyargs or
                len(signature.args)+len(signature.posonlyargs)!=len(args)+offset):
            return
        source,node = origin(scope,wait.func.value)
        if (source is scope and isinstance(node,ast.Name) and node.id in scope.positions and
                binding(scope,node.id) is scope and scope.positions[node.id]>=offset):
            source,node = args[scope.positions[node.id]-offset]
        queue = self.mailbox(source,node)
        if not queue or queue.owner and queue.owner!=owner:
            return
        keys.update(queue.imports)
        keys.update(protocol_keys('threading.Thread',('start','run')))
        keys.update(protocol_keys(queue.factory,(wait.func.attr,)))
        guards = dict(imports=keys)
        if owner:
            fields = [queue.ident] if queue.owner else []
            members = self.providers.guards(worker,*fields,member='start' if inherited else None)
            if not members:
                return
            guards['members'] = members
        return queue,delivery,guards

    def finish(self, out, problem, dependencies):
        if not self.starts or not self.waits:
            return
        symbols = {s['id']:s for s in out['symbols']}
        plans = defaultdict(list)
        def publish(scope,node,anchor,delivery,guards,span,summary):
            if len(guards['imports'])>64:
                return False
            worker = delivery.scope.caller
            target = symbols[worker]
            candidate = {k:target[k] for k in ('file','line','column','end','name')}
            candidate['symbolId'] = worker
            issue = problem(node,scope.caller,'unmodeled-boundary',summary)
            issue['evidence'].update(candidates=[candidate],dispatchWindows=[dict(target=worker,ranges=[span])],
                                     dispatchGuards={**guards,'imports':sorted(guards['imports'])})
            dependencies.setdefault(scope.caller,set()).add(worker)
            anchor.pop('boundary')
            return True
        for start in self.starts:
            plan = self.plan(start)
            if not plan:
                continue
            queue,delivery,guards = plan
            plans[queue.ident].append((delivery,guards,start[0].caller))
            if delivery.prefix:
                publish(*start,delivery,guards,delivery.prefix,'Thread start does not prove worker completion')
        active = set()
        for scope,node,anchor,message in self.sends:
            queue = self.mailbox(scope,node.func.value)
            if not queue or len(plans.get(queue.ident,()))!=1:
                continue
            delivery,guards,activation = plans[queue.ident][0]
            if delivery.scope.caller==scope.caller:
                continue
            inputs = delivery.inputs(scope,node,message)
            if not inputs:
                continue
            rows,keys = inputs
            guard = {**guards,'imports':keys|guards['imports']|protocol_keys(queue.factory,(node.func.attr,))}
            if not publish(scope,node,anchor,delivery,guard,delivery.range,
                           'Queue submission does not prove receipt or completion'):
                continue
            dependencies.setdefault(scope.caller,set()).add(activation)
            syntax = out['syntax']
            if rows:
                syntax.setdefault('actuals',[]).extend(rows)
                if delivery not in active:
                    syntax.setdefault('guards',[]).extend(delivery.guards)
                    active.add(delivery)
