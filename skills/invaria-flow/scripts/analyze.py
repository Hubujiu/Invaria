"""Build or verify a local, source-bound Invaria atlas. No target project code is run."""
from __future__ import annotations

import argparse
from hashlib import file_digest
from io import BytesIO
import json
from pathlib import Path, PurePosixPath
import subprocess
import sys
import tempfile

from architecture import apply_labels, expect, label_template, project
from collect_facts import collect, excerpts
from flow_view import describe
from source_snapshot import canonical, digest, kind, safe_name, snapshot


HERE = Path(__file__).resolve().parent
TEMPLATE = HERE.parent / "templates" / "atlas.html"
SEGMENT_BYTES = 8 * 1024 * 1024


def read(path):
    if path is None:
        return None
    expect(path.is_file() and path.stat().st_size < 16*1024*1024, "Missing or oversized input: "+path.name)
    def unique(pairs):
        values = dict(pairs)
        expect(len(values) == len(pairs), "Duplicate JSON field: "+path.name)
        return values

    result = json.loads(path.read_text("utf-8-sig"), object_pairs_hook=unique)
    expect(isinstance(result, dict), "Expected JSON object: "+path.name)
    return result


def attach_models(data, head, args):
    if not args.model:
        return
    from formal import check_model, load_model
    ids = set()
    by_file = {}
    for fn in data["functions"]:
        by_file.setdefault(fn["file"], []).append(fn)

    def owner(location):
        matches = [f for f in by_file.get(location["file"], [])
                   if f["line"] <= location["line"] <= f["end"]]
        if not matches:
            return None
        width = min(f["end"] - f["line"] for f in matches)
        closest = [f for f in matches if f["end"] - f["line"] == width]
        return closest[0]["id"] if len(closest) == 1 else None

    for path in args.model:
        model = load_model(path)
        result = check_model(head.root, model, allowed_paths=set(head.hashes), everystate=args.everystate)
        result["functions"] = list(dict.fromkeys(fid for a in model["actions"] if (fid := owner(a))))
        expect(result["id"] not in ids, "Duplicate model: "+result["id"])
        ids.add(result["id"])
        data["models"].append(result)
        if result["status"] != "counterexample":
            continue
        last = result["trace"][-1]
        if not (fid := owner(last)):
            continue
        result["function"] = fid
        row = dict(file=last["file"], line=last["line"], function=fid,
                   kind="model-counterexample", value=result["invariant"]["title"], model=result["id"],
                   confidence="model", message=result["reason"], related=[])
        data["findings"].append(row)


def pr_points(pr, side):
    for row in pr["direct"]:
        loc = row.get(side)
        if loc:
            for line in loc["lines"]:
                yield loc["file"], line
    for gap in pr["unmapped"]:
        if gap["side"] == side and gap.get("line"):
            for line in range(gap["line"], gap["end"]+1):
                yield gap["file"], line


def review(repo, data, args, temp, policy):
    from pr_context import build_pr_context
    from pr_focus import attach_entry_paths, focus
    from pr_reading import attach_reading
    previous = snapshot(repo, temp / "base", args.base, args.include, args.exclude,
                        graphql_schema=data["scope"].get("graphqlSchema"))
    # The field browser refers to the head. A newly added contract need not exist at the base.
    before = collect(previous, args.engine, policy, python_roots=data["scope"].get("pythonRoots", ()),
                     graphql=False)
    selected = sorted(set(previous.hashes) | set(data["sources"])) if args.include or args.exclude else None
    result = build_pr_context(before, data, repo=repo, paths=selected)
    attach_entry_paths(result, before, data, args.entry)
    data["pr"] = result
    if getattr(args, "focus_pr", False):
        before, counts = focus(before, result, "before", args.entry)
        data["scope"]["focusPr"] = dict(beforeFunctions=counts["functions"],
                                        keptBeforeFunctions=counts["keptFunctions"],
                                        beforeDiagnostics=counts["diagnostics"])
    data["beforeSources"] = previous.hashes
    data["beforeEngines"] = before["engines"]
    if "coverage" in before["architecture"]:
        data["beforeCoverage"] = before["architecture"]["coverage"]
    data["beforeDiagnostics"] = before["diagnostics"]
    data["beforeSkipped"] = before["skipped"]
    data["beforeLinksSkipped"] = previous.omitted.get("link-or-submodule", 0)
    if not args.facts_only:
        data["beforeExcerpts"] = excerpts(previous, before, args.context, pr_points(result, "before"))
    # Requiring a matching adapter and scope avoids interpreting a lost parser as a verified repair.
    def engines(d):
        return {r["family"]: r["name"] for r in d["engines"]}
    old, new = engines(before), engines(data)
    if any(old[k] != new[k] for k in old.keys() & new.keys()) or data["skipped"] or before["skipped"]:
        result["gaps"].append("两版解析范围或引擎不一致，新增与消失的问题需要重新核实。")
        for tag in ("resolved", "introduced"):
            result["findings"]["uncertain"].extend(result["findings"][tag])
            result["findings"][tag].clear()
            result["summary"][tag] = 0
        result["summary"]["uncertain"] = len(result["findings"]["uncertain"])
    attach_reading(data)


