"""Immediate expressions in a function-local class declaration.

The suite runs when the definition is reached. Its namespace is distinct
from the enclosing function and its methods do not execute on definition.
Use the ordinary visitor only on expressions that resolve in that function.
"""
import ast
from . import branches
from .bindings import standard
from .facts_python import FUNCTIONS, Scope


def mangled(name):
    return name.startswith('__') and not name.endswith('__')


def local_suite(owner, node, child, problem):
    if not isinstance(owner.flow.node, FUNCTIONS):
        return False

    def uncertain(expr):
        problem(expr, owner.caller, 'dynamic-dispatch', 'Class definition may execute code in its own namespace')

    # Decorator factories, evaluated bases and keywords are ordinary outer
    # expressions. Calling the resulting decorator is a separate operation.
    for expr in (*node.decorator_list, *node.bases, *(k.value for k in node.keywords)):
        owner.visit(expr)
    if node.decorator_list:
        uncertain(node.decorator_list[0])
    # A user metaclass may supply an arbitrary __prepare__ mapping. Avoid
    # attributing a name in that mapping to a homonymous lexical binding.
    if (node.keywords or node.bases and
            (len(node.bases)!=1 or standard(owner,node.bases[0])!='builtins.object')):
        uncertain(node)
        return False
    scope = child.scope if child else Scope(owner.scope.src, node)
    hidden = set(scope.names) | {'__name__','__module__','__qualname__','__class__','__annotations__'}
    if prefix := node.name.lstrip('_'):
        hidden.update('_' + prefix + key for key in scope.names if mangled(key))
    # A class-local alias can hand the live namespace to another operation.
    # Include definition-time defaults, but never inspect delayed method code.
    def immediate():
        for stmt in node.body:
            if isinstance(stmt, FUNCTIONS):
                yield from stmt.decorator_list
                yield stmt.args
            else:
                yield stmt

    if scope.star or any(isinstance(expr,(ast.Name,ast.Attribute)) and isinstance(expr.ctx,ast.Load) and
                         standard(owner,expr) in ('builtins.exec','builtins.locals','builtins.vars')
                         for item in immediate() for expr in ast.walk(item)):
        uncertain(node)
        return False

    def external(expr):
        for part in ast.walk(expr):
            if isinstance(part, ast.Name) and (part.id in hidden or mangled(part.id)):
                return False
            if isinstance(part, ast.Attribute) and mangled(part.attr):
                return False
            if isinstance(part, (ast.NamedExpr, ast.Lambda, ast.GeneratorExp, ast.ListComp, ast.DictComp, ast.SetComp)):
                return False
        return True

    def visit(statement):
        if isinstance(statement, (ast.Pass, ast.Global, ast.Nonlocal)):
            return
        if isinstance(statement, FUNCTIONS):
            if child and statement in child.defs:
                return  # Method headers have their own normal traversal.
            if not (statement.decorator_list or statement.args.defaults or any(statement.args.kw_defaults)):
                return
        if isinstance(statement, ast.Expr) and external(statement.value):
            owner.visit(statement.value)
            return
        if isinstance(statement, (ast.Assign, ast.AnnAssign)):
            targets = statement.targets if isinstance(statement,ast.Assign) else [statement.target]
            if (all(isinstance(t,ast.Name) or isinstance(t,ast.Subscript) and external(t) for t in targets)
                    and (statement.value is None or external(statement.value))):
                if statement.value is not None:
                    owner.visit(statement.value)
                for target in targets:
                    if isinstance(target,ast.Subscript):
                        owner.visit(target)
                if isinstance(statement,ast.AnnAssign) and any(isinstance(x,ast.Call) for x in ast.walk(statement.annotation)):
                    uncertain(statement.annotation)
                return
        if isinstance(statement, ast.If) and external(statement.test):
            branches.inspect(owner,statement)
            owner.truth(statement.test)
            owner.visit(statement.test)
            for nested in (*statement.body, *statement.orelse):
                visit(nested)
            return
        uncertain(statement)
        if child:
            child.class_body_writes(statement)

    for stmt in node.body:
        visit(stmt)
    return True
