"""Find returns that may supply the result without skipping ordinary calls."""
import ast
from weakref import WeakKeyDictionary


_results = WeakKeyDictionary()


def returning(fn, stmt):
    if fn not in _results:
        _results[fn] = _collect(fn.body)
    return stmt in _results[fn]


def _truth(node):
    if isinstance(node, ast.Constant):
        return bool(node.value)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
        value = _truth(node.operand)
        if value is not None:
            return not value


def _collect(body):
    returns = set()

    # Only normal completion reaches a sibling. Break and continue escape
    # through nested suites until handled by the immediately enclosing loop.
    def sequence(statements):
        exits = {'next'}
        for stmt in statements:
            if 'next' not in exits:
                break
            exits.remove('next')
            exits.update(visit(stmt))
        return exits

    def visit(node):
        if isinstance(node, ast.Return):
            returns.add(node)
            return set()
        if isinstance(node, ast.Raise):
            return set()
        if isinstance(node, ast.Break):
            return {'break'}
        if isinstance(node, ast.Continue):
            return {'continue'}
        if isinstance(node, ast.If):
            test = _truth(node.test)
            if test is not None:
                return sequence(node.body if test else node.orelse)
            return sequence(node.body) | sequence(node.orelse)
        if isinstance(node, (ast.Try, ast.TryStar)):
            # An abrupt finally replaces every pending return, even those
            # from a handler or else. A conditional exit can preserve both.
            exits = sequence(node.finalbody)
            if 'next' not in exits:
                return exits
            exits.remove('next')
            paths = sequence(node.body)
            if 'next' in paths:
                paths.remove('next')
                paths.update(sequence(node.orelse))
            for handler in node.handlers:
                paths.update(sequence(handler.body))
            return exits | paths
        if isinstance(node, (ast.For, ast.AsyncFor, ast.While)):
            test = _truth(node.test) if isinstance(node, ast.While) else None
            paths = sequence(node.body) if test is not False else set()
            # Exhaustion enters else, a break jumps over it. A for loop
            # can receive an empty iterable regardless of its body.
            exits = sequence(node.orelse) if test is not True else set()
            if 'break' in paths:
                exits.add('next')
            return exits
        if isinstance(node, (ast.With, ast.AsyncWith)):
            # __exit__ can suppress an exception during evaluation.
            return sequence(node.body) | {'next'}
        if isinstance(node, ast.Match):
            exits = set()
            for case in node.cases:
                guard = _truth(case.guard) if case.guard else True
                if guard is not False:
                    exits.update(sequence(case.body))
                if guard is True and isinstance(case.pattern, ast.MatchAs) and case.pattern.pattern is None:
                    return exits
            return exits | {'next'}
        # Nested declarations own their returns, including synthetic lambdas.
        return {'next'}

    sequence(body)
    return returns
