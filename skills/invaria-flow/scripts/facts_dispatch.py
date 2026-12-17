"""Check direct returns from local string-keyed literal tables.

Front ends supply binding identities, source lines and a short straight-line
sequence. A name alone never establishes the producer of a dispatch key. This
module does not parse source text, evaluate target expressions or invoke methods.
"""
import ast
from dataclasses import dataclass


# A missing own property can still be provided by the built-in object prototype.
INHERITED = frozenset({
    "constructor", "toString", "toLocaleString", "valueOf", "hasOwnProperty", "isPrototypeOf",
    "propertyIsEnumerable", "__proto__", "__defineGetter__", "__defineSetter__",
    "__lookupGetter__", "__lookupSetter__",
})


@dataclass(slots=True)
class Selection:
    function: str
    call: dict
    branch: dict
    invocation: ast.Call | None = None
    awaited: bool = False


def selection(fn, site, node, steps, call):
    """Allow only a producer, table literals, explicit aliases and local writes.

    Unknown statements (including an earlier conditional, a guard returning a
    fallback, a selector reassignment or a try block) invalidate the check.
    """
    tables = {}
    for record in steps:
        if not record:
            return
        name = record.get("name")
        if name and (name == site["selector"] or name in tables):
            return
        if name and "keys" in record:
            tables[name] = dict(record, keys=list(record["keys"]))
        elif name and record.get("alias") in tables:
            table = tables[name] = tables[record["alias"]]
            table["dynamic"] = True
        elif record.get("write") in tables:
            table = tables[record["write"]]
            table["keys"].extend(record.get("patch", []))
            if isinstance(record.get("key"), str):
                table["keys"].append(record["key"])
            if record.get("dynamic", not isinstance(record.get("key"), str)):
                table["dynamic"] = True
        else:
            return
    table = site.get("inline") or tables.get(site.get("table"))
    if not table or not call or not node:
        return
    keys = list(dict.fromkeys(table["keys"]))
    branch = dict(kind="lookup", condition=site["condition"], node=node, line=site["line"],
                  tableLine=table["line"], cases=keys, default=site.get("default", False),
                  dynamic=bool(table.get("dynamic")), missing=site["missing"])
    fn["branches"].append(branch)
    if not branch["default"]:
        return Selection(fn["id"], call, branch)


def uncovered(check, values):
    if not values or any(type(value) is not str for value, _ in values):
        return []
    keys = set(check.branch["cases"])
    if check.branch["missing"] == "undefined":
        keys.update(INHERITED)
    return [(value, sites) for value, sites in values if value not in keys]


def findings(check, outcomes, confidence):
    branch, call = check.branch, check.call
    target = call["target"]
    if branch["dynamic"] or branch["missing"] == "None" or call.get("condition"):
        confidence = "candidate"
    meaning = {"undefined": "普通对象读取缺失属性通常得到 undefined",
               "KeyError": "字典下标读取缺键会引发 KeyError",
               "None": "get 未传默认值，缺键时返回 None"}[branch["missing"]]
    if branch["dynamic"]:
        meaning = "存在别名、动态键或更新，运行时可能补齐"
    for value, lines in outcomes:
        yield dict(kind="unhandled-outcome", dispatch="lookup", function=check.function, target=target,
                   line=branch["line"], node=branch["node"], callLine=call["line"],
                   tableLine=branch["tableLine"], value=value, confidence=confidence,
                   message=f'{call["name"]} 可返回 {value}。第 {branch["tableLine"]} 行的映射未显式列出该键。'
                           f'{meaning}。请核对业务约定。',
                   related=[dict(file=target.rsplit("::", 1)[0], line=n) for n in sorted(set(lines))])


def ir_findings(fn, body, functions, specialize, confidence, diagnostics):
    """Handle the shared compiler/Tree-sitter IR before temporary bindings are removed."""
    if not body or not (site := body[-1].get("_lookup")) or not site.get("selector"):
        return []
    end = body[-1]
    if end["_node"] not in fn["_reachable"]:
        return []
    steps, producers = [], []
    for item in body:
        if item is not end and item["kind"] != "step":
            return []
        linked = [c for c in item.get("calls", []) if c.get("_bind") == site["selector"]]
        if linked:
            producers.extend(linked)
        elif item is not end:
            steps.append(item.get("_table"))
    if len(producers) != 1 or not producers[0].get("target"):
        return []
    call = producers[0]
    check = selection(fn, site, end["_node"], steps, call)
    if not check:
        return []
    target = functions[call["target"]]
    if not target.get("cfg") or (target.get("async") and not call.get("awaited")):
        return []
    results = [row for row in target["returns"] if row["kind"] != "raise"]
    if not results or any(not row.get("_key", "").startswith("string:") for row in results):
        return []
    if not uncovered(check, [(r["value"], []) for r in results]):
        return []
    narrowed = specialize(target, call.get("_arguments", []), results)
    if narrowed is None:
        diagnostics.append(dict(file=fn["file"], line=call["line"],
                                message="映射键的实参路径无法静态确定，跳过缺键判定"))
        return []
    values = {}
    for row in narrowed:
        values.setdefault(row["value"], []).append(row["line"])
    return findings(check, uncovered(check, values.items()), confidence)


