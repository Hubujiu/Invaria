"""Check a finite, source-bound safety model and export its TLA+ specification.

The JSON is data. Never import the target, accept raw TLA+ expressions or invoke
a checker from the target. An explicit --everystate opts into a pinned binary.
"""
import argparse
from collections import deque
from dataclasses import dataclass
import json
import operator
from pathlib import Path
import re
import sys
from typing import Callable

from formal_everystate import attach_check, cross_check
from source_snapshot import MAX_FILE, canonical, digest, safe_name


def require(condition, message):
    if not condition:
        raise ValueError(message)


def _unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "模型 JSON 含重名字段")
    return result


def load_model(path):
    path = Path(path)
    require(path.is_file() and path.stat().st_size <= 512 * 1024, "模型文件缺失或超过 512 KiB")
    return json.loads(path.read_text("utf-8-sig"), object_pairs_hook=_unique)


def _fields(row, fields):
    require(isinstance(row, dict) and set(row) == set(fields.split()), "需要且仅允许字段 " + fields)


def _text(value):
    return isinstance(value, str) and 0 < len(value) <= 500 and value.strip() and "\0" not in value


def _named(row):
    require(isinstance(row["id"], str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,47}", row["id"])
            and _text(row["title"]), "模型、动作和不变量均需合法标识与非空标题")


def _sources(root, expected, actions, allowed_paths):
    root = Path(root).resolve(strict=True)
    require(isinstance(expected, dict) and set(expected) == {a["file"] for a in actions},
            "sources 需逐一绑定所有动作文件")
    for name, fingerprint in expected.items():
        require(safe_name(name) and len(name) <= 500
                and (allowed_paths is None or name in allowed_paths), "非法或不在分析范围内的源文件 " + name)
        path = root / name
        require(path.resolve() == path and path.is_file() and path.stat().st_size <= MAX_FILE,
                "源文件缺失、含链接或超过 8 MiB " + name)
        raw = path.read_bytes()
        require(digest(raw) == fingerprint, "源文件 SHA256 已变化，请重新核对模型 " + name)
        lines = raw.decode("utf-8-sig").split("\n")
        for action in actions:
            if action["file"] == name:
                n = action["line"]
                require(type(n) is int and 0 < n <= len(lines) and _text(action["match"])
                        and lines[n - 1].strip() == action["match"], f"动作行与源码不符 {name}:{n}")


def _literal(value):
    if type(value) is bool:
        return "TRUE" if value else "FALSE"
    if type(value) is int and abs(value) <= 10000:
        return str(value)
    if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", value):
        return json.dumps(value)
    raise ValueError("值必须是布尔量、绝对值不超过 10000 的整数或 ASCII 枚举")


# The interpreter and TLA+ emitter share the same typed expression tree.
_OPS = {
    "=": ("=", operator.eq, None, bool), "!=": ("/=", operator.ne, None, bool),
    "<": ("<", operator.lt, int, bool), "<=": ("<=", operator.le, int, bool),
    ">": (">", operator.gt, int, bool), ">=": (">=", operator.ge, int, bool),
    "+": ("+", operator.add, int, int), "-": ("-", operator.sub, int, int),
    "and": ("/\\", operator.and_, bool, bool), "or": ("\\/", operator.or_, bool, bool),
}


@dataclass(frozen=True)
class Expression:
    kind: type
    evaluate: Callable
    tla: str
    uses_state: bool = False
    cost: int = 1


def _compile(expr, types, depth=0):
    require(depth <= 16, "模型表达式嵌套超过 16 层")
    if isinstance(expr, str) and expr.startswith("$"):
        name = expr[1:]
        require(name in types, "未声明的状态变量 " + name)
        return Expression(types[name], operator.itemgetter(name), "v_" + name, True)
    if not isinstance(expr, list):
        return Expression(type(expr), lambda state: expr, _literal(expr))
    require(len(expr) in (2, 3) and isinstance(expr[0], str), "表达式需要运算符和操作数")
    left = _compile(expr[1], types, depth + 1)
    if expr[0] == "not":
        require(len(expr) == 2 and left.kind is bool, "not 需要一个布尔表达式")
        return Expression(bool, lambda s: not left.evaluate(s), f"(~{left.tla})", left.uses_state, left.cost + 1)
    require(len(expr) == 3 and expr[0] in _OPS, "未知运算符或参数数量有误 " + expr[0])
    op, apply, kind, result = _OPS[expr[0]]
    right = _compile(expr[2], types, depth + 1)
    require(left.kind is right.kind and kind in (left.kind, None), "表达式类型不匹配 " + expr[0])
    return Expression(result, lambda s: apply(left.evaluate(s), right.evaluate(s)),
                      f"({left.tla} {op} {right.tla})", left.uses_state or right.uses_state,
                      left.cost + right.cost + 1)