def build(args, temp):
    focused = getattr(args, "focus_pr", False)
    expect(not focused or args.base, "--focus-pr requires --base")
    python_roots = set()
    for value in getattr(args, "python_root", ()):
        root = PurePosixPath(value).as_posix()
        expect(value and safe_name(root), "--python-root requires a repository-relative directory")
        python_roots.add(root)
    python_roots = sorted(python_roots)
    repo = args.repo.resolve(strict=True)
    revision = args.head or ("HEAD" if args.base else None)
    contracts = getattr(args, "graphql_schema", ())
    expect(len(contracts) <= 1, "--graphql-schema accepts one contract")
    head = snapshot(repo, temp/"head", revision, args.include, args.exclude,
                    graphql_schema=contracts[0] if contracts else None)
    expect(not contracts or head.graphql_schema, "--graphql-schema file missing, linked or outside the selected scope")
    expect(head.hashes or args.base, "No supported files in scope")
    policy, labels = read(args.policy), read(args.labels)
    data = collect(head, args.engine, policy, python_roots=python_roots)
    data["inputHashes"] = {key: digest(canonical(doc)) for key, doc in (("policy", policy), ("labels", labels))
                           if doc is not None}
    data.update(title=args.title or repo.name, mode="git" if revision else "workspace", models=[],
                scope=dict(include=args.include, exclude=args.exclude, context=args.context, engine=args.engine,
                           linksSkipped=head.omitted.get("link-or-submodule", 0)), policy=policy)
    if python_roots:
        data["scope"]["pythonRoots"] = python_roots
    if head.graphql_schema:
        data["scope"]["graphqlSchema"] = head.graphql_schema
    if args.base:
        review(repo, data, args, temp, policy)
    for root in python_roots:
        expect(any(name.startswith(root + "/") and kind(name) == "python"
                   for side in ("sources", "beforeSources") for name in data.get(side, ())),
               "No selected Python sources under --python-root " + root)
    attach_models(data, head, args)
    for model in data["models"]:
        data["inputHashes"]["model:"+model["id"]] = model["modelSha256"]
    if getattr(args, "observations", None):
        # Resolve and validate owners against all declarations. A focused view
        # must not hide ambiguities or lose explicitly requested observations.
        from project_receipts import attach_observations
        attach_observations(data, head, repo, *args.observations)
    if focused:
        from pr_focus import focus, focus_labels
        # Validate every supplied translation against complete dependencies first.
        graph = {fn["id"]: fn for fn in data["functions"]}
        names = label_template(graph, data["sources"], data.get("graphqlFields", ()))
        apply_labels(names, labels, graph)
        del graph
        data, counts = focus(data, data["pr"], "after", args.entry)
        data["scope"]["focusPr"].update(counts)
        names = focus_labels(names, data["functions"], data.get("graphqlFields", ()))
        project(data, entries=args.entry, names=names)
    else:
        names = project(data, labels, args.entry)
    describe(data, labels)
    if not args.facts_only:
        locations = list(pr_points(data["pr"], "after")) if args.base else []
        locations.extend((step["file"], step["line"]) for m in data["models"] for step in m["trace"])
        locations.extend((step["file"], step["line"]) for fn in data["functions"]
                         for observation in fn.get("observations", ()) for step in observation.get("trace", ())
                         if step.get("file") in data["sources"] and step.get("line"))
        locations.extend((c["targetFile"], c["targetLine"]) for fn in data["functions"]
                         for c in fn["calls"] if c.get("outside"))
        data["excerpts"] = excerpts(head, data, args.context, locations)
    proof = [item for item in data["findings"] if item["confidence"] == "proven"]
    summary = dict(pin=head.pin, files=len(head.hashes), functions=len(data["functions"]), modules=len(data["modules"]),
                   entries=len(data["entries"]), entrySummary=data["entrySummary"],
                   engines=data["engines"], skipped=len(data["skipped"]),
                   findings=len(data["findings"]), proven=len(proof), diagnostics=len(data["diagnostics"]),
                   models={m["id"]: m["status"] for m in data["models"]})
    if args.base:
        summary["pr"] = data["pr"]["summary"]
    for key, coverage in (("coverage", data["architecture"].get("coverage")),
                          ("beforeCoverage", data.get("beforeCoverage"))):
        if coverage is not None:
            summary[key] = dict(coverage, unchecked=len(coverage["unchecked"]))
    if focused:
        summary["focusPr"] = data["scope"]["focusPr"]
    return data, names, summary