def string(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value.encode("utf8", "backslashreplace").decode()


def dictionary(expr):
    if not isinstance(expr, ast.Dict):
        return
    keys = [key for part in expr.keys if (key := string(part)) is not None]
    return dict(line=expr.lineno, keys=keys, dynamic=len(keys) != len(expr.keys) or
                any(not isinstance(v, ast.Constant) for v in expr.values))


def python_selection(fn, declaration, flow):
    """Retain only the actual lookup and call, not a scope or an unbounded syntax index."""
    body = declaration.body
    if not body or not isinstance(body[-1], ast.Return) or not flow.calls or flow.generator:
        return
    expr = body[-1].value
    # A missing subscript raises before "or" can run. An absent dict.get
    # result, however, is None and therefore takes the right-hand fallback.
    has_or = isinstance(expr, ast.BoolOp) and isinstance(expr.op, ast.Or)
    if has_or:
        expr = expr.values[0]
    if isinstance(expr, ast.Subscript):
        table, key, missing, fallback = expr.value, expr.slice, "KeyError", False
    elif (isinstance(expr, ast.Call) and isinstance(expr.func, ast.Attribute) and expr.func.attr == "get"
          and len(expr.args) in (1, 2) and not expr.keywords):
        table, key, missing, fallback = expr.func.value, expr.args[0], "None", has_or or len(expr.args) == 2
    else:
        return
    site = dict(table=table.id if isinstance(table, ast.Name) else None, inline=dictionary(table),
                selector=key.id if isinstance(key, ast.Name) else None, line=expr.lineno,
                condition=flow.expr(expr), missing=missing, default=fallback)
    if not site["table"] and not site["inline"]:
        return
    source = key if isinstance(key, (ast.Call, ast.Await)) else None
    steps = []
    for stmt in body[:-1]:
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant):
            continue
        if (isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call)
                and isinstance(stmt.value.func, ast.Attribute) and stmt.value.func.attr == "update"
                and isinstance(stmt.value.func.value, ast.Name)):
            args = stmt.value.args
            patch = dictionary(args[0]) if len(args) == 1 and not stmt.value.keywords else None
            steps.append(dict(write=stmt.value.func.value.id, patch=patch["keys"] if patch else [],
                              dynamic=not patch or patch["dynamic"]))
            continue
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
            lhs = stmt.targets[0]
        elif isinstance(stmt, ast.AnnAssign):
            lhs = stmt.target
        else:
            return
        rhs = stmt.value
        if isinstance(lhs, ast.Subscript) and isinstance(lhs.value, ast.Name):
            key_value = string(lhs.slice)
            steps.append(dict(write=lhs.value.id, key=key_value,
                              dynamic=key_value is None or not isinstance(rhs, ast.Constant)))
        elif not isinstance(lhs, ast.Name):
            return
        elif lhs.id == site["selector"] and source is None and isinstance(rhs, (ast.Call, ast.Await)):
            source = rhs
        elif isinstance(rhs, ast.Dict):
            steps.append(dict(name=lhs.id, **dictionary(rhs)))
        elif isinstance(rhs, ast.Name):
            steps.append(dict(name=lhs.id, alias=rhs.id))
        else:
            return
    awaited = isinstance(source, ast.Await)
    invocation = source.value if awaited else source
    cell = next((k for k, n in flow.syntax.items() if n is body[-1]), None)
    check = selection(fn, site, cell, steps, flow.calls.get(invocation))
    if check:
        check.invocation, check.awaited = invocation, awaited
        if any(isinstance(n, ast.Name) and n.id == site["table"] for n in ast.walk(invocation)):
            check.branch["dynamic"] = True
        return check


def python_findings(selections, contracts, diagnostics):
    from facts_python_outcomes import UNKNOWN, specialize

    for check in selections:
        call = check.call
        provider = contracts.get(call.get("target"))
        if not provider or isinstance(provider.declaration, ast.AsyncFunctionDef) != check.awaited:
            continue
        values = [(v.encode("utf8", "backslashreplace").decode() if isinstance(v, str) else v, sites)
                  for v, sites in provider.values if sites[0][1] == "return"]
        missing = uncovered(check, values)
        if not missing:
            continue
        narrowed = specialize(provider, check, missing)
        if narrowed is UNKNOWN:
            diagnostics.append(dict(file=check.function.rsplit("::", 1)[0], line=call["line"],
                                    message="映射键的实参路径无法静态确定，跳过缺键判定"))
            continue
        confidence = "proven" if provider.proven and call["resolution"] != "self" else "candidate"
        yield from findings(check, [(v, [n for n, _ in sites]) for v, sites in narrowed], confidence)
