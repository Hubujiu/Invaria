"""Check a source-backed business graph and optionally emit an inert Mermaid flowchart."""
from __future__ import annotations

import argparse
from collections import defaultdict, deque
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tokenize

ID = re.compile(r"[a-zA-Z][a-zA-Z0-9_-]{0,95}")
PIN = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
MAX_SOURCE = 8 * 1024 * 1024
MAX_EXCERPT = 18
EXTERNAL = {"standard", "library", "service", "dynamic"}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def string(x):
    return isinstance(x, str) and bool(x.strip())


def positive(x):
    return type(x) is int and x > 0


def read_json(path):
    def distinct(pairs):
        result = {}
        for key, value in pairs:
            require(key not in result, f"Duplicate JSON key: {key}")
            result[key] = value
        return result
    return json.loads(Path(path).read_text("utf-8-sig"), object_pairs_hook=distinct)
def source_ref(r, snippet=True):
    require(string(r.get("file")) and positive(r.get("line")), "Invalid source reference")
    require(not re.search(r"[\\:\x00-\x1f]", r["file"]) and
            all(p not in ("", ".", "..") for p in r["file"].split("/")), "Unsafe source path")
    if snippet:
        require(string(r.get("match")) and "\n" not in r["match"] and "\r" not in r["match"],
                "Missing source snippet on " + r["file"])


def unique(items, label):
    require(isinstance(items, list), f"Expected a list of {label} entries")
    result = {}
    for x in items:
        require(isinstance(x, dict) and "id" in x, f"Missing {label} id")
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


def source_path(name):
    require(string(name) and not re.search(r"[\\:\x00-\x1f\x7f]", name) and
            all(p.lower() not in ("", ".", "..", ".git") for p in name.split("/")),
            f"Unsafe source path: {name}")


def references(g):
    """Default IDs keep legacy node anchors addressable without rewriting a graph."""
    context = g.get("context", [])
    require(isinstance(context, list), "Expected a context list")
    for i, node in enumerate(g["nodes"]):
        for j, item in enumerate(node["refs"]):
            require(isinstance(item, dict), f"Invalid source on {node['id']}")
            yield node["id"], {"id": f"ref{i}_{j}", **item}
    for item in context:
        require(isinstance(item, dict) and "id" in item, "Missing context id")
        yield None, item


def reading_selection(g, refs):
    """Ordered reference IDs and highlighted source lines, independent of any reader."""
    reading = g.get("reading")
    require(isinstance(reading, dict) and set(reading) <= {"question", "answer", "note", "required"} and
            string(reading.get("question")) and string(reading.get("answer")) and
            ("note" not in reading or string(reading["note"])), "Invalid reading question, answer or note")
    items = reading.get("required")
    require(isinstance(items, list) and 1 <= len(items) <= 32, "Expected 1–32 reading.required excerpts")
    selected = {}
    for item in items:
        require(isinstance(item, dict) and set(item) <= {"ref", "lines"} and string(item.get("ref")) and
                item["ref"] in refs and item["ref"] not in selected, "Invalid or duplicate reading reference")
        key = item["ref"]
        r = refs[key]
        first, last = r.get("start", r["line"]), r.get("end", r["line"])
        spec = item.get("lines", f"{first}-{last}")
        error = f"Expected ascending, non-overlapping reading lines within {key} ({first}–{last})"
        require(string(spec), error)
        selected[key] = numbers = []
        for part in spec.split(","):
            require(re.fullmatch(r"[1-9][0-9]*(?:-[1-9][0-9]*)?", part), error)
            start, _, end = part.partition("-")
            a, b = int(start), int(end or start)
            require(first <= a <= b <= last and b <= 2**53 - 1 and (not numbers or numbers[-1] < a), error)
            numbers.extend(range(a, b + 1))
    return selected


