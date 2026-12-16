"""Check a source-backed business graph and optionally emit an inert Mermaid flowchart."""
from __future__ import annotations

import argparse
from collections import deque
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tokenize

from scan import records, schema_data, sha
from lookup import fullname

ID = re.compile(r"[a-zA-Z][a-zA-Z0-9_-]{0,95}")
PIN = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def string(x):
    return isinstance(x, str) and bool(x.strip())


def positive(x):
    return type(x) is int and x > 0


def source_ref(r, snippet=True):
    require(string(r.get("file")) and positive(r.get("line")), "Invalid source reference")
    require(not re.search(r"[\\:\x00-\x1f]", r["file"]) and
            all(p not in ("", ".", "..") for p in r["file"].split("/")), "Unsafe source path")
    if snippet:
        require(string(r.get("match")) and "\n" not in r["match"] and "\r" not in r["match"],
                "Missing source snippet on " + r["file"])


def unique(items, label):
    result = {}
    for x in items:
        key = x["id"]
        require(string(key) and ID.fullmatch(key) and key not in result, f"Invalid or duplicate {label}: {key}")
        require("path" not in x or string(x["path"]), f"Invalid path on {key}")
        result[key] = x
    return result


def reach(seeds, edges):
    seen = set(seeds)
    queue = deque(seen)
    while queue:
        for target in edges[queue.popleft()]:
            if target not in seen:
                seen.add(target)
                queue.append(target)
    return seen


def validate(g):
    require(g.get("schema") == "invaria-flow/1" and string(g.get("title")) and ID.fullmatch(g["id"]), "Unknown graph")
    pin = g.get("pin", "")
    require(PIN.fullmatch(pin), "pin must be a full Git commit or scan snapshot hash")
    nodes = unique(g["nodes"], "node")
    edges = unique(g["edges"], "edge")
    ops = g.get("operations", {})
    require(g["start"] in nodes, "Missing start")
    out = {i: {} for i in nodes}
    incoming = {i: set() for i in nodes}
    degree = {i: 0 for i in nodes}
    loops, refs, terminals = [], [], set()
    for key, op in ops.items():
        require(ID.fullmatch(key) and op.get("role") in ("entity", "service", "repository", "function", "unknown")
                and string(op.get("symbol")), f"Bad operation {key}")
        source_ref(op, snippet=False)
        refs.append(op)
        for guard in op.get("guards", []):
            require(guard.get("scope") in ("method", "block", "call", "statement", "expression")
                    and string(guard.get("kind")) and positive(guard.get("line")) and positive(guard.get("end"))
                    and guard["end"] >= guard["line"], f"Invalid guard on {key}")
            if "monitor" in guard:
                require(guard["kind"] == "synchronized" and string(guard["monitor"]),
                        f"Invalid monitor on {key}")
    for key, node in nodes.items():
        require(string(node.get("label")) and string(node.get("kind")), f"Missing label or kind on {key}")
        require(isinstance(node.get("refs"), list) and node["refs"], f"No source refs for {key}")
        require("owner" not in node or node["owner"] in ops, f"Unknown operation on {key}")
        require(type(node.get("terminal", False)) is bool, f"Invalid terminal on {key}")
        for ref in node["refs"]:
            source_ref(ref)
            refs.append(ref)
        if node.get("terminal"):
            terminals.add(key)
    for eid, e in edges.items():
        a, b = e["from"], e["to"]
        require(a in nodes and b in nodes, f"Unknown endpoint on {eid}")
        paths = {item["path"] for item in (nodes[a], e, nodes[b]) if "path" in item}
        require(len(paths) <= 1, f"Incompatible paths on {eid}")
        require(string(e.get("when")) and string(e.get("signal")), f"Missing condition or signal on {eid}")
        require(b not in out[a], f"Separate distinct results into different nodes at {a}")
        out[a][b] = e
        incoming[b].add(a)
        if e.get("kind") == "loop":
            loops.append(e)
        else:
            degree[b] += 1
    for key, targets in out.items():
        require((not targets) == (key in terminals), f"Terminal/outgoing mismatch on {key}")
        if nodes[key]["kind"] == "decision":
            require(len(targets) >= 2, f"No alternative on {key}")
        conditions = {e["when"].strip() for e in targets.values()}
        require(len(conditions) == len(targets), f"Ambiguous conditions on {key}")
    require(len(reach([g["start"]], out)) == len(nodes), "Unreachable nodes")
    require(len(reach(terminals, incoming)) == len(nodes), "A branch cannot reach any outcome")
    queue = deque(n for n in nodes if not degree[n])
    while queue:
        for n, e in out[queue.popleft()].items():
            if e.get("kind") != "loop":
                degree[n] -= 1
                if not degree[n]:
                    queue.append(n)
    require(not any(degree.values()), "Cycle needs a loop edge")
    for e in loops:
        require(e["from"] in reach([e["to"]], out), "Loop does not return to a reachable step")
    runs = unique(g.get("scenarios", []), "scenario")
    for key, run in runs.items():
        walk = run["walk"]
        require(isinstance(walk, list) and walk and walk[0] == g["start"] and walk[-1] in terminals,
                f"Incomplete scenario {key}")
        require("focus" not in run or run["focus"] in walk, f"Invalid focus for {key}")
        illustration = run.get("illustration", False)
        require(type(illustration) is bool and ("proof" not in run if illustration else string(run.get("proof"))),
                f"Classify {key} as a proof reference or an illustration")
        for pos, v in enumerate(walk):
            edge = out[walk[pos-1]].get(v) if pos else {}
            require(v in nodes and edge is not None, f"Impossible hop at {key} [{pos}]")
            for item in (edge, nodes[v]):
                if item.get("path"):
                    require(item["path"] == run.get("path"), f"Route mismatch at {key} [{pos}]")
    return refs, dict(nodes=len(nodes), edges=len(edges), forks=sum(len(v) > 1 for v in out.values()),
                      loops=len(loops), outcomes=len(terminals), scenarios=len(runs), references=len(refs))


