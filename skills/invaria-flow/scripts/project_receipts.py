"""Bind external observations to exact declarations in an analyzed Git snapshot."""
from collections import defaultdict
from fnmatch import fnmatchcase
from glob import escape
from pathlib import Path
from tempfile import TemporaryDirectory

from check_graph import check_operations, require, string
from project_map import assemble, attach_receipts, operation_sites
from scan import scan
from source_snapshot import MAX_FILE, MAX_TREE, canonical, digest, git, kind


def _verify_operations(root, graphs):
    """Use the same declaration and guard checks as the standalone project map."""
    ops = {(op["file"], op["symbol"], op["line"]): op
           for graph in graphs.values() for op in graph.get("operations", {}).values()}
    if not ops:
        return {}
    with TemporaryDirectory(prefix="invaria-observations-") as folder:
        index = Path(folder)
        files = sorted({escape(key[0]) for key in ops})
        scan(root, index, include=files, jobs=1)
        check_operations(ops, index)
        return operation_sites(graphs, index)


def _sources(root, data, head, repo, pin, files):
    """Include only referenced Git objects. A schema or other non-code file can be an anchor."""
    require(pin == head.commit, "Project revision does not match analyzed Git snapshot")
    hashes, total = {}, 0
    for name in sorted(files):
        if kind(name):
            require(name in head.hashes, "Observation source is outside analysis: " + name)
            raw = (head.root / name).read_bytes()
            require(data["sources"].get(name) == head.hashes[name] == digest(raw),
                    "Observation source changed: " + name)
        else:
            scope = data["scope"]
            require((not scope["include"] or any(fnmatchcase(name, p) for p in scope["include"]))
                    and not any(fnmatchcase(name, p) for p in scope["exclude"]),
                    "Observation reference is excluded: " + name)
            tree = git(repo, "ls-tree", "-z", "-l", "--full-tree", pin, "--", name)
            info, _, path = tree.partition(b"\t")
            require(path == name.encode() + b"\0", "Missing observation source: " + name)
            mode, typ, oid, size = info.split()
            require(mode in (b"100644", b"100755") and typ == b"blob" and int(size) <= MAX_FILE,
                    "Expected a regular, size-limited observation source: " + name)
            raw = git(repo, "cat-file", "blob", oid.decode())
        total += len(raw)
        require(total <= MAX_TREE, "Observation sources exceed snapshot size limit")
        target = root / name
        target.parent.mkdir(exist_ok=True, parents=True)
        with target.open("xb") as output:
            output.write(raw)
        hashes[name] = digest(raw)
    return hashes


def _inside(event, fn):
    return event["file"] == fn["file"] and fn["line"] <= event["line"] <= fn["end"]


def attach_observations(data, head, repo, spec, receipts):
    """External records are for reading only, never CFG edges, findings or test results."""
    require(data["mode"] == "git" and head.commit and data["pin"] == head.commit,
            "Observations require a pinned Git analysis. Supply --head or --base.")
    sources = {}
    with TemporaryDirectory(prefix="invaria-witnesses-") as folder:
        root = Path(folder)

        def stage(pin, files):
            sources.update(_sources(root, data, head, repo, pin, files))
            return dict(snapshot=pin, files=sources)

        bundle = assemble(spec, root, stage_sources=stage)
        project, graphs = bundle["project"], bundle["graphs"]
        attach_receipts(bundle, receipts)
        spans = _verify_operations(root, graphs)
    receipt_hash = bundle["report"]["receiptsSha256"]
    require(project.get("receiptsSha256") == receipt_hash, "Project must pin the receipt content hash")

    declarations = defaultdict(list)
    for fn in data["functions"]:
        declarations[fn["file"], fn["line"]].append(fn)

    def declaration(site):
        matches = declarations[site["file"], site["line"]]
        require(len(matches) == 1, f'Observation needs a unique declaration at {site["file"]}:{site["line"]}')
        return matches[0]

    features = {f["id"]: f for f in project["features"]}
    scenarios = {(key, row["id"]): row for key, graph in graphs.items()
                 for row in graph.get("scenarios", [])}
    steps = {(key, node["id"]): node for key, graph in graphs.items() for node in graph["nodes"]}
    pending = []
    for run in bundle["receipts"]["runs"]:
        key = run["feature"]
        fn = declaration(features[key]["entry"])
        require(any(_inside(e, fn) for e in run["trace"]), "No event in the declared entry: " + run["id"])
        trace = []
        for event in run["trace"]:
            step = steps[key, event["node"]]
            if "owner" in step:
                owner = graphs[key]["operations"][step["owner"]]
                end = spans[owner["file"], owner["symbol"], owner["line"]]
                require(_inside(event, dict(owner, end=end)), "Event outside its declared operation: " + run["id"])
            trace.append(dict(node=event["node"], label=step["label"], file=event["file"],
                              line=event["line"], event=event["event"]))
        title = scenarios[key, run["scenario"]].get("title")
        require(string(title), "Missing observed scenario title: " + run["id"])
        summary = {k: run[k] for k in ("id", "setup", "request", "response")}
        changes = [{k: row[k] for k in ("field", "before", "after")} for row in run["changes"]]
        pending.append((fn, dict(summary, title=title, changes=changes, trace=trace)))

    hashes = dict(project=digest(canonical(project)), flows=digest(canonical(graphs)), receipts=receipt_hash,
                  observationFiles=digest(canonical(sources)))
    data["inputHashes"].update(hashes)
    data["observationSource"] = dict(pin=head.commit, project=project["title"], scope=bundle["receipts"]["scope"],
                                     files=sources,
                                     projectSha256=hashes["project"], flowsSha256=hashes["flows"],
                                     receiptsSha256=receipt_hash)
    for fn, summary in pending:
        fn.setdefault("observations", []).append(summary)
