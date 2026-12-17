"""Draft a reviewable first-writer safety model from a small Python async function.

The caller chooses the shared-input scenario. Only source syntax is inspected.
The model is not attached to a project or passed to any checker here.
"""
import argparse
import ast
import json
from pathlib import Path
import sys

from source_snapshot import MAX_FILE, canonical, digest, safe_name


SCENARIOS = {
    "first-append": "两次调用共享一个初始为空的内置 list。",
    "same-key": "两次调用共享一个初始为空的内置 dict，使用相同的内置 str 或 int 键。",
}


def _expect(ok, message, node=None):
    if not ok:
        line = f"第 {node.lineno} 行，" if node is not None else ""
        raise ValueError(line + message)


def _statements(body):
    first = body[0]
    if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
        return body[1:]
    return body


def _declaration(tree, symbol):
    """Do not guess the binding of a call through aliases, rebinding or wildcard imports."""
    imports, declared = {}, set()
    found = None
    for node in _statements(tree.body):
        if isinstance(node, ast.ImportFrom) and node.level == 0 and node.module == "__future__" and all(
                n.name == "annotations" and not n.asname for n in node.names):
            continue
        if isinstance(node, ast.Import) and len(node.names) == 1 and node.names[0].name == "asyncio":
            name = node.names[0].asname or "asyncio"
            imports[name] = "asyncio"
        elif (isinstance(node, ast.ImportFrom) and not node.level and node.module == "asyncio"
              and len(node.names) == 1 and node.names[0].name == "sleep"):
            name = node.names[0].asname or "sleep"
            imports[name] = "sleep"
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            name = node.name
            args = node.args
            _expect(not node.decorator_list and not args.defaults and not any(args.kw_defaults)
                    and not args.vararg and not args.kwarg and not node.type_params,
                    "不推断装饰器、默认参数或泛型的行为", node)
            for annotation in [node.returns, *(a.annotation for a in args.posonlyargs + args.args + args.kwonlyargs)]:
                if annotation is not None:
                    _expect(all(isinstance(n, (ast.Name, ast.Load, ast.Subscript, ast.Tuple, ast.Constant))
                                for n in ast.walk(annotation)), "不支持复杂注解", node)
            if name == symbol:
                found = node
        else:
            raise ValueError(f"第 {node.lineno} 行，模块包含未确认的导入、重绑定或初始化操作")
        _expect(name not in declared and name not in {"len", "list", "dict"}, "模块名称被重绑定", node)
        declared.add(name)
    _expect(isinstance(found, ast.AsyncFunctionDef), "未找到指定的顶层 async 函数")
    args = found.args.posonlyargs + found.args.args + found.args.kwonlyargs
    params = {a.arg: a.annotation for a in args}
    _expect(len(params) == len(args) and not params.keys() & (imports.keys() | {"len"}),
            "参数重名或遮蔽调用目标", found)
    return found, imports, params


def _sleep(node, imports):
    _expect(isinstance(node, ast.Expr) and isinstance(node.value, ast.Await)
            and isinstance(node.value.value, ast.Call), "需要明确的 await asyncio.sleep 暂停点", node)
    call = node.value.value
    fn = call.func
    known = (isinstance(fn, ast.Name) and imports.get(fn.id) == "sleep") or (
        isinstance(fn, ast.Attribute) and fn.attr == "sleep" and isinstance(fn.value, ast.Name)
        and imports.get(fn.value.id) == "asyncio")
    _expect(known and not call.keywords and len(call.args) == 1 and isinstance(call.args[0], ast.Constant)
            and type(call.args[0].value) in (int, float) and 0 <= call.args[0].value <= sys.float_info.max,
            "无法确认等待操作及其副作用", node)


def _literal(node):
    return isinstance(node, ast.Constant) and type(node.value) in (str, int, bool, type(None))


def _outcome(node):
    _expect(isinstance(node, ast.Return) and (node.value is None or _literal(node.value)),
            "需要明确的常量返回值", node)
    value = node.value.value if node.value is not None else None
    _expect(len(repr(value)) < 80, "返回常量过长", node)
    return value