def bindings(g):
    items = list(references(g))
    refs = unique([r for _, r in items], "reference")
    links = {key: [] for key in refs}
    for key, r in refs.items():
        source_path(r.get("file"))
        line = r.get("line")
        start, end = r.get("start", line), r.get("end", line)
        require(positive(line) and positive(start) and positive(end) and start <= line <= end and
                end - start < MAX_EXCERPT, f"Invalid excerpt at {key}, expected 1–{MAX_EXCERPT} lines around anchor")
        require(string(r.get("match")) and not re.search(r"[\r\n]", r["match"]),
                f"Expected a single-line source match at {key}")
        for field in ("symbol", "why"):
            require(field not in r or string(r[field]), f"Invalid {field} at {key}")
        deps = r.get("deps", [])
        require(isinstance(deps, list), f"Invalid dependencies at {key}")
        for d in deps:
            require(isinstance(d, dict) and string(d.get("why")) and ("to" in d) != ("external" in d),
                    f"Explain one local or external reference at {key}")
            if "to" in d:
                require(string(d["to"]) and d["to"] in refs, f"Unresolved dependency {key} → {d['to']}")
                links[key].append(d["to"])
            else:
                require(string(d["external"]) and d.get("type") in EXTERNAL, f"Invalid external at {key}")
            if "line" in d:
                require(positive(d["line"]) and start <= d["line"] <= end,
                        f"Dependency line outside excerpt at {key}")
            if "symbol" in d:
                require(string(d["symbol"]) and not re.search(r"[\r\n]", d["symbol"]),
                        f"Invalid dependency symbol at {key}")
    visible = reach([r["id"] for owner, r in items if owner is not None], links)
    missing = set(refs) - visible
    require(not missing, "Unreachable context: " + ", ".join(sorted(missing)))
    if "reading" in g:
        reading_selection(g, refs)
    return list(refs.values())


def verify_excerpt(ref, rows):
    """The declared anchor and dependency spellings must exist in this excerpt."""
    line = ref["line"]
    start, end = ref.get("start", line), ref.get("end", line)
    where = f"{ref['file']}:{line}"
    require(isinstance(rows, list) and len(rows) == end - start + 1 and
            all(isinstance(s, str) and "\n" not in s and "\0" not in s for s in rows),
            "Invalid or truncated excerpt: " + where)
    require(ref.get("match", "") in rows[line - start], "Source mismatch: " + where)
    for dep in ref.get("deps", []):
        if "symbol" in dep:
            candidates = [rows[dep["line"] - start]] if "line" in dep else rows
            require(any(dep["symbol"] in row for row in candidates),
                    f"Unmatched dependency {dep['symbol']} at {where}")


def validate(g):
    require(isinstance(g, dict) and g.get("schema") == "invaria-flow/1" and string(g.get("title"))
            and string(g.get("id")) and ID.fullmatch(g["id"]), "Unknown graph")
    pin = g.get("pin", "")
    require(PIN.fullmatch(pin), "pin must be a full Git commit or scan snapshot hash")
    nodes = unique(g["nodes"], "node")
    edges = unique(g["edges"], "edge")
    ops = g.get("operations", {})
    require(isinstance(ops, dict), "Invalid operations")
    require(g["start"] in nodes, "Missing start")
    require(g.get("focus", g["start"]) in nodes, "Unknown focus node")
    if "licenseFile" in g:
        source_path(g["licenseFile"])
    out = {i: {} for i in nodes}
    incoming = {i: set() for i in nodes}
    degree = {i: 0 for i in nodes}
    loops, refs, terminals = [], [], set()
    for key, op in ops.items():
        require(isinstance(op, dict) and ID.fullmatch(key)
                and op.get("role") in ("entity", "service", "repository", "function", "unknown")
                and string(op.get("symbol")), f"Bad operation {key}")
        source_path(op.get("file"))
        require(positive(op.get("line")), f"Invalid operation line on {key}")
        refs.append(op)
        for guard in op.get("guards", []):
            require(isinstance(guard, dict) and guard.get("scope") in ("method", "block", "call", "statement", "expression")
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
        require(type(node.get("virtual", False)) is bool, f"Invalid virtual flag on {key}")
        if node.get("terminal"):
            terminals.add(key)
    refs.extend(bindings(g))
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
                      loops=len(loops), outcomes=len(terminals), scenarios=len(runs), references=len(refs),
                      context=len(g.get("context", [])), files=len({r["file"] for r in refs}))


