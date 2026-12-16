"""Extract lexical Python evidence without importing, invoking, or tracing the target."""
from __future__ import annotations

import ast
from pathlib import PurePosixPath


def _expr(node):
    return ast.unparse(node).strip()[:250] if node is not None else ""


def _qual(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        obj = _qual(node.value)
        return obj + "." + node.attr if obj else ""
    if isinstance(node, ast.Subscript):
        return _qual(node.value)
    return ""


def _span(node):
    return {"line": node.lineno, "end": node.end_lineno or node.lineno}


def _imports(tree, name, is_package):
    origin = name.split(".") if is_package else name.split(".")[:-1]
    imports = {}
    for row in tree.body:
        if isinstance(row, ast.Import):
            for alias in row.names:
                imports[alias.asname or alias.name.split(".")[0]] = (
                    alias.name if alias.asname else alias.name.split(".")[0])
        if isinstance(row, ast.ImportFrom):
            parent = origin[:len(origin) - row.level + 1] if row.level else []
            for alias in row.names:
                if alias.name != "*":
                    imports[alias.asname or alias.name] = ".".join(
                        p for p in [*parent, row.module, alias.name] if p)
    return imports


def _target(expr, imports):
    key, _, tail = expr.partition(".")
    return ".".join(p for p in (imports.get(key, key), tail) if p)


def _decorator(dec):
    return _qual(dec.func if isinstance(dec, ast.Call) else dec)


def _literal(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else ""


def _class(node, outer, imports):
    bases = [_qual(x) or _expr(x) for x in node.bases]
    decs = [_decorator(x) for x in node.decorator_list]
    fields, table, abstract = [], "", False
    for stmt in node.body:
        if isinstance(stmt, ast.ClassDef) and stmt.name == "Meta":
            for arg in stmt.body:
                if isinstance(arg, ast.Assign) and _qual(arg.targets[0]) == "db_table":
                    table = _literal(arg.value)
                if isinstance(arg, ast.Assign) and _qual(arg.targets[0]) == "abstract":
                    abstract = isinstance(arg.value, ast.Constant) and arg.value.value is True
        if not isinstance(stmt, (ast.Assign, ast.AnnAssign)):
            continue
        target = stmt.targets[0] if isinstance(stmt, ast.Assign) else stmt.target
        if not isinstance(target, ast.Name):
            continue
        name = target.id
        if name == "__tablename__":
            table = _literal(stmt.value)
        if isinstance(stmt.value, ast.Call):
            kind = _qual(stmt.value.func).split(".")[-1]
            if kind.endswith("Field") or kind in {"Column", "mapped_column", "ForeignKey", "OneToOneField"}:
                attrs = {kw.arg: _expr(kw.value) for kw in stmt.value.keywords
                         if kw.arg in {"null", "nullable", "blank", "unique", "primary_key", "max_length",
                                       "db_column", "validators", "choices", "on_delete"}}
                fields.append({"name": name, "type": kind, **_span(stmt), "constraints": attrs})
    model = any(_target(b, imports).startswith("django.db.models.Model") for b in bases)
    entity = bool(table or model or fields)
    return {"name": node.name, **_span(node), "kind": "class", "owner": outer,
            "qualified": ".".join(filter(None, (outer, node.name))),
            "bases": bases, "extends": bases[0] if bases else "", "annotations": decs,
            "abstract": abstract, "table": table, "entity": entity, "fields": fields}


class _Body(ast.NodeVisitor):
    def __init__(self, node, owner, imports):
        self.owner, self.imports = owner, imports
        self.calls, self.branches, self.guards, self.pending = [], [], [], []
        self.guards_here, self.when, self.loops = [], [], []
        self.parameters = [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]
        self.bindings = {arg.arg: _expr(arg.annotation) for arg in self.parameters}
        for dec in node.decorator_list:
            self.protect(dec, node, "method")
        self.walk(node.body)

    def protect(self, expr, span, scope):
        text = _expr(expr)
        name = _target(_decorator(expr), self.imports)
        short = name.split(".")[-1]
        if name in {"django.db.transaction.atomic", "transaction.atomic"} or short in {
                "traced_atomic_transaction", "transaction_with_commit_on_errors", "atomic_transaction"}:
            kind = "transaction"
        elif short in {"lock", "mutex", "synchronized", "rlock"} or short.endswith("_lock"):
            kind = "synchronized"
        elif short == "atomic" or (scope == "block" and short in {"begin", "begin_nested"}):
            kind = "transaction-candidate"
        else:
            return
        guard_id = "g" + str(len(self.guards) + 1)
        guard = {"kind": kind, "id": guard_id, "scope": scope, "declaredOn": scope,
                 **_span(span), "sourceLine": expr.lineno, "expression": text, "resolved": name,
                 "parents": list(self.guards_here), "requiresVerification": True}
        if kind == "synchronized":
            guard["monitor"] = text
        self.guards.append(guard)
        self.guards_here.append(guard_id)

    def walk(self, body, cond=""):
        if cond:
            self.when.append(cond)
        for statement in body:
            self.visit(statement)
        if cond:
            self.when.pop()

    def fact(self, node, kind, condition="", value="", exception="", **extra):
        self.branches.append({"kind": kind, **_span(node), "condition": condition, "value": value,
                              "exception": exception, "label": (kind+" "+(condition or value or exception)).strip(),
                              "when": self.when[:], "guards": self.guards_here[:], **extra})

    def visit_With(self, node):
        active = len(self.guards_here)
        for item in node.items:
            self.visit(item.context_expr)
            self.protect(item.context_expr, node, "block")
        self.walk(node.body)
        del self.guards_here[active:]

    visit_AsyncWith = visit_With

    def visit_If(self, node):
        cond = _expr(node.test)
        self.fact(node, "if", cond, thenLine=node.body[0].lineno,
                  elseLine=node.orelse[0].lineno if node.orelse else None)
        self.visit(node.test)
        self.walk(node.body, cond)
        self.walk(node.orelse, "not (" + cond + ")")

    def visit_IfExp(self, node):
        self.fact(node, "ternary", _expr(node.test), yes=_expr(node.body), no=_expr(node.orelse))
        self.generic_visit(node)

    def visit_ExceptHandler(self, node):
        kind = _expr(node.type) or "BaseException"
        self.fact(node, "except", exception=kind)
        self.walk(node.body, "except " + kind)

    def visit_Match(self, node):
        self.visit(node.subject)
        for case in node.cases:
            expr = _expr(node.subject) + " matches " + _expr(case.pattern)
            if case.guard:
                expr += " if " + _expr(case.guard)
                self.visit(case.guard)
            self.fact(case.pattern, "case", expr)
            self.walk(case.body, expr)

    def visit_For(self, node):
        cond = _expr(node.test) if isinstance(node, ast.While) else _expr(node.target) + " in " + _expr(node.iter)
        self.fact(node, "while" if isinstance(node, ast.While) else "for", cond,
                  loopHead=node.lineno, bodyLine=node.body[0].lineno, backEdgeCandidate=True)
        self.visit(node.test if isinstance(node, ast.While) else node.iter)
        self.loops.append(node.lineno)
        self.walk(node.body, cond)
        self.loops.pop()
        self.walk(node.orelse, "loop exhausted")

    visit_AsyncFor = visit_For
    visit_While = visit_For

    def visit_Continue(self, node):
        self.fact(node, "continue", loopHead=self.loops[-1] if self.loops else None)

    def visit_Break(self, node):
        self.fact(node, "break", loopHead=self.loops[-1] if self.loops else None)

    def visit_Raise(self, node):
        raised = node.exc.func if isinstance(node.exc, ast.Call) else node.exc
        self.fact(node, "raise", exception=_expr(raised) or "re-raise", value=_expr(node.exc))
        self.generic_visit(node)

    def visit_Return(self, node):
        self.fact(node, "return", value=_expr(node.value) or "None")
        self.generic_visit(node)

    def visit_Assign(self, node):
        for attr in node.targets:
            if not isinstance(attr, ast.Attribute):
                continue
            if isinstance(node.value, ast.BinOp) and any(
                    isinstance(n, ast.Call) and _qual(n.func).split(".")[-1] == "F" for n in ast.walk(node.value)):
                self.pending.append({"kind": "db-expression", "target": _expr(attr), **_span(node),
                                     "expression": _expr(node.value), "guards": self.guards_here[:],
                                     "requiresWrite": True})
        self.generic_visit(node)

    def visit_Call(self, node):
        target = _qual(node.func)
        name = node.func.attr if isinstance(node.func, ast.Attribute) else target
        rec = _expr(node.func.value) if isinstance(node.func, ast.Attribute) else ""
        self_call = rec in {"self", "cls"}
        resolved = _target(target, self.imports)
        if rec and not target:
            resolved = ""
        if self_call and self.owner:
            resolved = self.owner + "." + name
        if name:
            evidence = {"name": name, "kind": "method" if rec else "function", **_span(node),
                        "expression": _expr(node.func), "receiver": rec,
                        "receiverType": self.owner if self_call else self.bindings.get(rec, ""),
                        "arity": len(node.args)+len(node.keywords), "selfInvocation": self_call,
                        "guards": self.guards_here[:], "when": self.when[:], "resolved": resolved}
            if name in {"select_for_update", "with_for_update"}:
                evidence["effect"] = "row-lock-query"
                evidence["requiresEvaluation"] = True
            if name == "on_commit":
                evidence["effect"] = "commit-callback"
            if name in {"delay", "apply_async"}:
                evidence["effect"] = "task-dispatch"
            self.calls.append(evidence)
        self.generic_visit(node)

    # Nested bodies are not executed merely by defining them. A lambda passed
    # to on_commit must not be counted as work in its enclosing transaction.
    def visit_FunctionDef(self, node):
        pass

    visit_AsyncFunctionDef = visit_FunctionDef
    visit_ClassDef = visit_FunctionDef
    visit_Lambda = visit_FunctionDef
    visit_GeneratorExp = visit_FunctionDef


def scan_python(text: str, path: str) -> dict:
    origin = PurePosixPath(path)
    package = origin.name == "__init__.py"
    module = ".".join(origin.parts[:-1] if package else origin.with_suffix("").parts)
    output = {"path": path, "module": module, "language": "python", "classes": [], "methods": [], "warnings": []}
    try:
        tree = ast.parse(text, filename=path)
    except (SyntaxError, ValueError, RecursionError) as exc:
        output["warnings"].append(f"Python 语法未解析，行 {getattr(exc, 'lineno', None)}")
        return output
    imports = _imports(tree, module, package)

    def declarations(items, parent="", nested=False):
        for stmt in items:
            if isinstance(stmt, ast.ClassDef):
                cl = _class(stmt, parent, imports)
                output["classes"].append(cl)
                declarations(stmt.body, cl["qualified"])
            if isinstance(stmt, (ast.AsyncFunctionDef, ast.FunctionDef)):
                owner = "" if nested else parent
                impl = _Body(stmt, owner, imports)
                qualified = ".".join(filter(None, (parent, stmt.name)))
                output["methods"].append({
                    "name": stmt.name, **_span(stmt), "qualified": qualified,
                    "owner": owner, "nested": nested,
                    "parameters": [{"name": p.arg, "type": _expr(p.annotation), "line": p.lineno}
                                   for p in impl.parameters], "bodyLine": stmt.body[0].lineno,
                    "annotations": [_decorator(d) for d in stmt.decorator_list],
                    "returnType": _expr(stmt.returns), "guards": impl.guards, "branches": impl.branches,
                    "calls": impl.calls, "expressions": impl.pending,
                })
                declarations(stmt.body, qualified + ".<locals>", True)
    declarations(tree.body)
    return output