def _write(node, scenario, params):
    if scenario == "first-append":
        _expect(isinstance(node, ast.Expr) and isinstance(node.value, ast.Call)
                and isinstance(node.value.func, ast.Attribute) and node.value.func.attr == "append"
                and len(node.value.args) == 1 and not node.value.keywords, "需要一次明确的列表追加", node)
        collection, payload, key = node.value.func.value, node.value.args[0], None
        kind = "list"
    else:
        _expect(isinstance(node, ast.Assign) and len(node.targets) == 1
                and isinstance(node.targets[0], ast.Subscript), "需要一次明确的字典单键写入", node)
        collection, payload, index = node.targets[0].value, node.value, node.targets[0].slice
        _expect(isinstance(index, ast.Name) and index.id in params, "字典键必须来自一个参数", node)
        key, kind = index.id, "dict"
        key_type = params[key]
        _expect(key_type is None or (isinstance(key_type, ast.Name) and key_type.id in {"str", "int"}),
                "键类型注解与内置 str 或 int 键的假设不符", node)
    _expect(isinstance(collection, ast.Name) and collection.id in params and collection.id != key,
            "集合必须直接来自独立的参数", node)
    annotation = params[collection.id]
    if isinstance(annotation, ast.Subscript):
        if key is not None:
            types = annotation.slice
            _expect(isinstance(types, ast.Tuple) and len(types.elts) == 2 and isinstance(types.elts[0], ast.Name)
                    and types.elts[0].id in {"str", "int"} and (not key_type or types.elts[0].id == key_type.id),
                    "字典键的类型注解不一致", node)
        annotation = annotation.value
    _expect(annotation is None or (isinstance(annotation, ast.Name) and annotation.id == kind),
            "集合类型注解与所选场景不一致", node)
    _expect(_literal(payload) or (isinstance(payload, ast.Name) and payload.id in params
                                 and payload.id != collection.id), "写入值包含额外计算或引用集合自身", node)
    return collection.id, key


def _reject(node, collection, key):
    _expect(isinstance(node, ast.If) and not node.orelse and len(node.body) == 1,
            "需要单一条件和直接返回，无法确认其他分支", node)
    test = node.test
    _expect(node.lineno == test.lineno == test.end_lineno, "条件跨行，无法精确定位", node)
    if key is not None:
        matches = (isinstance(test, ast.Compare) and len(test.ops) == 1 and isinstance(test.ops[0], ast.In)
                   and isinstance(test.left, ast.Name) and test.left.id == key
                   and isinstance(test.comparators[0], ast.Name) and test.comparators[0].id == collection)
    elif isinstance(test, ast.Compare) and len(test.ops) == 1:
        left, right = test.left, test.comparators[0]
        matches = (isinstance(left, ast.Call) and isinstance(left.func, ast.Name) and left.func.id == "len"
                   and len(left.args) == 1 and not left.keywords and isinstance(left.args[0], ast.Name)
                   and left.args[0].id == collection and isinstance(right, ast.Constant)
                   and type(right.value) is int and (type(test.ops[0]), right.value) in {
                       (ast.Gt, 0), (ast.NotEq, 0), (ast.GtE, 1)})
    else:
        matches = isinstance(test, ast.Name) and test.id == collection
    _expect(matches, "检查与写入未使用相同的集合、键或占用条件", node)
    return _outcome(node.body[0])


