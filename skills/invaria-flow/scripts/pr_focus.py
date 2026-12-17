"""Project source-backed entry paths and a focused view from a completed PR comparison."""
from collections import defaultdict, deque


def attach_entry_paths(review, before, after, entries=(), limit=3):
    """Trace changed functions to actual declarations or explicit user selections.

    Work on each revision separately. No inferred graph root, candidate edge or
    cross-version ID pairing is used as evidence of a reachable user entry.
    """
    selected = set(entries)
    for side, data in (("after", after), ("before", before)):
        changed = [r for r in review["direct"] if r.get(side)
                   and not r["test"] and r.get("mapping") != "uncertain"]
        if not changed:
            continue
        functions = {f["id"]: f for f in data["functions"] if not f.get("test")}
        sources = {}
        for fid, fn in functions.items():
            declarations = [d for d in fn.get("declarations", ())
                            if not d.get("testOnly") and d.get("confidence") == "declaration"]
            if declarations or fid in selected:
                sources[fid] = declarations
        if not sources:
            continue

        # Build the reverse index only for the subgraph reachable from these
        # sources. Most changes in large repositories fall outside that graph.
        incoming = defaultdict(list)
        seen = set(sources)
        queue = deque(sources)
        while queue:
            caller = queue.popleft()
            for call in functions[caller]["calls"]:
                target = call.get("target")
                if (target not in functions or call.get("outside") or call.get("candidates")
                        or call.get("confidence") == "candidate"):
                    continue
                incoming[target].append((caller, call))
                if target not in seen:
                    seen.add(target)
                    queue.append(target)

        for row in changed:
            destination = row[side]["id"]
            if destination not in seen:
                continue
            queue = deque([destination])
            forward = {destination: None}
            count = 0
            while queue:
                fid = queue.popleft()
                if fid in sources:
                    count += 1
                    if count <= limit:
                        fn = functions[fid]
                        path = dict(side=side, entry=fid, file=fn["file"], line=fn["line"],
                                    symbol=fn["symbol"], basis="declared" if sources[fid] else "selected",
                                    hops=[])
                        if sources[fid]:
                            path["declarations"] = sources[fid]
                        cursor = fid
                        while cursor != destination:
                            call = forward[cursor]
                            edge = dict(function=cursor, target=call["target"],
                                        file=functions[cursor]["file"], line=call["line"])
                            if call.get("condition"):
                                edge["condition"] = call["condition"]
                            path["hops"].append(edge)
                            cursor = call["target"]
                        row.setdefault("entryPaths", []).append(path)
                    if count == len(sources):
                        break
                for caller, call in incoming.get(fid, ()):
                    if caller not in forward:
                        forward[caller] = call
                        queue.append(caller)
            if count > limit:
                row.setdefault("entryPathsOmitted", {})[side] = count - limit


def _evidence_ids(issue):
    for point in (issue, *issue.get("related", ()), issue.get("handling") or {}):
        for key in ("function", "target", "id"):
            if point.get(key):
                yield point[key]


