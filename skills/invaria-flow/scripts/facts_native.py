"""Shared projection of a statement IR built by TypeScript, go/ast or Tree-sitter.

The parsers own name resolution, literal types and lexical bindings. A statement
can link a dispatch to a specific call via an opaque binding id. Never join two
symbols by spelling or infer an omitted result just because an if has no else.
"""
import json
import os
from decimal import Decimal, InvalidOperation
from pathlib import Path
import shutil
import subprocess
import tempfile

from facts_dispatch import ir_findings


def executable(variable, fallback):
    program = os.getenv(variable, fallback)
    path = shutil.which(program)
    if not path or not Path(path).is_absolute():
        raise RuntimeError(f"未找到 {fallback}，请用 {variable} 指定已安装工具的绝对路径")
    return str(Path(path).resolve())


def parse(command, root, paths, env=None):
    """Give a trusted helper only the requested sources, never a project cwd."""
    root = Path(root).resolve()
    sources, invalid = {}, []
    for name in sorted(set(paths)):
        path = root / name
        if Path(name).is_absolute() or not path.is_relative_to(root) or path.resolve() != path or not path.is_file():
            raise ValueError(f"路径不在快照内或包含链接: {name}")
        try:
            sources[name] = path.read_text(encoding="utf-8-sig")
        except UnicodeDecodeError:
            invalid.append(dict(file=name, line=1, message="源码不是有效 UTF-8，已跳过"))
    environment = {k: os.environ[k] for k in (
        "HOME", "USERPROFILE", "PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR",
        "LOCALAPPDATA", "APPDATA", "XDG_CACHE_HOME",
    ) if k in os.environ}
    environment.update(env or {})
    with tempfile.TemporaryDirectory(prefix="invaria-parse-") as work:
        try:
            process = subprocess.run(command, cwd=work, env=environment, timeout=180,
                                     input=json.dumps(sources, ensure_ascii=False),
                                     capture_output=True, encoding="utf-8")
        except (OSError, subprocess.TimeoutExpired) as error:
            raise RuntimeError(f"静态解析器启动失败或超时: {error}") from error
    if process.returncode:
        raise RuntimeError(f"静态解析器退出 {process.returncode}: {process.stderr.strip()[:700]}")
    try:
        result = json.loads(process.stdout)
        result["diagnostics"].extend(invalid)
        return result
    except json.JSONDecodeError as error:
        raise RuntimeError("静态解析器没有返回有效 JSON，请核对工具版本") from error


def guard(*parts):
    terms = [part for part in parts if part]
    result = " && ".join(f"({term})" for term in terms) if len(terms) > 1 else "".join(terms)
    # Long guard ladders must not cause quadratic output. The complete sequence
    # is retained in the CFG. Keep the nearest condition in the short caption.
    return result if len(result) <= 1600 else "…" + result[-1599:]


def guarded(item, condition):
    combined = guard(condition, item.get("condition"))
    if combined:
        item["condition"] = combined
    return item


def alternative(left, right):
    result = f"({left}) || ({right})"
    return result if len(result) <= 1600 else "…" + result[-1599:]


def arm_condition(arm, condition):
    if arm.get("default"):
        return "default"
    op = arm.get("operator", "==")
    return " || ".join(f"{condition} {op} {label}" if condition else label for label in arm["labels"])


def outcome_eligible(fn):
    """A graph for displaying possible control flow need not establish an outcome domain."""
    cfg = fn.get("cfg")
    return bool(cfg and not cfg.get("visualOnly"))


