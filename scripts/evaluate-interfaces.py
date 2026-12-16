"""Verify pinned HTTP registrations offline through the public native analyzer."""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from hashlib import sha1, sha256
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
CASES = ROOT / "model/interface-cases.json"
REPORT = ROOT / "model/interface-benchmark.md"
CLI = ROOT / "skills/invaria-flow/scripts/analyze.py"
BEGIN, END = "<!-- interface-results -->", "<!-- /interface-results -->"


def copy_verified(case, source, target):
    """Only copy the pinned files. A checkout can contain unselected code or hooks."""
    for item in case["files"]:
        rel = Path(item["path"])
        if rel.is_absolute() or ".." in rel.parts:
            raise ValueError(f"清单中的相对路径无效 {rel}")
        path = source / rel
        if not path.is_file() or not path.resolve().is_relative_to(source.resolve()):
            raise ValueError(f"缺少本地副本或文件在副本外 {path}。请核对提交 {case['ref']}。")
        data = path.read_bytes()
        git = sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()
        if sha256(data).hexdigest() != item["sha256"] or git != item["blob"]:
            raise ValueError(f"文件字节与冻结提交不符 {path}，请核对版本和换行。")
        dest = target / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)


def analyze(case, source, work):
    output = work / "result" / case["id"]
    args = [sys.executable, "-E", "-s", "-B", "-X", "utf8", str(CLI), str(source),
            "--engine", "native", "--facts-only"]
    env = dict(os.environ, GOPROXY="off", GOSUMDB="off", GOTOOLCHAIN="local", GOWORK="off")
    for flag in ("--out", "--verify"):
        result = subprocess.run([*args, flag, str(output)], cwd=ROOT, env=env, capture_output=True,
                                text=True, encoding="utf8", timeout=240)
        if result.returncode:
            raise ValueError(f"{case['id']} {flag} 失败。{result.stderr or result.stdout}")
        if flag == "--verify" and not json.loads(result.stdout).get("verified"):
            raise ValueError("未通过重建校验 " + case["id"])
    return json.loads((output / "analysis.json").read_text("utf8"))


def location(row):
    return row.get("file"), row.get("line")


def symbol(fn):
    return fn["symbol"].replace(".<locals>.", ".")


def route_matches(expected, rows):
    paths = {expected["path"]}
    for key in ("prefix", "mount"):
        if key in expected:
            paths.add(expected[key].rstrip("/") + expected["path"])
    methods = sorted(expected["method"].split())
    return (sorted(row.get("method", "") for row in rows) == methods
            and all(row.get("path") in paths and (not row.get("prefix")
                    or row["prefix"] in (expected.get("prefix"), expected.get("mount"))) for row in rows))


def handler_matches(expected, fn):
    if location(fn) != (expected["handlerFile"], expected["definition"]):
        return False
    if expected["handler"] is None:
        return bool(fn.get("anonymous"))
    return expected["handler"] == symbol(fn)


def indirect_matches(expected, rows, fn, functions):
    """An indirectly selected Go handler requires evidence of both endpoints."""
    binding = "factory-return" if "closure" in expected else "serve-http"
    for row in rows:
        via = row.get("via", {})
        origin = functions.get(via.get("function"))
        if (row.get("binding") != binding or not origin or symbol(origin) != expected["wrapper"]
                or location(origin) != (expected["handlerFile"], expected["factoryLine"])
                or location(via) != location(origin)):
            return False
    if "closure" in expected:
        return (location(fn) == (expected["handlerFile"], expected["closure"])
                and fn.get("anonymous", False))
    return handler_matches(expected, fn)


def chain_matches(expected, diagnostics, functions):
    """A known chain is useful evidence. Its last callback is not a direct endpoint."""
    registrations = [d["registration"] for d in diagnostics if d.get("registration")]
    if len(registrations) != 1 or not route_matches(expected, registrations):
        return False
    reg = registrations[0]
    source, steps = reg.get("source", {}), reg.get("handlers", [])
    if (reg.get("binding") != "middleware-chain" or location(reg) != location(expected)
            or location(source) != (expected["handlerFile"], expected["definition"])
            or source.get("name") != expected["handler"] or len(steps) < 2):
        return False
    last = steps[-1]
    return (location(last) == (expected["handlerFile"], expected["terminal"])
            and location(functions.get(last.get("target"), {})) == location(last))


