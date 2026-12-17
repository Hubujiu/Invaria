"""Validate a reviewed feature/module map and render an offline project overview.

The caller supplies business meaning. Only explicitly referenced local files are read.
No repository code, build, hook or third-party renderer is run.
"""
import argparse
import json
from pathlib import Path
import subprocess
import sys

from check_graph import (ID, PIN, check_operation_sites, check_operations,
                         read_references, require, source_ref, string, unique, validate)
from lookup import fullname
from scan import records
from source_snapshot import canonical, digest, git, safe_name


def unique_fields(pairs):
    data = dict(pairs)
    require(len(pairs) == len(data), "Duplicate JSON field")
    return data


def read(path):
    require(path.is_file() and path.stat().st_size <= 8 * 1024 * 1024, "Missing or oversized input: " + path.name)
    return json.loads(path.read_text("utf-8-sig"), object_pairs_hook=unique_fields)


def identifiers(seq, label):
    result = unique(seq, label)
    require(result and all(string(row.get("title")) for row in result.values()), "Missing " + label + " title")
    return result


def attach_receipts(data, path):
    """Link opt-in evidence without interpreting or executing its originating tests."""
    doc = read(path)
    require(doc.get("schema") == "invaria-receipts/1" and doc["pin"] == data["project"]["pin"]
            and string(doc.get("scope")), "Invalid receipt scope or revision")
    available = unique(doc["runs"], "receipt")
    require(available, "Empty receipt set")
    scenarios = {(fid, s["id"]): s for fid, graph in data["graphs"].items() for s in graph.get("scenarios", [])}
    modules = {m["id"]: m["files"] for m in data["project"]["modules"]}
    roles = {f["id"]: f["roles"] for f in data["project"]["features"]}
    for key, row in available.items():
        fid, sid = row["feature"], row["scenario"]
        run = scenarios.get((fid, sid))
        require(run and run.get("proof") == key, "Receipt does not match scenario: " + key)
        require(all(string(row.get(k)) for k in ("setup", "request", "response")), "Missing observations: " + key)
        require(isinstance(row["changes"], list) and all(
            all(string(x.get(k)) for k in ("field", "before", "after")) for x in row["changes"])
            and len({x["field"] for x in row["changes"]}) == len(row["changes"]),
            "Invalid state comparison: " + key)
        require(isinstance(row["trace"], list) and [item["node"] for item in row["trace"]] == run["walk"],
                "Trace does not match walk: " + key)
        nodes = {n["id"]: n for n in data["graphs"][fid]["nodes"]}
        for event in row["trace"]:
            source_ref(event, snippet=False)
            step = event["node"]
            require(string(event["event"]) and anchored(event, nodes[step]["refs"]) and any(
                event["file"] in modules[r["module"]] and step in r.get("nodes", []) for r in roles[fid]),
                f"Unanchored trace event: {key}/{step}")
    fingerprint = digest(canonical(doc))
    require(data["project"].get("receiptsSha256", fingerprint) == fingerprint, "Receipt content changed")
    data["receipts"] = doc
    data["report"]["receipts"] = len(available)
    data["report"]["receiptsSha256"] = fingerprint


def read_flow(spec, feature, pin):
    fid = feature["id"]
    require(feature["flow"] == fid + ".flow.json", "Use one sibling <id>.flow.json per feature")
    path = spec.parent.resolve() / feature["flow"]
    require(path.is_file() and path.resolve() == path, "Missing or linked flow " + fid)
    graph = read(path)
    require(graph["id"] == fid and graph["pin"] == pin, "Mismatched feature or revision " + fid)
    return graph


def anchored(item, refs):
    return any((r["file"], r["line"]) == (item["file"], item["line"]) for r in refs)