def payload(data, *, newline=False):
    """Emit canonical JSON one declaration or file at a time, avoiding a full Unicode copy."""
    out = BytesIO()
    out.write(b"{")
    for index, name in enumerate(sorted(data)):
        if index:
            out.write(b",")
        out.write(canonical(name) + b":")
        value = data[name]
        if isinstance(value, list) and len(value) > 64:
            out.write(b"[")
            for i, row in enumerate(value):
                if i:
                    out.write(b",")
                out.write(canonical(row))
            out.write(b"]")
        elif isinstance(value, dict) and len(value) > 64 and all(isinstance(k, str) for k in value):
            out.write(b"{")
            for i, key in enumerate(sorted(value)):
                if i:
                    out.write(b",")
                out.write(canonical(key) + b":")
                out.write(canonical(value[key]))
            out.write(b"}")
        else:
            out.write(canonical(value))
    out.write(b"}")
    if newline:
        out.write(b"\n")
    return out.getvalue()


def segmented(data, size):
    """Use the canonical UTF-8 payload size, excluding the file's trailing LF."""
    return data.get("schema") == "invaria-analysis/1" and size >= SEGMENT_BYTES


def _html(raw, data):
    template = TEMPLATE.read_text("utf8").encode()
    marker = b"/*PROJECT_DATA*/"
    expect(template.count(marker) == 1, "Missing atlas payload marker")
    if segmented(data, len(raw)):
        from atlas_segments import render as render_segments
        return render_segments(template, data)
    return template.replace(marker, bytes(raw).replace(b"<", b"\\u003c"))


def render(data):
    return _html(payload(data), data)


def bundle(data, names, summary, facts_only):
    # Retain the exact JSON file bytes. A large HTML view uses the existing
    # declarations directly and never parses a second copy of that document.
    document = payload(data, newline=True)
    result = {"labels.template.json": canonical(names)+b"\n", "analysis.json": document}
    if not facts_only:
        result["index.html"] = _html(memoryview(document)[:-1], data)
    tools = [p for p in HERE.iterdir() if p.suffix in (".py", ".mjs", ".go") and p.name.startswith(
        ("analyze.", "architecture.", "collect_facts.", "flow_view.", "facts_", "formal", "source_snapshot.", "pr_context.",
         "pr_focus.", "pr_reading.", "project_receipts.", "project_map.", "check_graph.",
         "java_index.", "lookup.", "scan.", "schema_index.", "python_index.", "syntax_tree."))]
    # A PR may delete the last file in a grammar. Its base still used the lock.
    if any("tree-sitter" in engine.get("versions", {})
           for side in ("engines", "beforeEngines") for engine in data.get(side, ())):
        tools.append(HERE.parent / "requirements-universal.txt")
    if not facts_only:
        tools.append(TEMPLATE)
        if segmented(data, len(document)-1):
            tools.extend((HERE/"atlas_segments.py", TEMPLATE.with_name("atlas-segments.js")))
    manifest = dict(schema="invaria-build/1", snapshot=data["snapshot"], summary=summary,
                    inputHashes=data.get("inputHashes", {}),
                    inputs=data["sources"], artifacts={name: digest(value) for name, value in result.items()},
                    tools={p.name: digest(p.read_bytes().replace(b"\r\n", b"\n")) for p in tools})
    if "pr" in data:
        manifest.update(base=data["pr"]["base"], beforeSnapshot=digest(canonical(data["beforeSources"])))
    result["manifest.json"] = canonical(manifest)+b"\n"
    return result


def check_output(folder, result):
    if not folder.is_dir() or folder.is_symlink():
        raise ValueError("Not a build directory")
    def matches(path, raw):
        if path.is_symlink() or not path.is_file() or path.stat().st_size != len(raw):
            return False
        with path.open("rb") as source:
            return file_digest(source, "sha256").hexdigest() == digest(raw)

    changed = [name for name, raw in result.items() if not matches(folder/name, raw)]
    if "index.html" not in result and ((folder/"index.html").exists() or (folder/"index.html").is_symlink()):
        changed.append("index.html")
    if changed:
        details = ""
        if "manifest.json" in changed and (folder/"manifest.json").is_file() and not (folder/"manifest.json").is_symlink():
            try:
                old = read(folder/"manifest.json")
            except ValueError:
                old = {}
            fresh = json.loads(result["manifest.json"])
            for k in ("inputs", "inputHashes", "tools"):
                known = old.get(k) if isinstance(old.get(k), dict) else {}
                items = [p for p in sorted(set(known) | set(fresh[k])) if known.get(p) != fresh[k].get(p)]
                if items:
                    details += " "+k+" ["+", ".join(items[:8])+"]"
        raise ValueError("Stale or modified output: "+", ".join(changed)+details)


