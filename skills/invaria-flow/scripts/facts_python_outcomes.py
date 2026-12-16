"""A deliberately narrow check for a finite result falling through a caller's dispatch.

Only compare primitive constants read from the AST. No expression from the target is
executed. A finding proves a structural fallthrough for a given value, not that the
callee will produce it with these arguments or that returning None is a defect.
"""
from __future__ import annotations

import ast
import operator
from collections import defaultdict
from dataclasses import dataclass


UNKNOWN = object()


def literal(expr):
    if expr is None:
        return None
    if isinstance(expr, ast.Constant) and isinstance(expr.value, (str, int, bool, type(None))):
        return expr.value
    if isinstance(expr, ast.UnaryOp) and isinstance(expr.operand, ast.Constant):
        if type(expr.operand.value) is int:
            if isinstance(expr.op, ast.USub):
                return -expr.operand.value
            if isinstance(expr.op, ast.UAdd):
                return expr.operand.value
    return UNKNOWN


def declared(node):
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
        yield from declared(node.left)
        yield from declared(node.right)
    elif isinstance(node, ast.Subscript):
        name = node.value
        if getattr(name, "id", None) == "Literal" or getattr(name, "attr", None) == "Literal":
            for expr in node.slice.elts if isinstance(node.slice, ast.Tuple) else [node.slice]:
                if (value := literal(expr)) is not UNKNOWN:
                    yield value, expr.lineno


@dataclass(slots=True)
class Contract:
    declaration: ast.FunctionDef | ast.AsyncFunctionDef
    proven: bool
    values: list


def contract(node, returns, generator, limits):
    if generator:
        return None
    proven = not (node.decorator_list or limits)
    values = {}
    for row, expr in returns:
        value = literal(expr)
        if value is UNKNOWN:
            proven = False
            continue
        if row["kind"] == "implicit":
            # A syntactic fallthrough is not an explicitly declared business outcome.
            proven = False
            continue
        key = type(value), value
        values.setdefault(key, []).append((row["line"], "return"))
    for value, line in declared(node.returns):
        values.setdefault((type(value), value), [(line, "annotation")])
    if len(values) < 2:
        return None
    return Contract(node, proven,
                    [(v, sites) for (_, v), sites in values.items()])


def compared(expr, variable):
    if isinstance(variable, str):
        return isinstance(expr, ast.Name) and expr.id == variable
    return expr is variable


def operand(expr, bindings):
    return bindings.get(expr.id if isinstance(expr, ast.Name) else expr, literal(expr))


def evaluate(expr, bindings, *, truth=False):
    """Tri-state. Only perform comparisons between known primitive constants."""
    if isinstance(expr, ast.UnaryOp) and isinstance(expr.op, ast.Not):
        result = evaluate(expr.operand, bindings, truth=truth)
        return None if result is None else not result
    if isinstance(expr, ast.BoolOp):
        parts = [evaluate(part, bindings, truth=truth) for part in expr.values]
        if None in parts:
            return None
        return all(parts) if isinstance(expr.op, ast.And) else any(parts)
    if not isinstance(expr, ast.Compare) or len(expr.ops) != 1:
        value = operand(expr, bindings)
        return bool(value) if truth and value is not UNKNOWN else None
    left, right, op = expr.left, expr.comparators[0], expr.ops[0]
    value = operand(left, bindings)
    if value is UNKNOWN:
        return None
    if isinstance(op, (ast.In, ast.NotIn)):
        if isinstance(right, (ast.List, ast.Set, ast.Tuple)):
            choices = [literal(item) for item in right.elts]
            if UNKNOWN not in choices:
                return (value in choices) == isinstance(op, ast.In)
        return None
    other = operand(right, bindings)
    if other is UNKNOWN:
        return None
    if isinstance(op, (ast.Eq, ast.NotEq)):
        return (value == other) == isinstance(op, ast.Eq)
    if isinstance(op, (ast.Is, ast.IsNot)) and (type(other) in (bool, type(None)) or type(value) in (bool, type(None))):
        return (value is other) == isinstance(op, ast.Is)
    order = {ast.Lt: operator.lt, ast.LtE: operator.le, ast.Gt: operator.gt, ast.GtE: operator.ge}
    if type(op) in order and type(value) is type(other) and type(value) in (int, str):
        return order[type(op)](value, other)
    return None


