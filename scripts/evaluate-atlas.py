"""Offline comparison of the three Invaria routes against a reviewed source inventory.

Run from the project root with the optional parsers already installed. By default
the committed results are checked without writing. --write never changes labels.
"""
import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass, replace
import json
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skills/invaria-flow/scripts"))
from collect_facts import NATIVE, collect
from source_snapshot import canonical, digest, kind, snapshot


MODEL = ROOT / "model"
LABELS = MODEL / "atlas-cases.json"
MODES = ("native", "universal", "auto")


def validate(case, src):
    reviewed = {p: info["sha256"] for p, info in case["files"].items()}
    if reviewed != src.hashes:
        changed = sorted(p for p in reviewed.keys() | src.hashes.keys() if reviewed.get(p) != src.hashes.get(p))
        raise ValueError("语料变化，请重新核对独立标注和行号 " + ", ".join(changed))
    rows = {p: (src.root / p).read_text("utf8").splitlines() for p in reviewed}
    names = {p + "::" + fn for p, entry in case["files"].items() for fn in entry["functions"]}
    controls = [fn for group in case["controls"].values() for fn in group]
    if len(set(controls)) != len(controls) or not set(controls) <= names:
        raise ValueError("重复或未知的反例函数")
    records = set()
    for gap in [*case["gaps"], *case.get("advisory", [])]:
        fn = gap["function"]
        file = fn.split("::")[0]
        key = (fn, gap["line"], gap["value"])
        if (key in records or fn not in names or fn in controls or not 1 <= gap["line"] <= len(rows[file])
                or (gap["callLine"] is not None and not 1 <= gap["callLine"] <= gap["line"])
                or not 1 <= gap["returnLine"] <= len(rows[gap["source"]])
                or gap["value"] not in rows[gap["source"]][gap["returnLine"] - 1]):
            raise ValueError("请复核缺口的标注和出处 " + fn)
        records.add(key)
    for item in case.get("dynamic", []):
        if item["function"] not in names or not set(item["candidates"]) <= names:
            raise ValueError("未声明的动态调用或候选")


@dataclass(frozen=True)
class Event:
    group: str
    name: str
    status: str
    common: bool
    held: bool


def observations(corpus, case, doc):
    """Score each finding at most once. A wrong location is both a miss and a false alert."""
    rows = []
    ids = {fn["id"]: fn["file"] + "::" + fn["symbol"] for fn in doc["functions"]}

    def add(group, name, status):
        shared = kind(name.split("::")[0]) in NATIVE
        rows.append(Event(group, corpus + "/" + name, status, shared, case.get("holdout", False)))

    locations = defaultdict(list)
    for fn in doc["functions"]:
        locations[fn["file"], fn["line"]].append(fn)
    observed = {}
    for path, file in case["files"].items():
        if not file["functions"]:  # go.mod contributes module identity, not a source declaration.
            continue
        seen = False
        for symbol, line in file["functions"].items():
            matches = [fn for fn in locations[path, line] if symbol == "<callback>" or symbol == fn["symbol"]]
            name = path + "::" + symbol
            if len(matches) != 1:
                add("function", name, "missing")
                continue
            seen = True
            observed[name] = matches[0]
            add("function", name, "cfg" if matches[0].get("cfg", {}).get("nodes") else "declaration")
        add("file", path, "seen" if seen else "missing")

    alerts = defaultdict(list)
    for row in doc["findings"]:
        if row["kind"] != "unhandled-outcome":
            continue
        origin = tuple(sorted((r["file"], r["line"]) for r in row["related"]))
        key = (ids[row["function"]], row.get("callLine"), row["line"], row["value"], origin)
        alerts[key].append(row["confidence"])
    reported = {key[0] for key in alerts}
    for group in ("gaps", "advisory"):
        for item in case.get(group, []):
            name, value = item["function"], item["value"]
            key = (name, item["callLine"], item["line"], value, ((item["source"], item["returnLine"]),))
            status = alerts[key].pop(0) if alerts[key] else "missing"
            add(group, name + "@" + str(item["line"]) + " " + value, status)
    for (name, call, line, value, origin), statuses in alerts.items():
        for status in statuses:
            add("extra", f"{name}@{line} {value} ({call}, {origin})", status)

    for category, names in case["controls"].items():
        for name in names:
            state = "checked" if observed.get(name, {}).get("cfg") else "uncovered"
            add("control/" + category, name, "falseAlert" if name in reported else state)
    for sample in case.get("dynamic", []):
        name = sample["function"]
        calls = [c for c in observed.get(name, {}).get("calls", [])
                 if c["line"] == sample["line"] and c["name"] == sample["name"]]
        ok = (len(calls) == 1 and not calls[0].get("target") and
              sorted(ids[key] for key in calls[0]["candidates"]) == sorted(sample["candidates"]))
        add("dynamic", name, "correct" if ok else "wrong")
    return rows