def feature_refs(feature, modules, graph):
    """A first-pass overview can cite lines directly. A drill-down must place each step."""
    fid, entry = feature["id"], feature["entry"]
    require(string(feature.get("actor")) and string(feature.get("summary")), "Missing actor or purpose " + fid)
    boundary = feature.get("boundary")
    if boundary is not None:
        require(string(boundary.get("summary")) and boundary.get("refs"), "Unanchored boundary " + fid)
    refs = [entry, *feature.get("tests", []), *(boundary or {}).get("refs", [])]
    nodes = {n["id"]: n for n in graph.get("nodes", [])}
    roles, covered = set(), set()
    for role in feature["roles"]:
        mid = role["module"]
        require(mid in modules and mid not in roles and string(role.get("label")), "Invalid module role " + fid)
        require(role["mode"] in ("entry", "action", "conditional", "trigger"), "Invalid role type " + fid)
        ids, direct = role.get("nodes", []), role.get("refs", [])
        require(isinstance(ids, list) and len(set(ids)) == len(ids) and isinstance(direct, list)
                and (ids or direct), "Missing or duplicate role evidence " + fid)
        roles.add(mid)
        files = modules[mid]["files"]
        for nid in ids:
            require(nid in nodes and any(r["file"] in files for r in nodes[nid]["refs"]),
                    f"No source anchor for {fid}/{nid} in {mid}")
            covered.add(nid)
        for ref in direct:
            require(ref["file"] in files, f"No source anchor for {fid} in {mid}")
            refs.append(ref)
    require(set(nodes) == covered, "Unmapped steps in " + fid + ": " + str(sorted(set(nodes)-covered)))
    starts = [r for r in feature["roles"] if r["mode"] == "entry"]
    require(len(starts) == 1 and entry["file"] in modules[starts[0]["module"]]["files"],
            "The declared entry must belong to its entry module: " + fid)
    if graph:
        start = nodes[graph["start"]]
        candidates = list(start["refs"])
        if "owner" in start:
            candidates.append(graph["operations"][start["owner"]])
    else:
        candidates = starts[0]["refs"]
    require(anchored(entry, candidates), "Entry is absent from starting evidence: " + fid)
    for ref in refs:
        source_ref(ref)
    return refs


def check_relation(edge, features, graphs):
    src, dst = edge["source"], edge["target"]
    require(src in features and dst in features and src != dst and string(edge.get("when")), "Unknown relation")
    source_ref(edge["ref"])
    if src in graphs:
        candidates = [ref for n in graphs[src]["nodes"] if n["id"] == edge["node"] for ref in n["refs"]]
    else:
        require("node" not in edge, "Trigger step requires a flow")
        candidates = [ref for role in features[src]["roles"] for ref in role.get("refs", [])]
    require(anchored(edge["ref"], candidates), "Missing trigger call site " + src)
    # A direct call can share one site. A separate consumer needs its own explicit source anchor.
    site = edge.get("targetRef", edge["ref"])
    source_ref(site)
    targets = [features[dst]["entry"]]
    targets.extend(ref for role in features[dst]["roles"] for ref in role.get("refs", []))
    if dst in graphs:
        graph = graphs[dst]
        targets.extend(ref for n in graph["nodes"] if n["id"] == graph["start"] for ref in n["refs"])
    require(anchored(site, targets), "Missing receiving site " + dst)
    return [edge["ref"], site]


def operation_sites(graphs, index):
    """Require an anchor in the declared method, not just a same-file name."""
    spans = {}
    if index:
        wanted = {o["file"] for g in graphs.values() for o in g.get("operations", {}).values()}
        for row in records(index):
            if row["path"] in wanted:
                for method in row["methods"]:
                    spans[(row["path"], fullname(row, method), method["line"])] = method["end"]
    for graph in graphs.values():
        check_operation_sites(graph, spans if index else None)
    return spans