def matches(pattern, value):
    if isinstance(pattern, ast.MatchAs):
        return True if not pattern.pattern else matches(pattern.pattern, value)
    if isinstance(pattern, ast.MatchSingleton):
        return pattern.value is value
    if isinstance(pattern, ast.MatchValue):
        item = literal(pattern.value)
        return None if item is UNKNOWN else item == value
    if isinstance(pattern, ast.MatchOr):
        parts = [matches(part, value) for part in pattern.patterns]
        return True if True in parts else None if None in parts else False
    return None


@dataclass(slots=True)
class Check:
    function: str
    call: dict
    awaited: bool
    first: dict
    variable: str | ast.expr
    arms: list
    candidate: bool
    invocation: ast.Call


def source(stmt):
    """Recognise direct dispatch and one unmodified assignment, never a name-only guess."""
    if isinstance(stmt, (ast.Assign, ast.AnnAssign)):
        if isinstance(stmt, ast.Assign) and len(stmt.targets) != 1:
            return None
        name = stmt.targets[0] if isinstance(stmt, ast.Assign) else stmt.target
        if isinstance(name, ast.Name):
            return stmt.value, name.id
    if isinstance(stmt, ast.Match):
        return stmt.subject, stmt.subject
    if isinstance(stmt, ast.If) and isinstance(stmt.test, ast.Compare):
        for operand in [stmt.test.left, *stmt.test.comparators]:
            if isinstance(operand, (ast.Call, ast.Await)):
                return operand, operand
    return None


def dispatches(fn, syntax, calls):
    if not calls or not fn["branches"]:
        return []
    cfg = fn["cfg"]
    nodes = {row["id"]: row for row in cfg["nodes"]}
    edges = defaultdict(dict)
    for edge in cfg["edges"]:
        edges[edge["from"]][edge["kind"]] = edge["to"]
    checks = []
    for key, stmt in syntax.items():
        if nodes[key]["kind"] not in ("statement", "if", "match") or not (pair := source(stmt)):
            continue
        origin, variable = pair
        awaited = isinstance(origin, ast.Await)
        callee = origin.value if awaited else origin
        if callee not in calls:
            continue
        first = edges[key].get("next") if isinstance(variable, str) else key
        if not first or nodes[first]["kind"] not in ("if", "match"):
            continue

        # Follow only false edges. Explicit fallbacks, unrelated statements, reassignments,
        # loops, and non-local jumps all terminate this proof.
        arms, cursor, exits = [], first, False
        while cursor and len(arms) <= len(nodes):
            kind = nodes[cursor]["kind"]
            if kind == "match" and compared(syntax[cursor].subject, variable):
                cursor = edges[cursor].get("next")
            elif kind in ("if", "case"):
                arms.append(syntax[cursor].test if kind == "if" else syntax[cursor])
                on_match = edges[cursor].get("true")
                if on_match and nodes[on_match]["kind"] in ("return", "raise"):
                    exits = True
                cursor = edges[cursor].get("false")
            else:
                break
        if arms and cursor and nodes[cursor]["kind"] == "implicit":
            candidate = bool(not exits or cfg["limitations"] or calls[callee].get("condition"))
            checks.append(Check(fn["id"], calls[callee], awaited, nodes[first], variable, arms, candidate, callee))
    return checks


def bind_arguments(declaration, invocation, receiver):
    """Bind primitive positional, keyword-only and default values without calling Python code."""
    args = declaration.args
    pos = [a.arg for a in (*args.posonlyargs, *args.args)]
    named = {a.arg for a in (*args.args, *args.kwonlyargs)}
    actual = [literal(arg) for arg in invocation.args]
    if receiver:
        actual.insert(0, UNKNOWN)
    if len(actual) > len(pos) or any(isinstance(a, ast.Starred) for a in invocation.args):
        return UNKNOWN
    bound = dict(zip(pos, actual))
    for kw in invocation.keywords:
        if kw.arg not in named or kw.arg in bound:
            return UNKNOWN
        bound[kw.arg] = literal(kw.value)
    for name, expr in zip(reversed(pos), reversed(args.defaults)):
        bound.setdefault(name, literal(expr))
    for name, expr in zip(args.kwonlyargs, args.kw_defaults):
        if expr is not None:
            bound.setdefault(name.arg, literal(expr))
    if not (named | set(pos)) <= bound.keys():
        return UNKNOWN
    return bound