def trace(fn, body, incoming=""):
    """Collect path evidence. A terminating arm constrains the following block."""
    state = incoming
    for item in body:
        if "cfg" in fn and item["_node"] not in fn["_reachable"]:
            if item.get("doWhile"):
                trace(fn, item["yes"], state)
            continue
        kind, line = item["kind"], item["line"]
        cond = item.get("condition", "")
        for call in item.get("calls", []):
            fn["calls"].append(guarded(call, state))
            if response := call.pop("_response", None):
                # An HTTP action belongs to its own call site. A response can
                # be followed by more statements, or by an implicit return.
                response["file"] = fn["file"]
                if "cfg" in fn:
                    response["node"] = item["_node"]
                    if call.get("condition"):
                        response["condition"] = call["condition"]
                fn.setdefault("responses", []).append(response)
        fn["branches"].extend(item.get("extraBranches", []))
        if kind in {"if", "loop", "switch", "catch"}:
            branch = {"kind": item.get("branch", kind), "line": line, "condition": cond}
            if state:
                branch["guard"] = state
            fn["branches"].append(branch)
        if kind in {"return", "raise"}:
            result = {"kind": kind, "line": line, "value": item["value"]}
            if "cfg" in fn:
                result["node"] = item["_node"]
            if item.get("key") and outcome_eligible(fn):
                result["_key"] = item["key"]
            fn["returns"].append(guarded(result, state))
            return None
        if kind in {"break", "continue"}:
            return None
        if kind == "if":
            positive, negative = guard(state, cond), guard(state, f"!({cond})")
            yes = None if item.get("constant") is False else trace(fn, item["yes"], positive)
            no = None if item.get("constant") is True else trace(fn, item.get("no", []), negative)
            if yes is None and no is None:
                return None
            if yes is None:
                state = no
            elif no is None:
                state = yes
            elif yes != positive or no != negative:
                state = alternative(yes, no)
        elif kind == "switch":
            arms = item["arms"]
            branch["cases"] = [label for arm in arms for label in arm["values"]]
            branch["default"] = any(arm.get("default") for arm in arms)
            previous, terminal = "", []
            for arm in arms:
                case = arm_condition(arm, cond)
                path = guard(state, case)
                if previous:
                    path = alternative(previous, path)
                after = trace(fn, arm["body"], path)
                if (arm["body"] and arm["body"][-1]["kind"] in {"return", "raise"}
                        and all(part["kind"] == "step" for part in arm["body"][:-1])):
                    terminal.append(path if previous else case)
                previous = after if arm.get("fallthrough") and after is not None else ""
            if terminal and not branch["default"]:
                state = guard(state, "!(" + " || ".join(terminal) + ")")
        elif kind == "try" and fn.get("language") == "java":
            # The only supported handler always exits. Source positions live
            # on the nodes, never inside conditions compared across revisions.
            trace(fn, item["yes"], state)
            trace(fn, item["no"], state)
            state = guard(state, "try 正常完成")
        elif "yes" in item:
            context = state if item.get("doWhile") else guard(state, cond)
            trace(fn, item["yes"], context)
            trace(fn, item.get("post", []), guard(state, cond))
    return state


def control_flow(fn, body):
    """Build the normal-flow graph backwards, then keep only reachable nodes."""
    nodes, edges, statements = {}, [], {}

    def node(item):
        key = "n" + str(len(nodes) + 1)
        nodes[key] = dict(id=key, **{k: item[k] for k in ("kind", "line", "end", "text")})
        item["_node"] = key
        statements[key] = item
        return key

    def reserve(block):
        for item in block:
            node(item)
            reserve(item.get("yes", []))
            reserve(item.get("no", []))
            reserve(item.get("post", []))
            for arm in item.get("arms", []):
                reserve(arm["body"])

    def connect(source, target, kind, condition=None, *, candidate=False):
        edge = {"from": source, "to": target, "kind": kind}
        if condition:
            edge["condition"] = condition
        if candidate:
            edge["confidence"] = "candidate"
        edges.append(edge)

    def wire(block, following, stop=None, repeat=None):
        for item in reversed(block):
            key, kind, cond = item["_node"], item["kind"], item.get("condition", "")
            if kind == "if":
                if item.get("constant") is not False:
                    connect(key, wire(item["yes"], following, stop, repeat), "true", cond)
                if item.get("constant") is not True:
                    connect(key, wire(item.get("no", []), following, stop, repeat), "false", f"!({cond})")
            elif kind == "try" and fn.get("language") == "java":
                connect(key, wire(item["yes"], following, stop, repeat), "body")
                handler = wire(item["no"], following, stop, repeat)
                connect(key, handler, "catch", item["no"][0]["condition"], candidate=True)
            elif kind == "catch" and fn.get("language") == "java":
                connect(key, wire(item["yes"], following, stop, repeat), "next")
            elif kind == "loop":
                update = wire(item.get("post", []), key, following, key)
                first = wire(item["yes"], update, following, update)
                if item.get("constant") is not False:
                    connect(key, first, "true", cond)
                if not item.get("infinite") and item.get("constant") is not True:
                    connect(key, following, "false", f"!({cond})")
                if item.get("doWhile"):
                    following = first
                    continue
            elif kind == "switch":
                next_case = following
                item["_after"] = following
                for arm in reversed(item["arms"]):
                    after = next_case if arm.get("fallthrough") else following
                    next_case = wire(arm["body"], after, following, repeat)
                    arm["_entry"] = next_case
                for arm in item["arms"]:
                    connect(key, arm["_entry"], "default" if arm.get("default") else "case",
                            arm_condition(arm, cond))
                if not any(arm.get("default") for arm in item["arms"]):
                    connect(key, following, "unmatched", "default")
            elif kind == "break":
                connect(key, stop, "break")
            elif kind == "continue":
                connect(key, repeat, "continue")
            elif kind not in {"return", "raise"}:
                connect(key, following, "next")
            following = key
        return following

    reserve(body)
    exit_id = node(dict(kind="implicit", line=fn["end"], end=fn["end"], text="implicit return"))
    start = wire(body, exit_id)
    targets = {}
    for edge in edges:
        targets.setdefault(edge["from"], []).append(edge["to"])
    reachable, stack = set(), [start]
    while stack:
        key = stack.pop()
        if key not in reachable:
            if key not in nodes:  # Invalid break/continue, e.g. during an edit.
                return
            reachable.add(key)
            stack.extend(targets.get(key, []))
    fn["_reachable"] = reachable
    fn["_statements"] = statements
    fn["cfg"] = dict(entry=start, nodes=[n for k, n in nodes.items() if k in reachable],
                     edges=[e for e in edges if e["from"] in reachable])
    if exit_id in reachable:
        default = {"javascript": "undefined", "typescript": "undefined", "python": "None"}
        value = fn.get("_implicit", default.get(fn.get("language"), "void"))
        return dict(kind="implicit", line=fn["end"], value=value, node=exit_id)