def metric(tp, fp, expected):
    def ratio(a, b):
        return round(a / b, 6) if b else None
    return dict(tp=tp, fp=fp, fn=expected-tp, precision=ratio(tp, tp+fp),
                recall=ratio(tp, expected), f1=ratio(2*tp, tp+fp+expected))


def summarize(events):
    buckets = defaultdict(Counter)
    for event in events:
        buckets[event.group][event.status] += 1
    gaps, extra = buckets["gaps"], buckets["extra"]
    proven, candidate = gaps["proven"], gaps["candidate"]
    files, declarations = buckets["file"], buckets["function"]
    controls = {group.split("/")[1]: dict(total=count.total(), falseAlerts=count["falseAlert"],
                uncovered=count["uncovered"]) for group, count in sorted(buckets.items()) if group.startswith("control/")}
    return dict(files=files.total(), indexed=files["seen"], functions=declarations.total(),
                found=declarations.total()-declarations["missing"], cfg=declarations["cfg"],
                positive=gaps.total(), proven=proven, candidates=candidate,
                leads=metric(proven+candidate, extra.total(), gaps.total()),
                proof=metric(proven, extra["proven"], gaps.total()), controls=controls,
                dynamic=dict(correct=buckets["dynamic"]["correct"], total=buckets["dynamic"].total()),
                advisory=dict(candidate=buckets["advisory"]["candidate"], total=buckets["advisory"].total()))


def score(cases, mode):
    events, engines = [], {}
    for corpus, case, src in cases:
        selected = src
        if mode == "native":
            # Unavailable grammars still count in the denominators and missed-case list.
            selected = replace(src, hashes={p: h for p, h in src.hashes.items() if kind(p) in NATIVE})
        doc = collect(selected, mode)
        if doc["skipped"] or any(e["fallback"] for e in doc["engines"]):
            raise RuntimeError("基准需要完整的本地依赖，不能静默降级")
        for e in doc["engines"]:
            engine = engines.setdefault(e["family"], dict(name=e["name"], versions={}))
            if e["name"] != engine["name"]:
                raise RuntimeError("同一路线中的引擎发生变化")
            engine["versions"].update(e.get("versions", {}))
        events.extend(observations(corpus, case, doc))

    return dict(engines=engines, full=summarize(events),
                shared=summarize(e for e in events if e.common),
                holdout=summarize(e for e in events if e.held),
                gaps={e.name: e.status for e in events if e.group == "gaps"},
                extra=[dict(name=e.name, confidence=e.status) for e in events if e.group == "extra"],
                uncoveredFiles=[e.name for e in events if e.group == "file" and e.status == "missing"],
                noCFG=[e.name for e in events if e.group == "function" and e.status != "cfg"],
                failedDynamic=[e.name for e in events if e.group == "dynamic" and e.status != "correct"],
                failedControls=[e.name for e in events if e.group.startswith("control/") and e.status == "falseAlert"])


def evaluate():
    labels = json.loads(LABELS.read_text("utf8"))
    if labels["schema"] != "invaria-atlas-cases/1":
        raise ValueError("未知标注版本")
    with tempfile.TemporaryDirectory(prefix="invaria-benchmark-") as tmp:
        cases = []
        for i, (name, case) in enumerate(labels["corpora"].items()):
            if not name.startswith("rough-") or not name.replace("-", "").isalnum():
                raise ValueError("无效样本目录")
            src = snapshot(ROOT / "examples" / name, Path(tmp) / str(i))
            validate(case, src)
            cases.append((name, case, src))
        results = {mode: score(cases, mode) for mode in MODES}
    return dict(schema="invaria-atlas-benchmark/1", labels=LABELS.name,
                labelsHash=digest(canonical(labels)), routes=results)