def specialize(provider, check, missing):
    """Restrict the proof to the path selected by literal arguments, if any.

    The whitelist consists of passive docstrings, if/match decisions, primitive
    comparisons and literal returns. Never execute a predicate, descriptor or call.
    """
    declaration = provider.declaration
    bound = bind_arguments(declaration, check.invocation, check.call["resolution"] == "self")
    if bound is UNKNOWN:
        return UNKNOWN
    if not any(value is not UNKNOWN for value in bound.values()):
        return missing
    if declaration.decorator_list or check.call["resolution"] == "self":
        return UNKNOWN
    pending = list(reversed(declaration.body))
    while pending:
        stmt = pending.pop()
        if isinstance(stmt, ast.Pass) or (isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant)):
            continue
        if isinstance(stmt, ast.If):
            test = evaluate(stmt.test, bound, truth=True)
            if test is None:
                return UNKNOWN
            pending.extend(reversed(stmt.body if test else stmt.orelse))
        elif isinstance(stmt, ast.Match):
            value = operand(stmt.subject, bound)
            if value is UNKNOWN:
                return UNKNOWN
            for case in stmt.cases:
                match = matches(case.pattern, value)
                if match is None or any(isinstance(p, ast.MatchAs) and p.name for p in ast.walk(case.pattern)):
                    return UNKNOWN
                if match and case.guard:
                    match = evaluate(case.guard, bound, truth=True)
                    if match is None:
                        return UNKNOWN
                if match:
                    pending.extend(reversed(case.body))
                    break
        elif isinstance(stmt, ast.Return):
            expr, line = stmt.value, stmt.lineno
            while isinstance(expr, ast.IfExp):
                test = evaluate(expr.test, bound, truth=True)
                if test is None:
                    return UNKNOWN
                expr = expr.body if test else expr.orelse
                line = expr.lineno
            if (value := literal(expr)) is UNKNOWN:
                return UNKNOWN
            return [(v, [(line, "return")]) for v, _ in missing if type(v) is type(value) and v == value]
        elif isinstance(stmt, ast.Raise):
            return []
        else:
            return UNKNOWN
    return []


def gaps(checks, contracts, diagnostics):
    results = []
    for check in checks:
        target = check.call["target"]
        provider = contracts.get(target)
        if not provider or isinstance(provider.declaration, ast.AsyncFunctionDef) != check.awaited:
            continue
        missing, recognized = [], False
        for value, sites in provider.values:
            decisions = [matches(arm, value) if isinstance(arm, ast.pattern)
                         else evaluate(arm, {check.variable: value}) for arm in check.arms]
            recognized |= True in decisions
            if all(decision is False for decision in decisions):
                missing.append((value, sites))
        if not recognized or not missing:
            continue
        missing = specialize(provider, check, missing)
        if missing is UNKNOWN:
            diagnostics.append(dict(file=check.function.rsplit("::", 1)[0], line=check.call["line"],
                                    message=f'{check.call["name"]} 的实参或返回路径无法静态确定，跳过遗漏判定。'))
            continue
        for value, sites in missing:
            typed = sites[0][1] == "annotation"
            proven = provider.proven and not typed and not check.candidate and check.call["resolution"] != "self"
            display = str(value).encode("utf-8", "backslashreplace").decode()
            origin = "的返回类型列出" if typed else "可返回"
            results.append(dict(kind="unhandled-outcome", function=check.function, node=check.first["id"],
                                line=check.first["line"], callLine=check.call["line"], target=target,
                                value=display, confidence="proven" if proven else "candidate",
                                message=f'{check.call["name"]} {origin} {display}。若取得该值，'
                                        f'第 {check.first["line"]} 行起的分支均未匹配，随后隐式返回 None。',
                                related=[dict(file=target.rsplit("::", 1)[0], line=line) for line, _ in sites]))
    return results
