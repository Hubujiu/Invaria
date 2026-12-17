"""Read bounded, source-checked excerpts from a graph. No application code is loaded."""
from __future__ import annotations

import argparse
from collections import defaultdict, deque
from hashlib import sha256
from heapq import heappop, heappush
import json
from pathlib import Path
import re
import sys

from check_graph import (check, positive, read_json, reading_selection, references, require, source_path,
                         validate, verify_excerpt)


def _digest(value):
    # The atlas generator hashes compact UTF-8 JSON in insertion order.
    raw = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    return sha256(raw.encode()).hexdigest()


def read_atlas(graph, path):
    """Validate the export's consistency, not its authorship or a live checkout."""
    validate(graph)
    data = read_json(path)
    expected = data.pop("checksum", None)
    require(data.get("schema") == "invaria-atlas/1" and data.get("id") == graph["id"] and
            data.get("pin") == graph["pin"] and data.get("sourceHash") == _digest(graph),
            "Snapshot and graph differ. Check revision and regenerate the excerpts.")
    require(_digest(data) == expected, "Snapshot checksum mismatch")
    refs = {r["id"]: r for _, r in references(graph)}
    samples, files = data["samples"], data["files"]
    require(set(samples) == set(refs), "Missing or unexpected snapshot excerpt")
    seen = {}
    for key, r in refs.items():
        detail = files[r["file"]]
        require(positive(detail["lines"]) and detail["lines"] >= r.get("end", r["line"]) and
                re.fullmatch("[0-9a-f]{64}", detail["sha256"]), f"Bad file metadata at {key}")
        verify_excerpt(r, samples[key])
        for line, text in enumerate(samples[key], r.get("start", r["line"])):
            position = (r["file"], line)
            require(seen.setdefault(position, text) == text, f"Inconsistent overlapping excerpts at {key}")
    return samples


def _summary(ref):
    return dict(id=ref["id"], file=ref["file"], line=ref["line"],
                start=ref.get("start", ref["line"]), end=ref.get("end", ref["line"]),
                symbol=ref.get("symbol") or ref.get("label") or Path(ref["file"]).name)


def _links(graph):
    refs, owner, anchors = {}, {}, defaultdict(list)
    incoming, outgoing = defaultdict(list), defaultdict(list)
    for node, item in references(graph):
        key = item["id"]
        refs[key] = item
        if node is not None:
            owner[key] = node
            anchors[node].append(key)
        for link in item.get("deps", []):
            if "to" in link:
                target = link["to"]
                incoming[target].append(key)
                outgoing[key].append(target)
    return refs, owner, anchors, incoming, outgoing


def _node_paths(first, incoming, owners, nodes, reverse):
    """Only return more distant business nodes in explicit reverse mode."""
    found, toward, queue = {}, {first: None}, deque([first])
    while queue:
        key = queue.popleft()
        node = owners.get(key)
        if node is not None and node not in found:
            path = [key]
            while path[-1] != first:
                path.append(toward[path[-1]])
            found[node] = dict(id=node, label=nodes[node]["label"], path=path)
            if not reverse:
                break
        for src in incoming[key]:
            if src not in toward:
                toward[src] = key
                queue.append(src)
    return list(found.values())


def _route(start, destination, links, samples):
    """Least displayed lines over declared references. This says nothing about semantic sufficiency."""
    cost = {start: len(samples[start])}
    prev = {}
    queue = [(cost[start], start)]
    while queue:
        n, here = heappop(queue)
        if here == destination:
            path = [here]
            while path[-1] != start:
                path.append(prev[path[-1]])
            return {"path": path[::-1], "lines": n}
        if cost[here] < n:
            continue
        for target in links[here]:
            attempt = n + len(samples[target])
            if target not in cost or attempt < cost[target]:
                cost[target], prev[target] = attempt, here
                heappush(queue, (attempt, target))
    raise ValueError(f"No declared path from {start} to {destination}. Try --reverse or check the graph.")