def terminal_dispatch(body):
    """Only an adjacent, unchanged value and a terminal literal dispatch qualify."""
    for index, stmt in enumerate(body):
        binding = stmt.get("selector")
        if not binding:
            continue
        calls = [*stmt.get("calls", []), *(body[index-1].get("calls", []) if index else [])]
        source = next((c for c in calls if c.get("_bind") == binding and c.get("target")), None)
        if not source:
            continue
        coercive = False
        if stmt["kind"] == "switch" and index == len(body)-1:
            if any(arm.get("default") for arm in stmt["arms"]):
                return
            keys = [key for arm in stmt["arms"] for key in arm["keys"]]
        elif stmt["kind"] == "if":
            keys, suffix = [], list(body[index:])
            while suffix:
                arm = suffix.pop(0)
                if arm["kind"] != "if" or arm.get("selector") != binding or arm.get("fallback"):
                    return
                coercive |= bool(arm.get("coercive"))
                keys.extend(arm["keys"])
                if arm.get("no"):
                    if suffix:
                        return
                    suffix = arm["no"][:]
                elif suffix and (not arm["yes"] or arm["yes"][-1]["kind"] not in {"return", "raise"}):
                    return
        else:
            continue
        if keys and all(keys):
            return source, stmt, set(keys), coercive


def compare_literal(left, right, op):
    """A small, side-effect-free subset. Unknown or coercive comparisons abstain."""
    kind, sep, a = left.partition(":")
    other, _, b = right.partition(":")
    if not sep or not other:
        return None
    if kind != other:
        if op in {"===", "!=="}:
            return op == "!=="
        return None
    if op in {"==", "==="}:
        return a == b
    if op in {"!=", "!=="}:
        return a != b
    if kind.lower() in {"number", "int"}:
        try:
            x, y = Decimal(a), Decimal(b)
            return {"<": x < y, "<=": x <= y, ">": x > y, ">=": x >= y}.get(op)
        except InvalidOperation:
            return None


def specialized_returns(fn, arguments, results):
    """Restrict the callee graph to constant arguments, without running code.

    Only literal tests of parameters with no intervening effects are supported.
    The ordinary graph remains available for other call sites. An unsupported
    test or mutation produces a diagnostic instead of an unqualified gap.
    """
    if "_defaults" in fn and len(arguments) < len(fn["params"]):
        arguments = [*arguments, *fn["_defaults"][len(arguments):]]
    if not any(arguments):
        return results
    bound = {p: value for p, value in zip(fn["params"], arguments) if value}
    if not bound or "?" in bound.values():
        return None
    cfg = fn["cfg"]
    outgoing = {}
    for edge in cfg["edges"]:
        outgoing.setdefault(edge["from"], []).append(edge)
    stack, seen = [cfg["entry"]], set()
    while stack:
        key = stack.pop()
        if key in seen:
            continue
        seen.add(key)
        item = fn["_statements"][key]
        if item["kind"] in {"return", "raise", "implicit"}:
            continue
        edges = outgoing.get(key, [])
        if item["kind"] == "if":
            predicate = item.get("_predicate")
            if predicate and predicate["param"] in bound:
                decision = compare_literal(bound[predicate["param"]], predicate["key"], predicate["op"])
                if decision is None:
                    return None
                edges = [e for e in edges if e["kind"] == ("true" if decision else "false")]
            elif not predicate and item.get("constant") is None:
                return None
        elif item["kind"] == "switch" and item.get("_parameter") in bound:
            value = bound[item["_parameter"]]
            dest = alternate = None
            for arm in item["arms"]:
                if arm.get("default"):
                    alternate = arm["_entry"]
                elif not arm["keys"] or not all(arm["keys"]):
                    return None
                elif value in arm["keys"] and dest is None:
                    dest = arm["_entry"]
            stack.append(dest or alternate or item["_after"])
            continue
        elif item["kind"] != "break":
            return None
        stack.extend(e["to"] for e in edges)
    return [r for r in results if r.get("node") in seen]


