"""Literal equality on unmodified parameters.

A syntactic guard cannot create a call. The linker must independently find
that call before even one of its arguments can select a branch.
"""
import ast
from hashlib import sha256

from .bindings import binding
from .facts_python import FUNCTIONS


def literal(expr):
    negative = isinstance(expr,ast.UnaryOp) and isinstance(expr.op,ast.USub)
    value = expr.operand if negative else expr
    if not isinstance(value, ast.Constant):
        return
    raw = value.value
    if type(raw) is str and not negative:
        if not raw.isascii() and any(0xd800<=ord(char)<=0xdfff for char in raw):
            return
        tag = 's:' + raw
    elif type(raw) in (bool,int) and abs(raw)<2**53:
        # Python == treats True and 1 as equal, unlike identity tests.
        tag = 'i:' + str(-int(raw) if negative else int(raw))
    else:
        return
    return sha256(tag.encode()).hexdigest()


def keyword_slots(params):
    # Branch slots are numeric. A keyword-only parameter may follow the
    # fixed arguments only if no variadic position can occupy that slot.
    named = params.args if params.vararg else params.args + params.kwonlyargs
    return {p.arg:i for i,p in enumerate(named,len(params.posonlyargs))}


def position(scope,expr):
    if (isinstance(expr,ast.Name) and isinstance(scope.flow.node,FUNCTIONS) and
            (scope.parameter_owner==scope.caller or scope.scope.generator) and binding(scope,expr.id) is scope):
        if expr.id in scope.positions:
            return scope.positions[expr.id]
        return scope.keyword_slots.get(scope.parameter_owner,{}).get(expr.id)


def alternatives(expr,depth=0):
    if depth>12:
        return
    if not isinstance(expr,ast.IfExp):
        key = literal(expr)
        return {key} if key else None
    yes = alternatives(expr.body,depth+1)
    no = alternatives(expr.orelse,depth+1)
    if yes and no and len(yes | no)<=16:
        return yes | no


def domain(keys):
    return {'literal':next(iter(keys))} if len(keys)==1 else {'literals':sorted(keys)}


def supplied(scope,call,to,offset,imported):
    for index,arg in enumerate(call.args, offset):
        if isinstance(arg,ast.Starred):
            return
        yield index,arg
    if imported or not call.keywords:
        return
    # The callee ID must refer to a signature in this file. Never derive
    # positions from caller order, **unpacking or receiver names.
    slots = scope.keyword_slots.get(to,{})
    named = {}
    for arg in call.keywords:
        index = slots.get(arg.arg)
        if index is None or index < offset + len(call.args) or index in named:
            return
        named[index] = arg.value
    yield from named.items()


def arguments(flow,call,to,offset,imported):
    if not to or not isinstance(call,ast.Call):
        return
    # A bound descriptor inserts a receiver. Unpacking can supply additional
    # arguments, so neither case has an ordinary fixed argument list.
    names = [arg.arg for arg in call.keywords]
    if (not offset and not any(isinstance(arg,ast.Starred) for arg in call.args)
            and None not in names and len(set(names))==len(names)):
        shape = {**flow.at(call),'from':flow.scope.caller,'to':to,'positional':len(call.args)}
        if names:
            shape['keywords'] = names
        if imported:
            shape['imported'] = True
        flow.syntax.setdefault('callShapes',[]).append(shape)
    for index,arg in supplied(flow.scope,call,to,offset,imported):
        keys = alternatives(arg)
        source = position(flow.scope,arg)
        if not keys and source is None:
            continue
        row = {**flow.at(call),'from':flow.scope.caller,'to':to,'index':index}
        if imported:
            row['imported'] = True
        if keys:
            row.update(domain(keys))
        else:
            row['sourceIndex'] = source
        flow.syntax.setdefault('actuals',[]).append(row)


def comparison(scope,expr,depth=0):
    if depth>16:
        return
    invert = isinstance(expr,ast.UnaryOp) and isinstance(expr.op,ast.Not)
    if invert:
        expr = expr.operand
    if isinstance(expr,ast.BoolOp) and len(expr.values)<=16:
        truth = isinstance(expr.op,ast.Or)
        keys, index = set(), None
        for part in expr.values:
            test = comparison(scope,part,depth+1)
            if not test or test[2]!=truth or index is not None and test[0]!=index:
                return
            index = test[0]
            keys.update(test[1])
        if 0<len(keys)<=16:
            return index,keys,truth!=invert
        return
    if (isinstance(expr,ast.Compare) and len(expr.ops)==1 and isinstance(expr.ops[0],(ast.In,ast.NotIn))
            and isinstance(expr.comparators[0],(ast.Tuple,ast.List,ast.Set))):
        elements = expr.comparators[0].elts
        index = position(scope,expr.left)
        if index is not None and 0<len(elements)<=16:
            keys = set(map(literal,elements))
            if None not in keys:
                return index,keys,isinstance(expr.ops[0],ast.In)!=invert
        return
    if (not isinstance(expr,ast.Compare) or len(expr.ops)!=1 or
            not isinstance(expr.ops[0],(ast.Eq,ast.NotEq))):
        return
    left, right = expr.left,expr.comparators[0]
    if not isinstance(left,ast.Name):
        left,right = right,left
    index, key = position(scope,left),literal(right)
    if index is not None and key:
        return index,{key},isinstance(expr.ops[0],ast.Eq)!=invert


def inspect(scope,node):
    if (not isinstance(scope.flow.node,FUNCTIONS) or
            scope.flow.node.decorator_list or not isinstance(node,(ast.If,ast.IfExp))):
        return
    check = comparison(scope,node.test)
    if not check:
        return
    index,keys,truth = check

    def guard(arm,when):
        if not arm:
            return
        start,end = (arm[0],arm[-1]) if isinstance(arm,list) else (arm,arm)
        # Decorator expressions are evaluated before the declaration line.
        start = (getattr(start,'decorator_list',()) or (start,))[0]
        line = scope.scope.src.lines[end.end_lineno-1][:end.end_col_offset].decode()
        row = {**scope.flow.at(start),'from':scope.caller,'end':end.end_lineno,
               'endColumn':len(line.encode('utf-16-le'))//2+1,'index':index,**domain(keys),'when':when}
        scope.flow.syntax.setdefault('guards',[]).append(row)

    guard(node.body,truth)
    guard(node.orelse,not truth)
    # Do not extend across a loop, exception handler or enclosing suite.
    top = scope.flow.node.body
    if isinstance(node,ast.If) and node in top:
        for arm,when in ((node.body,not truth),(node.orelse,truth)):
            if arm and isinstance(arm[-1],(ast.Return,ast.Raise)):
                guard(top[top.index(node)+1:],when)