def extract_candidate(root, function, *, scenario, allowed_paths=None):
    """Return an editable invaria-model/1 candidate or reject an unsupported shape."""
    _expect(scenario in SCENARIOS, "请明确选择待复核的外部情景")
    name, _, symbol = function.rpartition("::")
    _expect(safe_name(name) and name.endswith(".py") and len(name) <= 240 and symbol.isidentifier()
            and len(symbol) <= 80 and (allowed_paths is None or name in allowed_paths),
            "需要分析范围内的相对文件名及顶层函数，例如 service.py::reserve")
    path = Path(root).resolve(strict=True) / name
    _expect(path.resolve() == path and path.is_file() and path.stat().st_size <= MAX_FILE,
            "待分析源文件缺失、过大或含符号链接")
    raw = path.read_bytes()
    text = raw.decode("utf-8-sig").replace("\r\n", "\n")
    _expect("\r" not in text, "无法可靠识别源码行，请使用 LF 或 CRLF")
    lines = text.split("\n")
    tree = ast.parse(text, filename=name)
    _expect(tree.body, "文件为空")
    fn, imports, params = _declaration(tree, symbol)
    body = _statements(fn.body)
    _expect(len(body) in (4, 5), "仅识别检查、暂停、可选复查、写入和返回，存在缺失或额外操作", fn)
    first, pause, *middle, write, end = body
    _sleep(pause, imports)
    collection, key = _write(write, scenario, params)
    refused, accepted = _reject(first, collection, key), _outcome(end)
    recheck = middle[0] if middle else None
    late = _reject(recheck, collection, key) if recheck else None
    _expect(accepted != refused and (not recheck or accepted != late), "拒绝与写入后的返回值无法区分", end)
    for n in [first.test, first.body[0], pause, write, end] + ([recheck.test, recheck.body[0]] if recheck else []):
        _expect(n.lineno == n.end_lineno and len(lines[n.lineno-1].strip()) <= 500,
                "需要可逐行定位的条件和语句", n)

    def action(actor, suffix, title, at, phase, condition, updates):
        ready = ["=", "$" + actor, phase]
        return dict(id=actor + suffix, title=actor + " " + title, file=name, line=at.lineno,
                    match=lines[at.lineno - 1].strip(), when=["and", ready, condition] if condition else ready,
                    set=updates)

    actions = []
    free, taken = ["=", "$writes", 0], [">", "$writes", 0]
    for actor in ("A", "B"):
        actions.append(action(actor, "Check", f"检查通过，在第 {pause.lineno} 行暂停", first, "new",
                              free, {actor: "waiting"}))
        actions.append(action(actor, "Reject", f"已占用，返回 {refused!r}", first.body[0], "new",
                              taken, {actor: "rejected"}))
        if recheck:
            actions.append(action(actor, "Recheck", f"恢复后复查，返回 {late!r}", recheck.body[0],
                                  "waiting", taken, {actor: "rejected"}))
        detail = f"第 {recheck.lineno} 行复查通过，" if recheck else "恢复后直接"
        actions.append(action(actor, "Write", f"{detail}写入，第 {end.lineno} 行返回 {accepted!r}", write,
                              "waiting", free if recheck else None, {actor: "done", "writes": ["+", "$writes", 1]}))

    target = f"{collection}[{key}]" if key else collection
    _expect(len(target) <= 120, "集合或键的标识符过长")
    counter = "writes 累计同一键的写入次数，包含覆盖。" if key else "writes 累计列表追加次数。"
    return {
        "schema": "invaria-model/1", "id": "Candidate_" + digest(canonical([scenario, function]))[:16],
        "title": f"候选模型 · {function} 对 {target} 的写入", "sources": {name: digest(raw)},
        "assumptions": [
            f"待复核的外部情景 {scenario}。{SCENARIOS[scenario]}",
            "A、B 在同一线程和事件循环中各调用一次，只有指定的 await 允许交错。",
            "假定使用原生容器和标准库实现，不存在其他写入、回调、副作用、取消或异常。",
            "至多一次成功写入是待确认的业务假设。" + counter,
        ],
        "initial": {"A": "new", "B": "new", "writes": 0},
        "bounds": {"A": ["new", "waiting", "done", "rejected"],
                   "B": ["new", "waiting", "done", "rejected"], "writes": [0, 1, 2]},
        "invariant": {"id": "AtMostOneWrite", "title": f"最多一次写入后返回 {accepted!r}",
                      "check": ["<=", "$writes", 1]},
        "actions": actions,
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("function", help="source.py::async_function")
    ap.add_argument("--repo", type=Path, required=True)
    ap.add_argument("--scenario", choices=SCENARIOS, required=True,
                    help="Assume at most one write is allowed for two calls with a shared empty list or the same dictionary key.")
    ap.add_argument("--out", type=Path, help="New candidate JSON file for review. Defaults to stdout.")
    args = ap.parse_args()
    candidate = extract_candidate(args.repo, args.function, scenario=args.scenario)
    raw = json.dumps(candidate, ensure_ascii=False, indent=2) + "\n"
    if args.out:
        with args.out.open("x", encoding="utf-8", newline="\n") as out:
            out.write(raw)
    else:
        print(raw, end="")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, SyntaxError, RecursionError) as exc:
        sys.exit("未生成候选模型。"+str(exc))