def project(doc):
    confidence = doc.pop("_confidence", "proven")
    functions = {fn["id"]: fn for fn in doc["functions"]}
    findings, diagnostics = doc["findings"], doc["diagnostics"]
    for fn in functions.values():
        fn.update(calls=[], branches=[], returns=[])
        implicit = None
        fn["_reachable"] = set()
        if reason := fn.pop("unsupported", ""):
            diagnostics.append(dict(file=fn["file"], line=fn["line"], message=f"{reason}，仅列静态事实"))
        else:
            implicit = control_flow(fn, fn["body"])
        if (at := fn.pop("_candidateCatch", None)) and "cfg" in fn:
            note = ("候选异常边来自 Java 源码中的 try 和 catch 声明，汇总在 try 入口。"
                    "未核实抛出位置、异常类型匹配或传播。此图不参与返回值遗漏判定。")
            fn["cfg"].update(visualOnly=True, limitations=[note])
            diagnostics.append(dict(file=fn["file"], line=at, message=note))
        remaining = trace(fn, fn["body"])
        if implicit:
            fn["returns"].append(guarded(implicit, remaining))
        for call in fn["calls"]:
            if len(call["candidates"]) > 1 and not call.get("target"):
                diagnostics.append(dict(file=fn["file"], line=call["line"],
                                        message=f"{call['name']} 有多个候选实现，未绑定目标"))
            if call.get("discardedError") and call.get("target"):
                target = functions[call["target"]]
                findings.append(dict(kind="unhandled-outcome", function=fn["id"], line=call["line"],
                                     value="error", confidence="candidate",
                                     message=f"{call['name']} 的 error 返回值被丢弃，请核对失败路径",
                                     related=[dict(file=target["file"], line=target["line"])]))
    for fn in functions.values():
        body = fn.pop("body")
        if not outcome_eligible(fn):
            continue
        findings.extend(ir_findings(fn, body, functions, specialized_returns, confidence, diagnostics))
        dispatch = terminal_dispatch(body)
        if not dispatch:
            continue
        call, stmt, handled, coercive = dispatch
        if stmt["_node"] not in fn["_reachable"]:
            continue
        target = functions[call["target"]]
        if not outcome_eligible(target) or (target.get("async") and not call.get("awaited")):
            continue
        returns = [r for r in target["returns"] if r["kind"] != "raise"]
        if not returns or any(not r.get("_key") for r in returns):
            continue
        domain = {r["_key"] for r in returns}
        if coercive and len({key.partition(":")[0] for key in handled | domain}) > 1:
            continue
        if not domain.intersection(handled) or not domain - handled:
            continue
        returns = specialized_returns(target, call.get("_arguments", []), returns)
        if returns is None:
            diagnostics.append(dict(file=fn["file"], line=call["line"],
                                    message=f"{call['name']} 的实参可能限制返回值，无法静态收窄，需复核"))
            continue
        produced = {r["_key"] for r in returns}
        for key in sorted(produced - handled):
            missing = [r for r in returns if r["_key"] == key]
            value = missing[0]["value"]
            findings.append(dict(
                kind="unhandled-outcome", function=fn["id"], line=stmt["line"],
                callLine=call["line"], node=stmt["_node"], value=value,
                confidence="candidate" if call.get("condition") else confidence,
                message=f"{call['name']} 有返回值 {value}，末尾分流未列出该值，也没有兜底分支",
                related=[dict(file=target["file"], line=r["line"]) for r in missing],
            ))
    for fn in functions.values():
        fn.pop("_implicit", None)
        fn.pop("_reachable")
        fn.pop("_statements", None)
        fn.pop("_defaults", None)
        for item in fn["calls"]:
            item.pop("_bind", None)
            item.pop("_arguments", None)
        for item in fn["returns"]:
            item.pop("_key", None)
    diagnostics.sort(key=lambda d: (d["file"], d["line"], d["message"]))
    return doc
