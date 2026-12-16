#!/usr/bin/env python3
"""Read-only check of a Saleor analysis against independently labelled GraphQL fields."""

import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import re
import sys


ROOT = Path(__file__).resolve().parents[1]
CASES = ROOT / "model/graphql-cases.json"
CASES_SHA256 = "98a9acde1b400070352bbe91c7bca891f163d1eb50f648508b180725c0218adb"
SDL_ROOTS = {"query": (2, 22, 89), "mutation": (3, 17896, 334), "subscription": (4, 35047, 26)}


def check(ok, message):
    if not ok:
        raise ValueError(message)


def key(row):
    return row["kind"], row["name"]


def site(row):
    return row["file"], row["line"]


def steps(row):
    return {(s["kind"], *site(s)) for s in row["evidence"]}


def catalogue(text):
    """The pinned Saleor SDL printer uses two spaces for root fields. Keep line numbers."""
    clean = re.sub(r'"""(?:\\"""|.)*?"""|"(?:\\.|[^"\n])*"|#[^\n]*',
                   lambda m: "\n" * m[0].count("\n"), text, flags=re.S)
    lines = clean.splitlines()
    fields = {}
    for kind, (mapping, start, size) in SDL_ROOTS.items():
        check(lines[mapping - 1].strip() == kind + ": " + kind.title(), f"SDL 根映射不符 {kind}")
        check(lines[start - 1].startswith("type " + kind.title() + " "), f"SDL 根类型不符 {kind}")
        for n in range(start + 1, len(lines) + 1):
            if lines[n - 1] == "}":
                break
            match = re.match(r"^  ([_a-zA-Z][_a-zA-Z0-9]*)[:(]", lines[n - 1])
            if match:
                fields[kind, match[1]] = n
        check(sum(k == kind for k, _ in fields) == size, f"SDL 根字段数不符 {kind}")
    return fields


def inputs(report, source):
    raw = CASES.read_bytes()
    check(hashlib.sha256(raw).hexdigest() == CASES_SHA256, "样本清单字节不符，请核对版本及 LF 换行")
    ref = json.loads(raw)
    source = source.resolve()
    for file, digest in ref["sourceSha256"].items():
        path = source / file
        check(path.resolve().is_relative_to(source) and path.is_file() and not path.is_symlink(),
              f"缺少普通源文件 {file}")
        check(hashlib.sha256(path.read_bytes()).hexdigest() == digest, f"源码内容不符 {file}")
    roots = catalogue((source / ref["sdl"]).read_text("utf8"))
    for case in ref["cases"] + ref["supplement"]:
        check(roots[key(case)] == case["sdlLine"], f"样本与 SDL 不符 {key(case)}")
    if report.is_dir():
        report /= "analysis.json"
    with report.open(encoding="utf8") as stream:
        data = json.load(stream)
    check(data["pin"] == ref["ref"], "报告必须来自固定的 Saleor 提交 " + ref["ref"])
    for file, digest in ref["sourceSha256"].items():
        if file != ref["sdl"] or file in data["sources"]:
            check(data["sources"].get(file) == digest, f"报告输入与本地源码不符 {file}")
    functions = {f["id"]: site(f) for f in data["functions"]}
    check(len(functions) == len(data["functions"]), "报告内的函数 ID 重复")
    for target, line in ref["definitions"].items():
        check(functions.get(target) == (target.split("::")[0], line), f"函数定位不符 {target}")
    fields = data.get("graphqlFields")
    check(fields, "报告缺少 graphqlFields，请用当前分析器重建完整报告")
    return ref, roots, functions, fields, ref["sdl"] in data["sources"]


def match(case, row, ref, functions):
    """Require both a declaration site and role-specific evidence for the selected target."""
    role, target = row["role"], row["target"]
    if site(case) != site(row) or site(row["schema"]) != site(ref["schema"]):
        return "声明位置"
    if role in ("candidate", "unresolved"):
        return "待查"
    if case["targets"].get(role) != target or not target:
        return "角色或目标"
    evidence = steps(row)
    if ("field", *site(case)) not in evidence:
        return "字段证据"
    tags = ("resolver", "explicit-resolver", "resolver-convention") if role == "resolver" else (role,)
    if not any((tag, *functions[target]) in evidence for tag in tags):
        return "目标定义证据"
    if role == "hook":
        gateway = case["targets"]["mutate"]
        if ("mutate", *functions[gateway]) not in evidence:
            return "框架入口证据"
        handoff = ref["handoffs"].get(gateway)
        if handoff and ("class-bound-call", functions[gateway][0], handoff) not in evidence:
            return "类方法分派证据"
    return None