def _prepare(root, model, allowed_paths):
    _fields(model, "schema id title sources assumptions bounds initial invariant actions")
    _named(model)
    require(model["schema"] == "invaria-model/1", "需要 invaria-model/1")
    assumptions, bounds, initial = model["assumptions"], model["bounds"], model["initial"]
    require(isinstance(assumptions, list) and 1 <= len(assumptions) <= 32 and all(map(_text, assumptions)),
            "请声明模型假设及未建模情形")
    require(isinstance(bounds, dict) and 1 <= len(bounds) <= 24 and isinstance(initial, dict)
            and set(initial) == set(bounds), "每个状态变量都需要边界和初值")
    types = {}
    for key, domain in sorted(bounds.items()):
        require(re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,47}", key) and isinstance(domain, list)
                and 1 <= len(domain) <= 128, "非法变量名或取值范围 " + key)
        types[key] = type(initial[key])
        require(all(type(x) is types[key] and _literal(x) for x in domain)
                and len(set(domain)) == len(domain) and initial[key] in domain, "初值或取值域无效 " + key)
    inv = model["invariant"]
    _fields(inv, "id title check")
    _named(inv)
    safety = _compile(inv["check"], types)
    require(safety.kind is bool and safety.uses_state, "安全不变量须为引用状态的布尔表达式")
    actions = model["actions"]
    require(isinstance(actions, list) and 1 <= len(actions) <= 64, "模型需要 1 至 64 个原子动作")
    steps = {}
    for action in actions:
        _fields(action, "id title file line match when set")
        _named(action)
        identifier = action["id"]
        require(identifier not in steps and _text(action["file"]), "动作重名或缺少文件 " + identifier)
        guard = _compile(action["when"], types)
        updates = action["set"]
        require(guard.kind is bool and isinstance(updates, dict) and updates and updates.keys() <= types.keys(),
                "动作需要布尔条件及对已声明变量的写入 " + identifier)
        writes = {name: _compile(value, types) for name, value in sorted(updates.items())}
        require(all(expr.kind is types[name] for name, expr in writes.items()), "赋值类型错误 " + identifier)
        steps[identifier] = (action, guard, writes)
    _sources(root, model["sources"], actions, allowed_paths)
    return safety, steps


def _emit(model, safety, steps):
    variables = sorted(model["bounds"])
    lines = ["---- MODULE Rough ----", "EXTENDS Integers",
             "VARIABLES " + ", ".join("v_" + name for name in variables), "", "Init =="]
    for name in variables:
        lines.append(f"    /\\ v_{name} = {_literal(model['initial'][name])}")
    lines.extend(["", "TypeOK =="])
    for name in variables:
        values = ", ".join(map(_literal, model["bounds"][name]))
        lines.append(f"    /\\ v_{name} \\in {{{values}}}")
    for key, (source, guard, writes) in steps.items():
        lines.extend(["", f"\\* {json.dumps(source['file'])} line {source['line']}",
                      f"Act_{key} ==", "    /\\ " + guard.tla])
        for name, expr in writes.items():
            lines.append(f"    /\\ v_{name}' = {expr.tla}")
        unchanged = ["v_" + name for name in variables if name not in writes]
        if unchanged:
            lines.append("    /\\ UNCHANGED <<" + ", ".join(unchanged) + ">>")
    lines.extend(["", "Next =="])
    lines.extend("    \\/ Act_" + key for key in steps)
    prop = "Safe_" + model["invariant"]["id"]
    lines.extend(["", f"{prop} == {safety.tla}", "====", ""])
    cfg = f"INIT Init\nNEXT Next\nINVARIANT TypeOK\nINVARIANT {prop}\nCHECK_DEADLOCK FALSE\n"
    return {"tla": "\n".join(lines), "cfg": cfg}


def _trace(state, parents, names):
    trace = []
    while parents[state] is not None:
        prior, action = parents[state]
        step = {k: action[k] for k in ("title", "file", "line", "match")}
        step.update(action=action["id"], before=dict(zip(names, prior)), after=dict(zip(names, state)))
        trace.append(step)
        state = prior
    return trace[::-1]