def assemble(spec, repo, index=None, context=0, *, stage_sources=None):
    doc = read(spec)
    require(doc.get("schema") == "invaria-project/1" and ID.fullmatch(doc["id"]) and PIN.fullmatch(doc["pin"]),
            "Unknown project or incomplete pin")
    require(string(doc.get("title")) and string(doc.get("summary")), "Missing project purpose")
    modules = identifiers(doc["modules"], "module")
    features = identifiers(doc["features"], "feature")
    refs, operations, graphs, reports, files = [], {}, {}, {}, set()
    proofs = set()
    for mid, module in modules.items():
        require(isinstance(module.get("files"), list) and module["files"] and string(module.get("summary")),
                "Incomplete module " + mid)
        for name in module["files"]:
            source_ref(dict(file=name, line=1), snippet=False)
            require(safe_name(name) and name not in files, "Unsafe path or ambiguous module for " + name)
            files.add(name)
    for fid, feature in features.items():
        if "flow" in feature:
            graph = graphs[fid] = read_flow(spec, feature, doc["pin"])
            anchors, reports[fid] = validate(graph)
            # Preserve the original project report schema for offline readers.
            for extra in ("context", "files"):
                reports[fid].pop(extra, None)
            refs.extend(anchors)
            for run in graph.get("scenarios", []):
                if "proof" in run:
                    require(run["proof"] not in proofs, "Repeated receipt reference: " + run["proof"])
                    proofs.add(run["proof"])
            for op in graph.get("operations", {}).values():
                key = (op["file"], op["symbol"], op["line"])
                require(operations.setdefault(key, op) == op, "Inconsistent operation " + op["symbol"])
        refs.extend(feature_refs(feature, modules, graphs.get(fid, {})))
    for edge in doc.get("relations", []):
        refs.extend(check_relation(edge, features, graphs))
    require(all(safe_name(ref["file"]) for ref in refs), "Unsafe source reference")
    manifest = read(index / "manifest.json") if index else None
    if stage_sources is not None:
        # The analyzer reads pinned Git blobs into a private directory without .git.
        # Its snapshot is supplied in memory, never loaded from a business document.
        manifest = stage_sources(doc["pin"], {r["file"] for r in refs})
    if index:
        check_operations(operations, index)
    if operations:
        operation_sites(graphs, index)
    excerpts = {}
    kind = read_references(repo, refs, doc["pin"], manifest, excerpts=excerpts, context=context)
    report = dict(source=kind, modules=len(modules), features=len(features), links=sum(len(f["roles"]) for f in features.values()),
                  relations=len(doc.get("relations", [])), flows=reports, operations=len(operations) if index else "unchecked",
                  overviewOnly=sorted(set(features)-set(graphs)), unusedFiles=sorted(files-set(excerpts)),
                  claims="Source anchors and declared roles only. Feature completeness and runtime behavior need review.")
    return dict(project=doc, graphs=graphs, excerpts=excerpts, report=report)


def changes(repo, data):
    doc = data["project"]
    require(data["report"]["source"] == "git" and PIN.fullmatch(doc.get("base", "")),
            "Changes require two complete Git commits")
    # Explicit opt-in. Only export diffs of referenced files from the supplied commits.
    require(doc["base"] != doc["pin"] and git(repo, "cat-file", "-t", doc["base"]).strip() == b"commit",
            "The baseline must be a different Git commit")
    out = git(repo, "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color",
              "--src-prefix=a/", "--dst-prefix=b/", "--no-renames", "--abbrev=10", "--diff-algorithm=myers",
              "--unified=2", doc["base"], doc["pin"], "--", *sorted(data["excerpts"]))
    require(len(out) <= 2 * 1024 * 1024, "Diff too large for this overview")
    return out.decode("utf-8")


def render(data):
    template = (Path(__file__).resolve().parent.parent / "templates/project-map.html").read_text("utf8")
    raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    return template.replace("/*PROJECT_DATA*/", raw)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("spec", type=Path)
    ap.add_argument("--repo", required=True, type=Path)
    ap.add_argument("--index", type=Path)
    output = ap.add_mutually_exclusive_group()
    output.add_argument("--html", type=Path)
    output.add_argument("--verify-html", type=Path, help="Rebuild in memory and reject a stale or modified HTML file.")
    ap.add_argument("--receipts", type=Path, help="Attach same-version run observations, with ordered step anchors.")
    ap.add_argument("--context", type=int, choices=range(0, 9), default=0,
                    help="How many nearby source lines to include on either side of each anchor.")
    ap.add_argument("--changes", action="store_true", help="Include the referenced files' Git diff from base to pin.")
    args = ap.parse_args()
    result = assemble(args.spec, args.repo, args.index, args.context)
    if args.receipts:
        attach_receipts(result, args.receipts)
    if args.changes:
        result["diff"] = changes(args.repo, result)
    if args.verify_html:
        require(not args.verify_html.is_symlink() and args.verify_html.read_bytes() == render(result).encode(),
                "Stale or modified HTML")
        result["report"]["verified"] = True
    elif args.html:
        html = render(result)
        with args.html.open("x", encoding="utf8", newline="\n") as out:
            out.write(html)
    print(json.dumps(result["report"], ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, TypeError, LookupError, AttributeError, OSError, RecursionError, subprocess.SubprocessError) as e:
        sys.exit(f"Project map failed: {e}")
