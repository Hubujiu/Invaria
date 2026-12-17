"""Compare pinned graphs. A diff coordinate, never a name alone, establishes a hit."""

import re
from collections import defaultdict

from extract import analyze
from project import prepare, project

from model import git, key, resolve, safe_name


def index(graph):
    ranges, identities, linked, reverse = (defaultdict(list) for _ in range(4))
    for i, n in graph["nodes"].items():
        if n["kind"] not in {"action", "entity", "target", "entry"}:
            continue
        if n.get("form") == "field" or n["kind"] == "entry":
            continue
        e = graph["evidence"][n["ref"]]
        ranges[n["file"]].append((e["line"], e["end"], i))
        identities[(n["file"], n["kind"], n["name"])].append(i)
    for e in graph["edges"]:
        if not e["dst"] or e["mode"] == "unknown":
            continue
        a, b = e["src"], e["dst"]
        if e["kind"] in {"read", "write", "accepts"}:
            linked[a].append(b)
        if e["kind"] == "owns" and graph["nodes"][a]["kind"] == "entity":
            linked[b].append(a)
        if e["kind"] == "calls":
            reverse[b].append(a)
    return ranges, identities, linked, reverse


def patch_rows(patch):
    old = new = None
    for num, row in enumerate(patch.split("\n")):
        m = re.match(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@", row)
        if m:
            old, new = map(int, m.groups())
        elif old is not None and row:
            if row[0] == "-":
                yield num, "base", old
                old += 1
            elif row[0] == "+":
                yield num, "head", new
                new += 1
            elif row[0] == " ":
                old += 1
                new += 1


def compare(repo, head, number, base):
    if number <= 0:
        raise ValueError("invalid PR number")
    pin = head["pin"]
    if resolve(repo, f"refs/pull/{number}/head") != pin:
        raise ValueError("PR head does not match this panorama")
    base = resolve(repo, base)
    merge = git(repo, "merge-base", base, pin).decode().strip()
    before = project(prepare(analyze(repo, merge)))
    before["repo"] = head["repo"]
    graphs = dict(base=before, head=head)
    indices = {s: index(g) for s, g in graphs.items()}
    args = [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-relative",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--unified=3",
    ]
    names = git(repo, *args, "--name-only", "-z", merge, pin, "--").decode("utf8").split("\0")
    changes = []
    for path in filter(bool, names):
        if not safe_name(path):
            changes.append(dict(file=path, patch="", rows=[], unmapped="无法安全读取路径"))
            continue
        patch = git(repo, *args, merge, pin, "--", path).decode("utf8", "replace")
        rows = []
        for num, side, loc in patch_rows(patch):
            g = graphs[side]
            other = "head" if side == "base" else "base"
            ranges, identities, links, callers = indices[side]
            row = dict(num=num, side=side, line=loc)
            rows.append(row)
            if path not in g["files"]:
                row["reason"] = "未索引的文件类型或范围"
                continue
            if not 1 <= loc <= len(g["files"][path]):
                row["reason"] = "改动行超出可解析范围"
                continue
            ref = "e" + key(g["pin"], path, loc, loc)
            g["evidence"][ref] = dict(pin=g["pin"], file=path, line=loc, end=loc)
            row["ref"] = ref
            candidates = [(end - start, i) for start, end, i in ranges[path] if start <= loc <= end]
            if not candidates or not g["files"][path][loc - 1].strip():
                row["reason"] = "不在可定位的符号内或空行"
                continue
            size, i = min(candidates)
            n = g["nodes"][i]
            if n["scope"] != "source" or n.get("role") == "test":
                row["reason"] = "测试或工具改动，未建立生产功能映射"
                row["test"] = i
                continue
            if n.get("partial") or sum(s == size for s, _ in candidates) > 1:
                row["reason"] = "符号不完整或同一行存在多个候选"
                continue
            identity = (path, n["kind"], n["name"])
            peers = indices[other][1].get(identity, [])
            if len(peers) > 1 or len(identities[identity]) > 1:
                why = "直接命中，同名定义无法配对"
            elif peers:
                why = "内部变化 · 同文件同名定义仍存在"
            elif any(
                gap for gap in graphs[other]["gaps"] if graphs[other]["evidence"][gap["ref"]]["file"] == path
            ):
                why = "直接命中，另一侧解析不完整"
            else:
                why = ("新增" if side == "head" else "删除") + " · 另一侧没有同名定义"
            row.update(
                point=i,
                why=why,
                peer=peers[0] if len(peers) == len(identities[identity]) == 1 else None,
                possible=sorted(set(links[i] + callers[i]) - {i}),
            )
        changes.append(
            dict(file=path, patch=patch, rows=rows, unmapped=None if rows else "二进制、空文件或文件属性变化")
        )
    return dict(number=number, base=base, mergeBase=merge, head=pin, before=before, changes=changes)


def project_changes(head, comparison):
    """Propagate one hop from a changed definition, separately on each side."""
    for file in comparison["changes"]:
        for row in file["rows"]:
            if "point" not in row:
                continue
            graph = head if row["side"] == "head" else comparison["before"]
            view = graph["view"]
            i = row["point"]
            row["features"] = [f["id"] for f in view["features"] if i in f["actions"] or i in f["local"]]
            possible = set(view["reverse"].get(i, []))
            for dest in row["possible"]:
                possible.update(view["reverse"].get(dest, []))
            row["possibleFeatures"] = sorted(possible - set(row["features"]))