def sample(cases, traps, index, ref, functions, errors):
    roles = Counter()
    wrapped = Counter()
    hits = aliases = 0
    for case in cases:
        rows = index.get(key(case), [])
        issue = match(case, rows[0], ref, functions) if len(rows) == 1 else "缺失或重复"
        if issue:
            errors.append(f"{'.'.join(key(case))} {issue}")
            continue
        row = rows[0]
        roles[row["role"]] += 1
        if row.get("wrapped"):
            wrapped[row["role"]] += 1
        hits += 1
        aliases += int(case.get("alias", False))
    wrong = [t for t in traps if any((r["role"], r["target"]) == (t["role"], t["target"])
                                    for r in index.get(key(t), []))]
    return {"matched": hits, "expected": len(cases), "roles": dict(roles),
            "mutateEvidence": roles["mutate"] + roles["hook"],
            "wrappedWithinMatches": dict(wrapped), "aliases": aliases,
            "aliasCases": sum(c.get("alias", False) for c in cases),
            "wrongTargets": len(wrong), "targetControls": len(traps)}


def evaluate(ref, roots, functions, fields, has_sdl):
    errors = []
    index = {"graphene": defaultdict(list), "sdl": defaultdict(list)}
    for row in fields:
        k = key(row)
        index[row["origin"]][k].append(row)
        if k not in roots or len(index[row["origin"]][k]) != 1:
            errors.append(f"{row['origin']} {'.'.join(k)} 未收录或重复")
        if row["target"] and row["target"] not in functions:
            errors.append(f"{'.'.join(k)} 未知函数 ID")
        has_wrapper = any(s["kind"] in {"decorator", "field-wrapper"} for s in row["evidence"])
        if row.get("wrapped", False) is not has_wrapper:
            errors.append(f"{'.'.join(k)} 包装标记与证据不符")
    py = index["graphene"]
    declarations = index["sdl"]
    absent = [r["name"] for r in ref["negatives"] if key(r) in py or key(r) in declarations]
    result = {"ref": ref["ref"], "expectedNames": len(roots), "grapheneNames": len(py.keys() & roots.keys()),
              "reportedRoles": dict(Counter(r["role"] for r in fields if r["origin"] == "graphene")),
              "wrappedDeclarations": sum(bool(r.get("wrapped")) for r in fields if r["origin"] == "graphene"),
              "invalidNames": absent, "nameControls": len(ref["negatives"])}
    if roots.keys() - py.keys():
        errors.append(f"Graphene 缺少 {len(roots.keys() - py.keys())} 个公开字段")
    result["primary"] = sample(ref["cases"], ref["wrongTargets"], py, ref, functions, errors)
    result["supplement"] = sample(ref["supplement"], ref["supplementWrongTargets"], py, ref, functions, errors)
    shared = next(c for c in ref["supplement"] if c["name"] == "draftOrderCreated")
    matched = 0
    for case in ref["sharedSubscriptions"]:
        rows = py.get(("subscription", case["name"]), [])
        if (len(rows) == 1 and not match({**shared, **case}, rows[0], ref, functions)
                and ("explicit-resolver", *functions[shared["targets"]["resolver"]]) in steps(rows[0])):
            matched += 1
        else:
            errors.append("共享订阅解析器不符 " + case["name"])
    result["sharedSubscriptions"] = {"matched": matched, "expected": len(ref["sharedSubscriptions"])}
    if declarations or has_sdl:
        check(has_sdl, "SDL 声明缺少对应输入")
        file = ref["sdl"]
        total = 0
        for k, line in roots.items():
            mapping, start, _ = SDL_ROOTS[k[0]]
            rows = declarations.get(k, [])
            expected = {("schema", file, mapping), ("type", file, start), ("field", file, line)}
            if (len(rows) == 1 and site(rows[0]) == (file, line) and site(rows[0]["schema"]) == (file, mapping)
                    and rows[0]["role"] == "unresolved" and rows[0]["target"] == "" and expected <= steps(rows[0])):
                total += 1
            else:
                errors.append("SDL 独立声明不符 " + ".".join(k))
        result["sdlUnresolvedWithSites"] = total
    result["errorCount"] = len(errors)
    result["errors"] = errors[:25]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", nargs="?", type=Path, default=ROOT / "output/saleor-full",
                        help="完整报告目录或 analysis.json 文件")
    parser.add_argument("--source", type=Path, default=ROOT / "output/sources/saleor", help="固定版本的 Saleor 源码根目录")
    args = parser.parse_args()
    try:
        result = evaluate(*inputs(args.report, args.source))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        sys.exit(f"无法验收 GraphQL 报告。{exc}")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return int(result["errorCount"] != 0)


if __name__ == "__main__":
    sys.exit(main())