def read_references(repo, refs, pin, manifest, *, excerpts=None, context=0):
    root = Path(repo).resolve(strict=True)
    files = {}
    for ref in refs:
        name = ref["file"]
        if name not in files:
            path = root / name
            resolved = path.resolve(strict=True)
            require(resolved.is_relative_to(root) and resolved == path and resolved.is_file(), "Unsafe reference: "+name)
            require(resolved.stat().st_size <= 8 * 1024 * 1024, "Oversized source: "+name)
            raw = path.read_bytes()
            if manifest and name.endswith((".py", ".java")):
                require(manifest["files"].get(name) == sha(raw), "Stale or missing indexed file: "+name)
            encoding = tokenize.detect_encoding(io.BytesIO(raw).readline)[0] if name.endswith(".py") else "utf-8-sig"
            files[name] = (raw, raw.decode(encoding).replace("\r\n", "\n").split("\n"))
        rows = files[name][1]
        pos = ref["line"]-1
        require(pos < len(rows) and ref.get("match", "") in rows[pos], f"Source mismatch: {name}:{pos+1}")
        if excerpts is not None:
            start = max(0, pos-context)
            excerpts.setdefault(name, {})[pos+1] = dict(start=start+1, lines=rows[start:pos+1+context])
    if manifest and manifest["snapshot"] == pin:
        require(all(name in manifest["files"] for name in files), "Unindexed file at a scan snapshot")
        return "snapshot"
    require((root/".git").exists(), "Supply --index for a scan snapshot or use a Git root with a full commit hash")
    # Share the snapshot reader's offline, no-hook Git settings, including for
    # partial clones. Non-Git verification does not need this optional path.
    from source_snapshot import git
    require(git(root, "rev-parse", "HEAD").decode().strip() == pin, "Git HEAD does not match pin")
    for name, (raw, _) in files.items():
        target = pin+":"+name
        require(git(root, "cat-file", "-t", target).strip() == b"blob", "Missing Git blob: "+name)
        archived = git(root, "cat-file", "blob", target)
        require(archived.replace(b"\r\n", b"\n") == raw.replace(b"\r\n", b"\n"), "Git source mismatch: "+name)
    return "git"