def _pinned_sources(root, pin, names):
    """Check only named blobs. Do not walk the tree or lazy-fetch a partial clone."""
    require((root / ".git").exists(), "Supply --index for a scan snapshot or use a Git root with a full commit hash")

    def git(*args, data=None):
        try:
            from source_snapshot import git_args
            return subprocess.check_output(**git_args(root, *args), input=data, timeout=30)
        except (OSError, subprocess.SubprocessError) as exc:
            raise ValueError(f"Cannot read local Git source ({args[0]}) for {pin}") from exc

    require(git("rev-parse", "HEAD").decode().strip() == pin, "Git HEAD does not match pin")
    requests = "".join(pin + ":" + name + "\n" for name in names).encode()
    details = git("cat-file", "--batch-check", data=requests).splitlines()
    require(len(details) == len(names), "Incomplete Git object list")
    for name, row in zip(names, details):
        fields = row.split()
        require(len(fields) == 3 and fields[1] == b"blob", "Missing Git blob: " + name)
        oid, _, size = fields
        require(int(size) <= MAX_SOURCE, "Oversized Git blob: " + name)
        yield name, git("cat-file", "blob", oid.decode("ascii"))


def read_references(repo, refs, pin, manifest, excerpts=None, *, context=None):
    root = Path(repo).resolve(strict=True)
    by_file = defaultdict(list)
    for ref in refs:
        source_path(ref["file"])
        by_file[ref["file"]].append(ref)
    snapshot = manifest is not None and manifest["snapshot"] == pin
    files = ((name, None) for name in by_file) if snapshot else _pinned_sources(root, pin, by_file)
    for name, archived in files:
        path = root / name
        require(path.resolve(strict=True) == path and path.is_file(), "Unsafe reference: " + name)
        require(path.stat().st_size <= MAX_SOURCE, "Oversized source: " + name)
        raw = path.read_bytes()
        if manifest and (snapshot or name.endswith((".py", ".java"))):
            require(manifest["files"].get(name) == hashlib.sha256(raw).hexdigest(),
                    "Stale or missing indexed file: " + name)
        if archived is not None:
            require(archived.replace(b"\r\n", b"\n") == raw.replace(b"\r\n", b"\n"), "Git source mismatch: " + name)
        encoding = tokenize.detect_encoding(io.BytesIO(raw).readline)[0] if name.endswith(".py") else "utf-8-sig"
        content = raw.decode(encoding).replace("\r\n", "\n")
        require("\0" not in content, "Binary source: " + name)
        rows = content.removesuffix("\n").split("\n") if content else []
        for ref in by_file[name]:
            line = ref["line"]
            require(line <= len(rows), f"Source mismatch: {name}:{line}")
            if context is not None and excerpts is not None:
                start = max(0, line-1-context)
                excerpts.setdefault(name, {})[line] = dict(start=start+1, lines=content.split("\n")[start:line+context])
            if "match" not in ref:  # operations have independent declaration checks
                continue
            snippet = rows[ref.get("start", line)-1:ref.get("end", line)]
            verify_excerpt(ref, snippet)
            if context is None and excerpts is not None:
                excerpts[ref["id"]] = snippet
    return "snapshot" if snapshot else "git"


def check_operations(ops, index):
    from scan import records, schema_data
    from lookup import fullname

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


def check(g, repo=None, index=None, excerpts=None):
    refs, report = validate(g)
    manifest = read_json(index/"manifest.json") if index else None
    if index:
        require(repo, "--index needs --repo")
        spans = check_operations(g.get("operations", {}), index)
        check_operation_sites(g, spans)
    report["source"] = read_references(repo, refs, g["pin"], manifest, excerpts) if repo else "unchecked"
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
        graph = read_json(args.graph)
        result = check(graph, args.repo, args.index)
        if args.mermaid:
            with args.mermaid.open("x", encoding="utf-8", newline="\n") as f:
                f.write(mermaid(graph))
        print(json.dumps(result, ensure_ascii=False))
    except (OSError, ValueError, LookupError, TypeError, AttributeError, SyntaxError, EOFError, RecursionError) as e:
        print(f"Graph check failed: {e}", file=sys.stderr)
        sys.exit(1)