def _explore(model, safety, steps, max_states):
    """A single predecessor per state gives a shortest action sequence even with cycles."""
    names = sorted(model["bounds"])
    initial = tuple(model["initial"][name] for name in names)
    queue = deque([initial])
    parents = {initial: None}
    generated = 1
    enabled = set()
    # Bound expression work separately from the number of unique states.
    cost = sum(guard.cost + sum(e.cost for e in updates.values()) for _, guard, updates in steps.values())
    remaining = 8_000_000 - safety.cost

    def verdict(status, reason, trace=None):
        return dict(status=status, reason=reason, trace=trace or [], distinct=len(parents),
                    generated=generated, exhaustive=status == "pass", unvisited=sorted(steps.keys() - enabled))

    if not safety.evaluate(model["initial"]):
        return verdict("inconclusive", "初态已违反不变量，无法归因于代码动作，请先检查初态。")
    while queue:
        remaining -= cost
        if remaining < 0:
            return verdict("inconclusive", "达到表达式计算上限，请缩小模型。")
        prior = queue.popleft()
        state = dict(zip(names, prior))
        for key, (action, guard, writes) in steps.items():
            if not guard.evaluate(state):
                continue
            enabled.add(key)
            generated += 1
            # Simultaneous assignments read the same old state.
            updates = {name: expr.evaluate(state) for name, expr in writes.items()}
            for name, value in updates.items():
                if value not in model["bounds"][name]:
                    return verdict("inconclusive", f"{key} 写入 {name}={value} 超出模型边界，请复核取值域。")
            after = state | updates
            node = tuple(after[name] for name in names)
            if node in parents:
                continue
            if len(parents) == max_states:
                return verdict("inconclusive", "达到状态数上限，未完成穷举。")
            remaining -= safety.cost
            if remaining < 0:
                return verdict("inconclusive", "达到表达式计算上限，请缩小模型。")
            parents[node] = (prior, action)
            if not safety.evaluate(after):
                trace = _trace(node, parents, names)
                return verdict("counterexample", "模型存在违反不变量的可达路径，需按代码复核交错条件。", trace)
            queue.append(node)
    if len(parents) == 1:
        return verdict("inconclusive", "从初态无法到达其他状态，请复核动作和条件。")
    reason = "在给定假设和有限取值域内穷举完毕，未发现违反该安全不变量的状态。"
    if len(enabled) < len(steps):
        reason += f"有 {len(steps) - len(enabled)} 个动作从未触发，请复核条件。"
    return verdict("pass", reason)


def check_model(root, model, *, allowed_paths=None, everystate=None, max_states=10000):
    """Return a JSON-serializable receipt. Invalid inputs raise ValueError or OSError."""
    require(type(max_states) is int and 1 <= max_states <= 50000, "状态数上限需为 1 至 50000")
    raw = canonical(model)
    require(len(raw) <= 512 * 1024, "模型超过 512 KiB")
    safety, steps = _prepare(root, model, allowed_paths)
    spec = _emit(model, safety, steps)
    result = {name: model[name] for name in ("id", "title", "sources", "bounds", "assumptions", "initial", "invariant")}
    result.update(schema="invaria-model-result/1", modelSha256=digest(raw),
                  spec=spec, specSha256=digest(canonical(spec)),
                  checker="invaria-bfs", checkerVersion="1", maxStates=max_states, scope="model-safety",
                  **_explore(model, safety, steps, max_states))
    if everystate is not None and result["status"] != "inconclusive":
        cross_check(result, Path(everystate))
    return result


def verify_model(root, model, report, *, allowed_paths=None):
    """Replay the bounded search and match all stored facts. This is not a signature."""
    require(isinstance(report, dict), "缺少模型检查报告")
    replay = check_model(root, model, allowed_paths=allowed_paths, max_states=report.get("maxStates"))
    if report.get("checker") == "everystate":
        external = report.get("external")
        require(isinstance(external, dict), "缺少外部复核摘要")
        attach_check(replay, report.get("checkerSha256"), external.get("error"))
    require(canonical(replay) == canonical(report), "报告与源文件、模型或重算轨迹不符")
    return True


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("model", type=Path)
    ap.add_argument("--repo", required=True, type=Path)
    ap.add_argument("--out", type=Path, help="Create a new directory containing Rough.tla, Rough.cfg and result.json")
    ap.add_argument("--everystate", type=Path, help="Native binary from npm everystate@0.4.12")
    ap.add_argument("--max-states", type=int, default=10000)
    args = ap.parse_args()
    result = check_model(args.repo, load_model(args.model), everystate=args.everystate, max_states=args.max_states)
    rendered = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    if args.out:
        args.out.mkdir(parents=True, exist_ok=False)
        for ext, text in result["spec"].items():
            (args.out / ("Rough." + ext)).write_text(text, encoding="utf-8", newline="\n")
        (args.out / "result.json").write_text(rendered, encoding="utf-8", newline="\n")
    print(rendered, end="")
    return {"pass": 0, "counterexample": 12, "inconclusive": 3}[result["status"]]


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, RecursionError, TypeError, LookupError) as exc:
        print("模型检查输入无效 " + str(exc), file=sys.stderr)
        sys.exit(2)