def check_operations(ops, index):
    expected = {(o["file"], o["symbol"], o["line"]): o for o in ops.values()}
    require(len(expected) == len(ops), "Duplicate operation declaration")
    spans = {}
    for row in records(index):
        for method in row["methods"]:
            key = row["path"], fullname(row, method), method["line"]
            if key not in expected:
                continue
            require(key not in spans, "Ambiguous symbol location: "+key[1])
            spans[key] = method["end"]
            op = expected[key]
            if op["role"] == "entity":
                require(bool(method["owner"]), "A module function is not an entity method: "+key[1])
            for g in op.get("guards", []):
                scope = (g["kind"], g["scope"], g["line"], g["end"])
                matches = [item for item in method["guards"]
                           if (item["kind"], item["scope"], item["sourceLine"], item["end"]) == scope]
                require(matches, "Guard is not declared at this operation/scope: "+key[1])
                if "monitor" in g:
                    require(any(m.get("monitor") == g["monitor"] for m in matches), "Monitor mismatch: "+key[1])
    remaining = expected.keys() - spans.keys()
    require(not remaining, "Unknown operation declarations: "+str(sorted(remaining)))
    schema_data(index)
    return spans


def check_operation_sites(graph, spans):
    """At least one reference must belong to the declared owner. Other sites can add context."""
    for node in graph["nodes"]:
        if "owner" not in node:
            continue
        op = graph["operations"][node["owner"]]
        key = op["file"], op["symbol"], op["line"]
        require(any(r["file"] == op["file"] and (spans is None or op["line"] <= r["line"] <= spans[key])
                    for r in node["refs"]), f"Step not anchored in {op['symbol']}: {node['id']}")


def mermaid(g):
    # Generated IDs only. Labels remain quoted text, not links, directives or HTML.
    def label(text):
        return re.sub(r'[^\w \u3400-\u9fff\u3000-\u303f，。！？·→-]',
                      lambda m: "#"+str(ord(m.group()))+";", " ".join(text.split()))
    ids = {n["id"]: "n"+str(i) for i, n in enumerate(g["nodes"])}
    lines = ["flowchart TD"]
    for n in g["nodes"]:
        a, b = ('{"', '"}') if n["kind"] == "decision" else ('(["', '"])') if n.get("terminal") else ('["', '"]')
        lines.append("  "+ids[n["id"]]+a+label(n["label"])+b)
    for e in g["edges"]:
        arrow = "-.->" if e.get("kind") == "loop" else "-->"
        text = e["when"] if e["signal"] == e["when"] else e["when"]+" · "+e["signal"]
        lines.append('  '+ids[e["from"]]+' '+arrow+'|"'+label(text)+'"| '+ids[e["to"]])
    return "\n".join(lines)+"\n"


def check(g, repo=None, index=None):
    refs, report = validate(g)
    manifest = json.loads((index/"manifest.json").read_text("utf-8")) if index else None
    if index:
        require(repo, "--index needs --repo")
        spans = check_operations(g.get("operations", {}), index)
        check_operation_sites(g, spans)
    report["source"] = read_references(repo, refs, g["pin"], manifest) if repo else "unchecked"
    report["operations"] = len(g.get("operations", {})) if index else "unchecked"
    report["claims"] = "Structure and requested anchors only. Runtime paths, test results and business meaning require separate evidence."
    return report


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("graph", type=Path)
    p.add_argument("--repo", type=Path)
    p.add_argument("--index", type=Path)
    p.add_argument("--mermaid", type=Path)
    args = p.parse_args()
    try:
        graph = json.loads(args.graph.read_text("utf-8-sig"))
        result = check(graph, args.repo, args.index)
        if args.mermaid:
            with args.mermaid.open("x", encoding="utf-8", newline="\n") as f:
                f.write(mermaid(graph))
        print(json.dumps(result, ensure_ascii=False))
    except (OSError, ValueError, LookupError, TypeError, AttributeError, subprocess.SubprocessError) as e:
        print(f"Graph check failed: {e}", file=sys.stderr)
        sys.exit(1)
