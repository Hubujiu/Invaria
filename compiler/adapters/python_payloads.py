
"""Guard against mutable values returned by Python's dictionary read APIs.

A dictionary copy and a values view can point at the same nested objects.
Collect all mutations before classifying borrows so that module order does not
hide a later change, including a copy between two different dictionaries.
"""
import ast
from collections import Counter, defaultdict

SCALARS = {'int', 'bool', 'float', 'complex', 'str', 'bytes'}
BORROWS = {'get', '__getitem__', 'items', 'values', 'copy'}


class Payloads:
    def __init__(self):
        self.loads = {}
        self.stores = []
        self.variables = {}
        self.parameters = {}
        self.initial = []

    def function(self, scope, func):
        args = func.args
        self.parameters[scope] = {a.arg for a in (*args.posonlyargs, *args.args, *args.kwonlyargs)
                                  if isinstance(a.annotation, ast.Name) and a.annotation.id in SCALARS}

    def locals(self, scope):
        if scope not in self.variables:
            changes = Counter(n.id for stmt in scope.statements for n in ast.walk(stmt)
                              if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Store, ast.Del)))
            names = {k: None for k in self.parameters.get(scope, ()) if not changes[k]}
            for stmt in scope.statements:
                target = None
                if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
                    target = stmt.targets[0]
                if isinstance(stmt, ast.AnnAssign) and stmt.value:
                    target = stmt.target
                if isinstance(target, ast.Name) and changes[target.id] == 1 and target.id not in scope.parameters:
                    names[target.id] = stmt.value
            self.variables[scope] = names
        return self.variables[scope]

    def observe(self, fact, scope, parent, parents):
        operation, method = fact['kind'], fact['method']
        call = parents.get(parent)
        if operation == 'read' and method in BORROWS:
            self.loads[parent if isinstance(parent, ast.Subscript) else call] = fact
        if operation != 'write':
            return
        if method == '__ior__' and isinstance(parent, ast.AugAssign):
            self.stores.append((fact, scope, parent.value, True))
        elif method == '__setitem__' and isinstance(parent, ast.Subscript):
            self.stores.append((fact, scope, getattr(call, 'value', None), False))
        elif isinstance(call, ast.Call):
            if method in ('__setitem__', 'setdefault') and len(call.args) >= 2:
                self.stores.append((fact, scope, call.args[1], False))
            elif method in ('update', '__ior__'):
                self.stores.append((fact, scope, call, True))

    def finish(self, accesses):
        unsafe, depends = set(), defaultdict(set)
        flagged = []

        def check(dst, scope, node, mapping=False):
            # Bound expression depth and expansion through local aliases.
            memo = {}
            def scalar(value, depth=0):
                if depth > 48 or value is None:
                    return False
                if value in memo:
                    return memo[value]
                if isinstance(value, ast.Constant):
                    return True
                memo[value] = False
                if isinstance(value, ast.Name):
                    names = self.locals(scope)
                    ok = value.id in names and (names[value.id] is None or scalar(names[value.id], depth+1))
                elif isinstance(value, ast.BinOp):
                    ok = scalar(value.left, depth+1) and scalar(value.right, depth+1)
                elif isinstance(value, ast.UnaryOp):
                    ok = scalar(value.operand, depth+1)
                elif isinstance(value, ast.IfExp):
                    ok = scalar(value.body, depth+1) and scalar(value.orelse, depth+1)
                elif value in self.loads and self.loads[value]['method'] in ('get', '__getitem__'):
                    depends[self.loads[value]['binding']].add(dst)
                    ok = not isinstance(value, ast.Call) or (not value.keywords and
                            all(scalar(a, depth+1) for a in value.args[1:]))
                else:
                    ok = False
                memo[value] = ok
                return ok

            def literal(d):
                return isinstance(d, ast.Dict) and None not in d.keys and all(map(scalar, d.values))

            if not mapping:
                return scalar(node)
            if isinstance(node, ast.Call):
                return (len(node.args) <= 1 and all(map(literal, node.args)) and
                        all(kw.arg and scalar(kw.value) for kw in node.keywords))
            return literal(node)

        for dst, scope, value in self.initial:
            if not check(dst, scope, value, True):
                unsafe.add(dst)
        for fact, scope, value, mapping in self.stores:
            if not check(fact['binding'], scope, value, mapping):
                unsafe.add(fact['binding'])
                flagged.append(dict(fact, kind='unknown', method='mutable value'))
        pending = list(unsafe)
        while pending:
            for dst in depends[pending.pop()] - unsafe:
                unsafe.add(dst)
                pending.append(dst)
        for fact in self.loads.values():
            if fact['binding'] in unsafe:
                fact.update(kind='unknown', method=fact['method']+' mutable value')
        accesses.extend(flagged)
