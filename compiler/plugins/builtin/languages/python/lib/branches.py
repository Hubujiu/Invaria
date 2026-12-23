"""Literal equality on unmodified positional parameters.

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


def position(scope,expr):
    if (isinstance(expr,ast.Name) and isinstance(scope.flow.node,FUNCTIONS) and
            (scope.parameter_owner==scope.caller or scope.scope.generator) and binding(scope,expr.id) is scope):
        return scope.positions.get(expr.id)


def arguments(flow,call,to,offset,imported):
    if not to or not isinstance(call,ast.Call):
        return
    for index,arg in enumerate(call.args, offset):
        if isinstance(arg,ast.Starred):
            break
        key = literal(arg)
        source = position(flow.scope,arg)
        if not key and source is None:
            continue
        row = {**flow.at(call),'from':flow.scope.caller,'to':to,'index':index}
        if imported:
            row['imported'] = True
        if key:
            row['literal'] = key
        else:
            row['sourceIndex'] = source
        flow.syntax.setdefault('actuals',[]).append(row)


def comparison(scope,expr):
    invert = isinstance(expr,ast.UnaryOp) and isinstance(expr.op,ast.Not)
    if invert:
        expr = expr.operand
    if (not isinstance(expr,ast.Compare) or len(expr.ops)!=1 or
            not isinstance(expr.ops[0],(ast.Eq,ast.NotEq))):
        return
    left, right = expr.left,expr.comparators[0]
    if not isinstance(left,ast.Name):
        left,right = right,left
    index, key = position(scope,left),literal(right)
    if index is not None and key:
        return index,key,isinstance(expr.ops[0],ast.Eq)!=invert


def inspect(scope,node):
    if (not isinstance(scope.flow.node,FUNCTIONS) or
            scope.flow.node.decorator_list or not isinstance(node,(ast.If,ast.IfExp))):
        return
    check = comparison(scope,node.test)
    if not check:
        return
    index,key,truth = check

    def guard(arm,when):
        if not arm:
            return
        start,end = (arm[0],arm[-1]) if isinstance(arm,list) else (arm,arm)
        # Decorator expressions are evaluated before the declaration line.
        start = (getattr(start,'decorator_list',()) or (start,))[0]
        line = scope.scope.src.lines[end.end_lineno-1][:end.end_col_offset].decode()
        row = {**scope.flow.at(start),'from':scope.caller,'end':end.end_lineno,
               'endColumn':len(line.encode('utf-16-le'))//2+1,'index':index,'literal':key,'when':when}
        scope.flow.syntax.setdefault('guards',[]).append(row)

    guard(node.body,truth)
    guard(node.orelse,not truth)
    # Do not extend across a loop, exception handler or enclosing suite.
    top = scope.flow.node.body
    if isinstance(node,ast.If) and node in top:
        for arm,when in ((node.body,not truth),(node.orelse,truth)):
            if arm and isinstance(arm[-1],(ast.Return,ast.Raise)):
                guard(top[top.index(node)+1:],when)
