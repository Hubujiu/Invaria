"""Instance locations are logical fields of a declaration, never object identities.

Python attribute access can run a descriptor, or a subclass can replace an
implementation. These locations only produce open operations. The core links
them to observed values and can never turn one into a static access by vote.
"""
import ast
from .facts_python import Scope


def known_type(expr, method, parent):
    if isinstance(expr, (ast.Dict,ast.DictComp)):
        return 'dict'
    if isinstance(expr, (ast.List,ast.ListComp)):
        return 'list'
    if isinstance(expr, (ast.Set,ast.SetComp)):
        return 'set'
    if not isinstance(expr,ast.Call) or not isinstance(expr.func,ast.Name):
        return
    name = expr.func.id
    if name in method.names or method.star or not parent.builtin(expr.func,('dict','list','set','open')):
        return
    return 'file' if name=='open' else name


def open_mutates(expr):
    if any(isinstance(arg,ast.Starred) for arg in expr.args):
        return False
    mode = next((kw.value for kw in expr.keywords if kw.arg=='mode'),None)
    if len(expr.args)>1:
        mode = expr.args[1]
    if not isinstance(mode,ast.Constant) or not isinstance(mode.value,str):
        return False
    flags = mode.value
    return (len(set(flags))==len(flags) and set(flags)<=set('awx+bt') and
            len(set(flags)&set('awx'))==1 and not ('b' in flags and 't' in flags))


def locations(owner, declaration, declare, outer_writes):
    """Only explicit constructor stores introduce a location. Do not infer a
    resource from an arbitrary same-named parameter, field use or annotation.
    """
    if declaration.scope.star or len(declaration.scope.names.get('__init__',()))!=1:
        return {}
    init = next((f for f in declaration.defs if isinstance(f,ast.FunctionDef) and f.name=='__init__'),None)
    if not init or init.decorator_list:
        return {}
    args = init.args.posonlyargs + init.args.args
    if not args:
        return {}
    receiver = args[0].arg
    bindings = Scope(declaration.scope.src,init)
    if len(bindings.names[receiver])!=1 or receiver in outer_writes:
        return {}
    result = {}
    for statement in init.body:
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
        protocol = known_type(statement.value,bindings,declaration.parent)
        kind = 'file' if protocol=='file' else 'collection' if protocol else 'value'
        symbol = declare(statement,owner+'.'+name,'state',False)
        symbol['slot'] = dict(owner=owner,member=name,kind=kind)
        result[name] = (symbol['id'],target,protocol,protocol=='file' and open_mutates(statement.value))
    return result


protocols = {
    'file': ({'read','readline','readlines','readinto','readinto1','read1'},
             {'write','writelines','truncate'}),
    'list': ({'count','index','copy'},
             {'append','clear','extend','insert','pop','remove','reverse','sort'}),
    'set': ({'copy','difference','intersection','isdisjoint','issubset','issuperset','union'},
            {'add','clear','difference_update','discard','intersection_update','pop','remove',
             'symmetric_difference_update','update'}),
    'dict': ({'get','items','keys','values','copy'}, {'clear','pop','popitem','setdefault','update'})
}

# Imported receivers carry the same method contract to the source linker.
# An unrelated declaration with a matching name does not supply the contract.
operations = {name:[dict(method=method,kind=kind)
                    for kind,methods in zip(('read','write'),groups) for method in sorted(methods)]
              for name,groups in protocols.items() if name != 'file'}
effects = {item['method']:item['kind'] for methods in operations.values() for item in methods}


class Uses:
    def __init__(self, flow):
        self.flow = flow
        self.fields = {}
        self.consumed = set()

    def lookup(self, n, depth=0):
        if depth>12:
            return
        if isinstance(n,ast.Name):
            scope = self.flow.scope
            if n.id in scope.masked or n.id in self.flow.outer_writes or scope.scope.star:
                return
            initial = scope.initializers.get(n.id)
            if initial and len(scope.scope.names[n.id])==1 and initial.lineno<=n.lineno:
                return self.lookup(initial,depth+1)
            return
        if not self.fields or not isinstance(n,ast.Attribute) or n.attr not in self.fields:
            return
        if not isinstance(n.value,ast.Name):
            return
        base = self.flow.value(n.value)
        if base and base.get('owner')==self.flow.scope.caller and base.get('index')==0:
            return self.fields[n.attr]

    def reference(self, n):
        slot = self.lookup(n)
        if slot:
            return dict(symbol=slot[0],declared=True)

    def operation(self, node, ref, kind, method):
        text = self.flow.scope.scope.src.expr(node)[:360]
        self.flow.emit(node,'receiver',ref,operation=dict(kind=kind,method=method,certainty='open',expression=text))

    def attribute(self, n):
        if n in self.consumed:
            return
        slot = self.lookup(n)
        if not slot:
            return
        ident,initial,protocol,create = slot
        ref = dict(symbol=ident,declared=True)
        if n is initial:
            if create:
                self.operation(n,ref,'write','open')
        elif protocol!='file':
            self.operation(n,ref,'read' if isinstance(n.ctx,ast.Load) else 'write',
                           'del' if isinstance(n.ctx,ast.Del) else '.' if isinstance(n.ctx,ast.Load) else '=')

    def subscript(self, n):
        ref = self.reference(n.value)
        if ref:
            self.consumed.add(n.value)
        elif isinstance(n.value,ast.Name):
            ref = self.flow.value(n.value)
            if not ref or 'owner' not in ref and not ref.get('declared'):
                return
        if ref:
            read = isinstance(n.ctx,ast.Load)
            self.operation(n,ref,'read' if read else 'write','[]' if read else 'del[]' if isinstance(n.ctx,ast.Del) else '[]=')

    def call(self, n):
        if not isinstance(n.func,ast.Attribute):
            return False
        receiver = n.func.value
        slot = self.lookup(receiver)
        if not slot:
            return False
        ident,_,protocol,_ = slot
        self.consumed.add(receiver)
        method = n.func.attr
        reads,writes = protocols.get(protocol,((),()))
        value = dict(symbol=ident,declared=True)
        if method in reads or method in writes:
            self.operation(n,value,'read' if method in reads else 'write',method)
        else:
            self.flow.emit(n,'receiver',value)
        return True