def score(case, doc):
    if doc["sources"] != {f["path"]: f["sha256"] for f in case["files"]} or doc["skipped"]:
        raise ValueError("分析范围与冻结清单不匹配 " + case["id"])
    functions = {f["id"]: f for f in doc["functions"]}
    labels = {location(r): r for r in case["routes"]}
    if len(labels) != len(case["routes"]):
        raise ValueError("预期包含重复登记位置 " + case["id"])
    excluded = {(q["file"], line) for q in case["exclusions"] for line in q["lines"]}
    declarations, primary, diagnostics = defaultdict(list), defaultdict(list), defaultdict(list)
    for fn in functions.values():
        for d in fn.get("declarations", []):
            if d["kind"] == "http":
                declarations[location(d)].append((fn["id"], d))
    for entry in doc["entries"]:
        if entry.get("primary"):
            for d in entry.get("declarations", []):
                if d["kind"] == "http":
                    primary[location(d)].append((entry["id"], d))
    for diagnostic in doc["diagnostics"]:
        diagnostics[location(diagnostic)].append(diagnostic)
    counts = Counter(files=len(case["files"]), negatives=len(excluded))
    details = []
    reported = {loc for loc, items in diagnostics.items() if any(d.get("registration") for d in items)}
    claimed = set(declarations) | set(primary) | reported
    counts["negativeHits"] = len(claimed & excluded)
    counts["unexpected"] = len(claimed - labels.keys())
    for loc, expected in labels.items():
        kind = expected["kind"]
        counts[kind] += 1
        pairs = declarations.get(loc, [])
        ids = {ident for ident, _ in pairs}
        rows = [row for _, row in pairs]
        fn = functions[next(iter(ids))] if len(ids) == 1 else None
        matched = shown = False
        if kind == "array":
            matched = not pairs and loc not in primary and chain_matches(expected, diagnostics[loc], functions)
        elif fn and route_matches(expected, rows):
            matched = (indirect_matches(expected, rows, fn, functions) if kind == "factory"
                       else handler_matches(expected, fn))
            shown = matched and sorted(primary.get(loc, []), key=lambda p: p[1]["method"]) == sorted(
                pairs, key=lambda p: p[1]["method"])
        counts[kind + "Matched"] += int(matched)
        counts[kind + "Shown"] += int(shown)
        counts[kind + "Diagnostic"] += int(bool(diagnostics[loc]))
        if loc not in claimed:
            counts["unclaimed"] += 1
        elif not matched or (loc in primary and not shown):
            counts["mismatch"] += 1
        details.append(dict(file=loc[0], line=loc[1], kind=kind, method=expected["method"], path=expected["path"],
                            matched=matched, primary=shown, diagnostic=bool(diagnostics[loc]),
                            bindings=[dict(decl, function=ident) for ident, decl in pairs],
                            registrations=[d["registration"] for d in diagnostics[loc] if d.get("registration")]))
    return dict(id=case["id"], counts=dict(counts), details=details, unexpected=sorted(claimed - labels.keys()))


def row(name, counts):
    def ratio(ok, total):
        return f"{ok}/{total}" if total else "—"

    return "| " + " | ".join([
        name, str(counts["files"]),
        ratio(counts["singleMatched"] + counts["decoratedMatched"], counts["single"] + counts["decorated"]),
        ratio(counts["singleShown"], counts["single"]),
        ratio(counts["decoratedShown"], counts["decorated"]),
        ratio(counts["arrayMatched"], counts["array"]),
        ratio(counts["factoryShown"], counts["factory"]),
        ratio(counts["negativeHits"], counts["negatives"]),
    ]) + " |"


def markdown(cases, results):
    total = sum((Counter(item["counts"]) for item in results), Counter())
    lines = [
        "| 上游版本 | 文件 | 准确登记 | 单处理器入口 | 装饰视图入口 | 数组链证据 | 工厂入口 | 非路由误报 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for case, result in zip(cases, results, strict=True):
        url = f"https://github.com/{case['repo']}/tree/{case['ref']}"
        lines.append(row(f"[{case['id']}]({url})", Counter(result["counts"])))
    lines.extend([row("合计", total), "",
        f"未给出结构化登记的有 {total['unclaimed']} 处，已给出但位置、方法或绑定不符的有 {total['mismatch']} 处。"
        f"另有 {total['unexpected']} 处清单外登记，其中非路由对照误报 {total['negativeHits']} 处。"])
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--copies", type=Path, default=ROOT / "output/holdouts")
    parser.add_argument("--repo", action="append", default=[], metavar="ID=PATH")
    parser.add_argument("--write", action="store_true", help="Update only the reviewed retest table.")
    parser.add_argument("--json", action="store_true", help="Print per-registration results.")
    args = parser.parse_args()
    original = REPORT.read_text("utf8")
    if sha256(CASES.read_bytes()).hexdigest() not in original:
        raise ValueError("标注已变更，需另行审查标注与首轮盲测记录。")
    if original.count(BEGIN) != 1 or original.count(END) != 1 or original.index(BEGIN) >= original.index(END):
        raise ValueError("报告中缺少唯一的复测表边界")
    cases = json.loads(CASES.read_text("utf8"))["repos"]
    roots = {r["id"]: args.copies / r["id"] for r in cases}
    for override in args.repo:
        ident, _, path = override.partition("=")
        if ident not in roots or not path:
            parser.error("未知样本或未指定目录 " + override)
        roots[ident] = Path(path)
    with tempfile.TemporaryDirectory(prefix="invaria-interfaces-") as tmp:
        work = Path(tmp)
        sources = work / "sources"
        for case in cases:
            copy_verified(case, roots[case["id"]], sources / case["id"])
        results = [score(c, analyze(c, sources / c["id"], work)) for c in cases]
    table = markdown(cases, results)
    print(json.dumps(results, ensure_ascii=False, indent=2) if args.json else table)
    new = original.split(BEGIN)[0] + BEGIN + "\n\n" + table + "\n\n" + END + original.split(END)[1]
    if original != new:
        if not args.write:
            raise ValueError("复测结果与报告不同。请先检查 --json，再决定是否 --write。")
        REPORT.write_bytes(new.encode("utf8"))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.TimeoutExpired) as exc:
        sys.exit(str(exc))