def markdown(data):
    routes = data["routes"]
    go_version = routes["native"]["engines"]["go"]["versions"]["go"]
    lines = [
        "# 分支分析对照",
        "",
        "同一组静态样本分别用 `native`、`universal` 和 `auto` 模式读取。"
        "三组使用同一份已校验的源码快照。"
        "Java 的声明索引和通用模式都使用 Tree-sitter。Web 和 Go 的原生与通用模式共用控制流和缺口判定逻辑。"
        "三组结果有关联。[语法迁移复测](atlas-tree-sitter.md) 另列与独立解析器的对照。",
        "",
        "| 范围 | 路线 | 证明 + 候选 | 误报 | 漏报 | 定位 F1 | 证明 F1 |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    ]
    for scope, label in (("full", "七语言"), ("shared", "共同五语言"), ("holdout", "留出路由")):
        for mode, result in routes.items():
            row = result[scope]
            leads = row["leads"]
            lines.append(f'| {label} | {mode} | {row["proven"]} + {row["candidates"]} / {row["positive"]} '
                         f'| {leads["fp"]} | {leads["fn"]} | {leads["f1"]:.3f} | {row["proof"]["f1"]:.3f} |')
    lines.extend([
        "",
        "共同范围含 Python、JavaScript、TypeScript、Go、Java。七语言另含 Rust 和 C#。"
        "缺少解析器的语言在全量中计漏报。留出的 `rough-router` 属于全量样本，"
        "曾用于修正固定实参误报，当前是回归对照。",
        "",
        "| 路线 | 源文件 | 函数 | 可画 CFG | 完整处理误报 | 兜底误报 | 固定实参误报 | 遮蔽误报 | 未覆盖反例 | 动态绑定正确 | 丢弃错误候选 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ])
    for mode, result in routes.items():
        row = result["full"]
        controls = row["controls"]
        cells = []
        for group in ("fixed", "fallback", "constrained", "shadow"):
            c = controls[group]
            cells.append(f'{c["falseAlerts"]}/{c["total"] - c["uncovered"]}')
        uncovered = sum(c["uncovered"] for c in controls.values())
        dynamic, advisory = row["dynamic"], row["advisory"]
        lines.append(f'| {mode} | {row["indexed"]}/{row["files"]} | {row["found"]}/{row["functions"]} '
                     f'| {row["cfg"]}/{row["functions"]} | ' + " | ".join(cells) +
                     f' | {uncovered} | {dynamic["correct"]}/{dynamic["total"]} '
                     f'| {advisory["candidate"]}/{advisory["total"]} |')
    lines.extend([
        "",
        "## 计分与局限",
        "",
        "- [人工标注](atlas-cases.json)固定样本哈希、声明行和预期结果。"
        "命中需同时对上文件、函数、调用行、分流行、返回值及其来源文件和行。错位同时记一次误报和一次漏报。",
        "- 定位接受证明或候选，证明只接受 `proven`。两者都以同一组真实缺口为分母。"
        "F1 为两倍命中数除以报告数与已知缺口数之和。条件性证明只说明取得该值后会落空，实际可达性和业务责任需另查。",
        "- 文件至少命中一个已标注声明。具名函数核对声明行和符号，两处回调按文件及声明行核对。"
        "CFG 列统计能生成并通过控制流图结构校验的函数。反例没有 CFG 时单列未覆盖，反例误报率只对覆盖项计算。",
        "- 动态调用要求不绑定唯一目标并保留正确候选集合。Go 的 `Log` 丢弃 `error` 单列候选，不计入分支 F1。"
        "[逐项结果](atlas-benchmark.json)含缺口名单和没有控制流图的函数。",
        "- 五组样本均为合成代码，覆盖有限字面量、跨文件别名、反例和少量动态调用。"
        "样本上的 F1 不能外推到框架代理、反射、异常传播或整个生产仓库。",
        "- 另一次[独立发运回归](../skills/invaria-flow/references/universal.md)不纳入上表。"
        "首轮盲测三条路线均命中 2/3，漏掉查表时缺失的货运映射。新增查表规则后，原样复测均为 3/3。",
        "",
        "## 离线复现",
        "",
        "从项目根目录运行。使用 CPython 3.12 和[锁定的语法包](../skills/invaria-flow/requirements-universal.txt)，"
        f"另需本地 Node 24、TypeScript 5.9.3 和 Go 工具链（本次为 `{go_version}`）。"
        "用 `INVARIA_TYPESCRIPT` 指定已校验的 `lib/typescript.js` 绝对路径，"
        "用 `INVARIA_GO` 指定 Go 可执行文件。结果记录实际解析器版本。",
        "",
        "```sh",
        "output/universal/venv/bin/python -B -X utf8 scripts/evaluate-atlas.py",
        "```",
        "",
        "默认离线核对两份结果，不执行样本，不自动安装依赖。"
        "确认分析变化后追加 `--write` 同步有差异的文件。源码哈希变化会阻止写入，需先独立复核标注。",
        "",
    ])
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--write", action="store_true", help="Update changed result files only, retaining the independent labels.")
    args = ap.parse_args()
    data = evaluate()
    paths = {"atlas-benchmark.json": json.dumps(data, indent=2, ensure_ascii=False) + "\n",
             "atlas-benchmark.md": markdown(data)}
    changed = []
    for name, content in paths.items():
        file = MODEL / name
        if not file.is_file() or file.read_text("utf8") != content:
            changed.append(name)
            if args.write:
                file.write_text(content, encoding="utf8", newline="\n")
    if changed and not args.write:
        raise ValueError("基准结果变化，核对后再使用 --write 更新 " + ", ".join(changed))
    for mode, route in data["routes"].items():
        values = route["full"]
        print(f'{mode}  leads={values["leads"]["f1"]:.3f}  proof={values["proof"]["f1"]:.3f}  '
              f'cfg={values["cfg"]}/{values["functions"]}')
    print("Updated " + ", ".join(changed) if changed else "Verified")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, RuntimeError, KeyError, ImportError) as error:
        sys.exit(f"Atlas benchmark failed: {error}")