def publish(folder, result):
    if folder.exists() or folder.is_symlink():
        raise ValueError("Output exists. Use --verify or choose a new directory.")
    folder.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=folder.parent, prefix=".invaria-") as scratch:
        target = Path(scratch)/"new"
        target.mkdir()
        for name, raw in result.items():
            (target/name).write_bytes(raw)
        target.rename(folder)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("repo", type=Path)
    out = ap.add_mutually_exclusive_group(required=True)
    out.add_argument("--out", type=Path, help="Create a new artifact directory.")
    out.add_argument("--verify", type=Path, help="Rebuild from source and compare without writing.")
    ap.add_argument("--head", help="Analyze this Git commit instead of local files.")
    ap.add_argument("--base", help="Compare with this Git revision. Defaults the head to HEAD.")
    ap.add_argument("--focus-pr", action="store_true",
                    help="Compare the full selected scope, then show direct changes and their evidence only.")
    ap.add_argument("--engine", choices=("auto", "native", "universal"), default="auto")
    ap.add_argument("--title")
    ap.add_argument("--policy", type=Path)
    ap.add_argument("--labels", type=Path)
    ap.add_argument("--entry", action="append", default=[], help="Select an exact function ID for the overview.")
    ap.add_argument("--model", type=Path, action="append", default=[])
    ap.add_argument("--observations", type=Path, nargs=2, metavar=("PROJECT", "RECEIPTS"),
                    help="Attach verified semantic graph observations at a pinned Git revision.")
    ap.add_argument("--everystate", type=Path, help="Optional trusted model checker path.")
    ap.add_argument("--include", action="append", default=[])
    ap.add_argument("--exclude", action="append", default=[])
    ap.add_argument("--python-root", action="append", default=[], metavar="DIRECTORY",
                    help="Additional repository-relative Python import root. Repeat for multiple roots.")
    ap.add_argument("--graphql-schema", action="append", default=[], metavar="FILE",
                    help="Read one repository-relative GraphQL SDL contract separately from code bindings.")
    ap.add_argument("--context", type=int, choices=range(9), default=0)
    ap.add_argument("--facts-only", action="store_true", help="Skip HTML and head source excerpts.")
    ap.add_argument("--strict", action="store_true",
                    help="Fail on parser omissions, diagnostics and unchecked cross-layer calls.")
    ap.add_argument("--fail-on", choices=("new", "all"), help="Block on supported static findings or model counterexamples.")
    args = ap.parse_args()
    if args.fail_on == "new" and not args.base:
        ap.error("--fail-on new requires --base")
    if args.focus_pr and not args.base:
        ap.error("--focus-pr requires --base")
    if args.everystate and not args.model:
        ap.error("--everystate requires --model")
    with tempfile.TemporaryDirectory(prefix="invaria-analysis-") as t:
        data, names, summary = build(args, Path(t))
        result = bundle(data, names, summary, args.facts_only)
        if args.verify:
            check_output(args.verify, result)
            summary["verified"] = True
        else:
            publish(args.out, result)
    print(json.dumps(summary, ensure_ascii=False))
    # Display filters must not weaken the configured gate on the selected source scope.
    full = summary.get("focusPr", summary)
    if args.strict and (summary["skipped"] or full["diagnostics"] or full.get("beforeDiagnostics")
                        or data.get("beforeDiagnostics")
                        or summary.get("coverage", {}).get("unchecked")
                        or summary.get("beforeCoverage", {}).get("unchecked")
                        or data.get("beforeSkipped") or data["scope"]["linksSkipped"] or data.get("beforeLinksSkipped")
                        or "inconclusive" in summary["models"].values()):
        return 3
    if args.fail_on:
        if args.fail_on == "all" and (full["proven"] or "counterexample" in summary["models"].values()):
            return 4
        if args.fail_on == "new" and any(f.get("confidence") == "proven"
                                         for f in data["pr"]["findings"]["introduced"]):
            return 4
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, ImportError, KeyError, AttributeError, TypeError, RuntimeError,
            subprocess.SubprocessError) as e:
        sys.exit("Invaria analysis failed: "+str(e))