def focus(data, review, side, entries=()):
    """Keep the changed definitions, one call hop and independently reported evidence.

    Work from the full call graph. Newly retained neighbours must not pull in their
    whole transitive closure. In particular, omitted callees are still resolved.
    """
    functions = {f["id"]: f for f in data["functions"]}
    changed = {row[side]["id"] for row in review["direct"] if row.get(side)}
    keep = set(entries) | changed
    files = {row.get("oldFile" if side == "before" else "file") for row in review["files"]}
    for row in review["direct"]:
        for path in row.get("entryPaths", ()):
            if path["side"] == side:
                keep.add(path["entry"])
                keep.update(edge["target"] for edge in path["hops"])
        for key in ("upstream", "downstream", "assertions"):
            keep.update(item["id"] for item in row[key] if item["side"] == side)
    for item in review["candidates"]:
        if item["side"] == side:
            keep.update([item["id"], item["via"]])
    for group in review["findings"].values():
        for issue in group:
            if issue.get("side") == side:
                keep.update(_evidence_ids(issue))
            handling = issue.get("handling")
            if handling and handling.get("side") == side:
                keep.add(handling["id"])

    by_file = defaultdict(list)
    for fid, fn in functions.items():
        by_file[fn["file"]].append(fn)
        if fn.get("observations"):
            keep.add(fid)
        for call in fn["calls"]:
            target = call.get("target")
            candidates = call.get("candidates", ())
            if fid in changed:
                if target:
                    keep.add(target)
                keep.update(candidates)
            if target in changed or not changed.isdisjoint(candidates):
                keep.add(fid)

    # Keep model evidence explicitly requested for the head. A model counterexample
    # has no implied base comparison and never enters pr.findings.introduced.
    for model in data.get("models", []):
        keep.update(model.get("functions", []))
        if model.get("function"):
            keep.add(model["function"])
    findings = [item for item in data["findings"] if item["function"] in keep
                or not changed.isdisjoint(_evidence_ids(item))]
    for issue in findings:
        keep.update(_evidence_ids(issue))
        for loc in issue.get("related", []):
            if not loc.get("function"):
                definitions = [f for f in by_file[loc["file"]] if f["line"] <= loc["line"] <= f["end"]]
                if definitions:
                    keep.add(min(definitions, key=lambda f: f["end"] - f["line"])["id"])

    shown = []
    outside_calls = outside_candidates = 0
    for fid, fn in functions.items():
        if fid not in keep:
            continue
        files.add(fn["file"])
        calls = []
        for item in fn["calls"]:
            call = item.copy()
            target = item.get("target")
            if target and target not in keep:
                declaration = functions[target]
                call.update(outside=True, targetSymbol=declaration["symbol"],
                            targetFile=declaration["file"], targetLine=declaration["line"])
                outside_calls += 1
            missing = [key for key in item.get("candidates", []) if key not in keep]
            if missing:
                call["outsideCandidates"] = missing
                outside_candidates += len(missing)
            calls.append(call)
        shown.append(dict(fn, calls=calls))
    diagnostics = [row for row in data["diagnostics"] if row.get("file") in files]
    scope = dict(functions=len(functions), keptFunctions=len(shown),
                 findings=len(data["findings"]), keptFindings=len(findings),
                 proven=sum(f.get("confidence") == "proven" for f in data["findings"]),
                 diagnostics=len(data["diagnostics"]), keptDiagnostics=len(diagnostics),
                 outsideCalls=outside_calls, outsideCandidates=outside_candidates)
    result = dict(data, functions=shown, findings=findings, diagnostics=diagnostics)
    if fields := result.pop("graphqlFields", None):
        # A class-level declaration can change without a single changed function.
        # Keep the source anchor, never promote its handler to a direct PR edit.
        edited = defaultdict(set)
        before = side == "before"
        for file in review["files"]:
            path = file["oldFile" if before else "file"]
            for hunk in file["hunks"]:
                start = hunk["oldLine" if before else "line"]
                count = hunk["oldCount" if before else "count"]
                edited[path].update(range(start, start + count))
        for row in fields:
            target = row["target"]
            # Shared schema, import and wrapper evidence must not implicate every field.
            sites = [row, *(s for s in row["evidence"] if s["kind"] in ("field", "public-name", "resolver-argument"))]
            if target not in changed and not any(s["line"] in edited.get(s["file"], ()) for s in sites):
                continue
            if target and target not in keep:
                row = dict(row, outside=True)
            result.setdefault("graphqlFields", []).append(row)
    return result, scope


def focus_labels(names, functions, graphql_fields=()):
    """Preserve hashes made from complete dependencies, including hidden targets."""
    ids = {f["id"] for f in functions}
    files = {f["file"] for f in functions} | {row["file"] for row in graphql_fields}
    result = dict(names)
    for key in ("functions", "modules", "steps"):
        if key in names:
            keep = files if key == "modules" else ids
            result[key] = {k: row for k, row in names[key].items() if k in keep}
    return result