def context(graph, samples, *, node=None, ref=None, symbol=None, at=None,
            reverse=False, depth=None, lines=24, to=None, reading=False):
    require(positive(lines) and lines <= 400, "--lines must be between 1 and 400")
    require(depth is None or type(depth) is int and 0 <= depth <= 8, "--depth must be between 0 and 8")
    require(sum(x is not None for x in (node, ref, symbol, at)) + bool(reading) <= 1, "Choose one selector")
    refs, owners, anchors, incoming, outgoing = _links(graph)
    nodes = {n["id"]: n for n in graph["nodes"]}
    result = dict(graph=graph["id"], pin=graph["pin"], title=graph["title"],
                  direction="reverse" if reverse else "forward",
                  nodes=[], entries=[], pending=[], candidates=[],
                  limits=dict(lines=lines, used=0, depth=depth), warnings=[])
    if graph.get("boundary"):
        result["boundary"] = graph["boundary"]
    if reading:
        require(not reverse and depth is None and to is None,
                "Use --reading alone with --lines. To trace an excerpt use --ref ID --reverse.")
        require("reading" in graph, "This graph has no reading list. Use --node or --ref instead.")
        selected = reading_selection(graph, refs)
        candidates = list(selected)
        result["direction"] = "reading"
        result["reading"] = {k: v for k, v in graph["reading"].items() if k != "required"}
        result["reading"]["totalLines"] = sum(len(samples[k]) for k in selected)
    elif ref is not None:
        require(ref in refs, "Unknown reference: " + ref)
        candidates = [ref]
    elif symbol is not None:
        candidates = [k for k, r in refs.items() if r.get("symbol") == symbol]
    elif at is not None:
        path, _, num = at.rpartition(":")
        require(path and num.isascii() and num.isdecimal() and int(num) > 0, "Use --at repo/path:LINE")
        source_path(path)
        candidates = [k for k, r in refs.items() if r["file"] == path and
                      r.get("start", r["line"]) <= int(num) <= r.get("end", r["line"])]
    else:
        if node is None:
            node = graph.get("focus", graph["start"])
        require(node in nodes, "Unknown business node: " + node)
        candidates = anchors[node][:1]
    require(candidates, "No bound excerpt for the requested symbol or position. Check the graph's scope.")
    if len(candidates) > 1 and not reading:
        result["candidates"] = [_summary(refs[k]) for k in candidates]
        result["warnings"].append("多个片段符合条件。请使用 --ref 选择具体位置。")
        return result

    first = candidates[0]
    links = incoming if reverse else outgoing
    if reading:
        links = {}  # Only the declared excerpts, without automatically expanding dependencies.
        origins = {}
        for key in candidates:
            for parent in _node_paths(key, incoming, owners, nodes, False):
                origins.setdefault(parent["id"], parent)
        result["nodes"] = list(origins.values())
    else:
        result["nodes"] = _node_paths(first, incoming, owners, nodes, reverse)
    if to is not None:
        require(to in refs, "Unknown destination: " + to)
        result["route"] = route = _route(first, to, links, samples)
        links = {a: [b] for a, b in zip(route["path"], route["path"][1:])}
        if depth is None:
            depth = len(route["path"]) - 1
    result["limits"]["depth"] = depth = depth or 0
    queue, seen = deque((key, 0) for key in candidates), set(candidates)
    while queue:
        key, level = queue.popleft()
        r, excerpt = refs[key], samples[key]
        summary = _summary(r)
        if reading:
            summary.update(highlights=selected[key], reverseHint=f"--ref {key} --reverse")
        if level > depth or len(excerpt) + result["limits"]["used"] > lines or (reading and result["pending"]):
            reason = "depth" if level > depth else "budget"
            result["pending"].append(dict(summary, reason=reason))
            continue
        item = dict(summary, depth=level, lines=excerpt, deps=r.get("deps", []))
        if key in owners:
            item["node"] = owners[key]
        if r.get("why"):
            item["why"] = r["why"]
        if reverse:
            item["incoming"] = [{"from": src, **link} for src in dict.fromkeys(incoming[key])
                                for link in refs[src].get("deps", []) if link.get("to") == key]
        result["entries"].append(item)
        result["limits"]["used"] += len(excerpt)
        for other in links.get(key, []):
            if other not in seen:
                seen.add(other)
                queue.append((other, level + 1))
    if node is not None and to is None:
        for other in anchors[node][1:]:
            if other not in seen:
                result["pending"].append(dict(_summary(refs[other]), reason="sibling"))
    if any(r["reason"] == "budget" for r in result["pending"]):
        result["warnings"].append("行数不足，已保留完整片段。可提高 --lines 或按 --ref 单独查看未展示项。")
    if reading:
        result["reading"]["complete"] = not result["pending"]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("graph", type=Path)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--repo", type=Path, help="Local checkout or indexed source tree")
    source.add_argument("--snapshot", type=Path, help="Offline invaria-atlas/1 excerpt export")
    parser.add_argument("--index", type=Path, help="Check the full Python/Java index with --repo")
    select = parser.add_mutually_exclusive_group()
    select.add_argument("--reading", action="store_true", help="Show the graph's ordered key excerpts, if supplied")
    select.add_argument("--node", help="Business node, defaults to focus or start")
    select.add_argument("--ref", help="Exact reference id")
    select.add_argument("--symbol", help="Exact annotated symbol, may have multiple candidates")
    select.add_argument("--at", help="Source location FILE:LINE inside an excerpt")
    parser.add_argument("--reverse", action="store_true", help="Follow incoming references to business nodes")
    parser.add_argument("--to", help="Target id for a path with the fewest displayed lines")
    parser.add_argument("--depth", type=int, help="Expand 0–8 levels; default 0 or full --to path")
    parser.add_argument("--lines", type=int, default=24, help="1–400 source lines; never slice an excerpt")
    args = vars(parser.parse_args())
    try:
        graph = read_json(args.pop("graph"))
        repo, snapshot, index = args.pop("repo"), args.pop("snapshot"), args.pop("index")
        if snapshot:
            require(not index, "--index requires --repo")
            samples, mode = read_atlas(graph, snapshot), "atlas"
        else:
            samples = {}
            mode = check(graph, repo, index, samples)["source"]
        result = context(graph, samples, **args)
        result["source"] = mode
        result["scope"] = {
            "git": "仅核对固定提交中图上引用的文件与工作副本。",
            "snapshot": "按扫描快照核对已绑定的文件和索引。",
            "atlas": "仅核对导出摘要、图与摘录的一致性，未核验上游仓库。"
        }[mode] + " 依赖含数据映射和对照关系，不能据此断定发生过调用。"
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except (OSError, ValueError, LookupError, TypeError, AttributeError, SyntaxError, EOFError, RecursionError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
