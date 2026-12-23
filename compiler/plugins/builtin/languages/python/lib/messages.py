"""One receive separates initialization from an independently delivered message."""
import ast
from hashlib import sha256
from . import branches
from .bindings import binding, origin


EXITS = (ast.Break,ast.Continue,ast.Return,ast.Raise)


def literal(scope, value, dependencies):
    source,expr = origin(scope,value)
    if isinstance(value,ast.Name) and source.parent is None:
        dependencies.add(source.scope.src.file+'#'+value.id)
    if isinstance(expr,ast.Constant) and expr.value is None:
        return sha256(b'none').hexdigest()
    return branches.literal(expr)


def window(scope, statements):
    start, end = statements[0],statements[-1]
    start = (getattr(start,'decorator_list',()) or (start,))[0]
    line = scope.scope.src.lines[end.end_lineno-1][:end.end_col_offset].decode()
    return {**scope.flow.at(start),'end':end.end_lineno,'endColumn':len(line.encode('utf-16-le'))//2+1}


def receive(scope, call):
    """A direct single receive, or the first statement of a service loop.

    Do not include teardown after a loop or replay setup on a later send.
    Nested waits, ambiguous exception paths and arbitrary loop tests need a
    different execution model.
    """
    function = scope.flow.node
    if (not isinstance(function,ast.FunctionDef) or function.decorator_list or scope.scope.generator):
        return
    for index,stmt in enumerate(function.body):
        if isinstance(stmt,(ast.Return,ast.Raise)):
            return
        loop = isinstance(stmt,ast.While)
        if loop and not (isinstance(stmt.test,ast.Constant) and stmt.test.value is True):
            continue
        first = stmt.body[0] if loop else stmt
        if not isinstance(first,(ast.Assign,ast.AnnAssign,ast.Expr)) or first.value is not call:
            continue
        if isinstance(first,ast.Assign) and len(first.targets)!=1:
            return
        target = first.targets[0] if isinstance(first,ast.Assign) else getattr(first,'target',None)
        names = target.elts if isinstance(target,(ast.List,ast.Tuple)) else [target] if target else []
        if len(names)>16 or not all(isinstance(n,ast.Name) for n in names):
            return
        body = stmt.body[1:] if loop else function.body[index+1:]
        if not body:
            return
        for i,part in enumerate(body):
            if isinstance(part,EXITS):
                body = body[:i+1]
                break
        return Delivery(scope,function.body[:index],body,names,isinstance(target,(ast.List,ast.Tuple)))


class Delivery:
    def __init__(self, scope, prefix, body, names, unpack):
        self.scope, self.body = scope,body
        self.prefix = window(scope,prefix) if prefix else None
        self.range = window(scope,body)
        self.unpack, self.size = unpack,len(names)
        self.slots = {n.id:i for i,n in enumerate(names) if binding(scope,n.id) is scope}
        self.selectors, self.guards = {},[]
        self.invalid, self.indexed = False,None
        self.dependencies = set()
        self.names = {n.id for n in names}
        for stmt in body:
            if isinstance(stmt,ast.If):
                self.inspect(stmt)
            elif isinstance(stmt,ast.Match) and self.uses_message(stmt.subject):
                self.invalid = True

    def uses_message(self, test):
        return any(isinstance(n,ast.Name) and n.id in self.names for n in ast.walk(test))

    def slot(self, expr):
        if isinstance(expr,ast.Name) and expr.id in self.slots:
            return self.slots[expr.id]
        if (not self.unpack and isinstance(expr,ast.Subscript) and isinstance(expr.value,ast.Name)
                and expr.value.id in self.slots and isinstance(expr.slice,ast.Constant)
                and type(expr.slice.value) is int and 0<=expr.slice.value<16):
            return expr.slice.value

    def inspect(self, node):
        """An elif inherits exclusions from every prior arm of the chain."""
        tail = self.body[self.body.index(node)+1:]
        previous = []
        while True:
            test = node.test
            if not self.uses_message(test):
                return
            if not (isinstance(test,ast.Compare) and len(test.ops)==1 and
                    isinstance(test.ops[0],(ast.Eq,ast.NotEq,ast.Is,ast.IsNot))):
                self.invalid = True
                return
            left,right = test.left,test.comparators[0]
            if self.slot(left) is None:
                left,right = right,left
            slot = self.slot(left)
            indexed = isinstance(left,ast.Subscript)
            identity = isinstance(test.ops[0],(ast.Is,ast.IsNot))
            key = literal(self.scope,right,self.dependencies)
            if (slot is None or not key or self.indexed not in (None,indexed) or
                    identity and not (isinstance(right,ast.Constant) and right.value is None)):
                self.invalid = True
                return
            self.indexed = indexed
            if slot not in self.selectors:
                label = self.scope.caller+'#'+str(slot)
                self.selectors[slot] = 'message:'+sha256(label.encode()).hexdigest()
            yes = isinstance(test.ops[0],(ast.Eq,ast.Is))
            def guard(arm,when):
                if arm:
                    self.guards.append(dict(**window(self.scope,arm),index=self.selectors[slot],literal=key,
                                            when=when,**{'from':self.scope.caller}))
            guard(node.body,yes)
            guard(node.orelse,not yes)
            # An elif exit can exclude the tail only if its predicate
            # implies all preceding exclusions. Do not turn an OR into AND.
            for arm,when in ((node.body,not yes),(node.orelse,yes)):
                if tail and arm and isinstance(arm[-1],EXITS):
                    if previous and (when or any(i!=slot or k==key or not ok for i,k,ok in previous)):
                        self.invalid = True
                        return
                    guard(tail,when)
            if len(node.orelse)!=1 or not isinstance(node.orelse[0],ast.If):
                return
            previous.append((slot,key,yes))
            node = node.orelse[0]

    def inputs(self, scope, call, message):
        if self.invalid:
            return
        source, value = origin(scope,message)
        if self.unpack or self.indexed:
            if (not isinstance(value,ast.Tuple) or self.unpack and len(value.elts)!=self.size or
                    self.indexed and max(self.selectors)>=len(value.elts) or
                    any(isinstance(item,ast.Starred) for item in value.elts)):
                return
            items = value.elts
        else:
            if isinstance(value,(ast.Dict,ast.List,ast.Set,ast.Starred)) or self.selectors and isinstance(value,ast.Tuple):
                return
            items = [value]
        rows, dependencies = [],set(self.dependencies)
        for index,slot in self.selectors.items():
            owner,expr = origin(source,items[index])
            key = literal(source,items[index],dependencies)
            formal = branches.position(scope,expr) if owner is scope else None
            if not key and formal is None:
                continue
            row = {**scope.flow.at(call),'from':scope.caller,'to':self.scope.caller,'index':slot}
            row.update(dict(literal=key) if key else dict(sourceIndex=formal))
            rows.append(row)
        return rows,dependencies
