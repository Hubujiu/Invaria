"""Adapter dispatch, source-range validation and reproducible evidence projection."""
from collections import Counter, defaultdict
from importlib import import_module
from pathlib import PurePosixPath
import re

from architecture import expect, text, audit
from source_snapshot import canonical, digest, kind


NATIVE = {"python": "facts_python", "web": "facts_web", "go": "facts_go", "java": "facts_java"}
OPERATIONS = ("query", "mutation", "subscription")


def test_scope(fn):
    """Test-only helper methods must not hide application entry points."""
    path = PurePosixPath(fn["file"])
    if fn.get("test"):
        return "declaration"
    if {"tests", "test", "__tests__"}.intersection(path.parts[:-1]):
        return "test-directory"
    if path.suffix == ".py" and (path.stem.startswith("test_") or path.stem.endswith("_test")
                                  or path.stem in ("tests", "conftest")):
        return "test-file"
    if (path.name.endswith("_test.go") or re.search(r"\.(test|spec)\.[cm]?[jt]sx?$", path.name)
            or path.suffix in (".java", ".cs") and path.stem.endswith(("Test", "Tests"))):
        return "test-file"
    return None


def adapter(snapshot, paths, family, mode, python_roots=()):
    native = NATIVE.get(family)
    options = {}
    if family == "python" and python_roots:
        expect(mode in ("auto", "native"), "--python-root requires the native Python adapter")
        mode, options = "native", dict(python_roots=python_roots)
    if mode == "native" and not native:
        raise RuntimeError("No native parser: "+family)
    order = [native] if mode == "native" else ["facts_universal"]
    # Both Java projections use the same grammar. Retrying the declaration
    # adapter cannot restore a missing parser and would change the call contract.
    if mode == "auto" and native and family != "java":
        order = [native, "facts_universal"]
    errors = []
    for module in order:
        try:
            analyzer = import_module(module)
            result = analyzer.analyze(snapshot.root, paths, **options)
            return result, errors
        except (ImportError, RuntimeError) as e:
            if mode != "auto":
                raise
            errors.append(str(e))
    return None, errors


def graphql_fields(snapshot, data, paths, python_roots):
    """Index field declarations separately from HTTP registrations and actual calls."""
    fields = []
    if paths and any(e["name"] == "python-ast" for e in data["engines"]):
        from facts_graphene import analyze
        functions = {fn["id"]: fn for fn in data["functions"]}
        for field in analyze(snapshot.root, paths, python_roots=python_roots):
            if test_scope(field) or test_scope(field["schema"]):
                continue
            # Do not guess by method name or translate IDs across adapters.
            fn = functions.get(field["target"])
            if field["target"] and (not fn or test_scope(fn) or not any(
                    s["file"] == fn["file"] and s["line"] == fn["line"] for s in field["evidence"])):
                field = dict(field, role="unresolved", target="")
            fields.append(field)
    if snapshot.graphql_schema:
        from facts_graphql_sdl import analyze as parse_contract
        contract = parse_contract(snapshot.root, snapshot.graphql_schema)
        expect(contract, "--graphql-schema contains no root fields")
        data["engines"].append(dict(family="graphql", name="graphql-sdl", files=1, fallback=False))
        fields.extend(contract)
    if not fields:
        return

    def position(row):
        schema = row["schema"]
        return (OPERATIONS.index(row["kind"]), row["name"], row["origin"], schema["file"], schema["line"],
                row["file"], row["line"])

    keys = Counter((r["kind"], r["name"]) for r in fields)
    for field in fields:
        key = field["kind"], field["name"]
        field["id"] = ".".join(key)
        if keys[key] > 1:
            field["id"] += "~" + digest(canonical(position(field)))[:16]
    data["graphqlFields"] = sorted(fields, key=position)


def guard_lines(fn):
    # Class annotations and a method's synchronized keyword may precede its name.
    if fn.get("language") == "java":
        for guard in fn.get("guards", ()):
            start = guard.get("line")
            yield guard.get("sourceLine"), start, guard.get("bodyLine", start), guard.get("end")


def validate(data, rows):
    """Fail closed on a broken anchor, invented edge or inconsistent function ID."""
    def location(file, line):
        count = rows.get(file, 0)
        count = count if isinstance(count, int) else len(count)
        expect(type(line) is int and 1 <= line <= count,
               f"Source anchor out of scope: {file}:{line}")

    def inside(fn, item):
        first = item["line"]
        end = item.get("end", first)
        expect(type(first) is int and type(end) is int and fn["line"] <= first <= end <= fn["end"],
               f'Anchor outside declaration: {fn["id"]} at {first}-{end}')

    ids = set()
    for fn in data["functions"]:
        fid, file = fn["id"], fn["file"]
        expect(fid not in ids and fid.startswith(file+"::") and text(fn["symbol"]), "Invalid function ID: "+fid)
        ids.add(fid)
        location(file, fn["line"])
        location(file, fn["end"])
        expect(fn["line"] <= fn["end"], "Invalid method range: "+fid)
        expect(isinstance(fn["params"], list) and type(fn["public"]) is bool, "Invalid declaration: "+fid)
        if "javaSignature" in fn:
            sig = fn["javaSignature"]
            expect(fn.get("language") == "java" and text(sig.get("qualified"))
                   and type(sig.get("constructor")) is bool and isinstance(sig.get("types"), list)
                   and all(text(value) for value in sig["types"]), "Invalid Java signature: "+fid)
        for source, start, body, end in guard_lines(fn):
            for anchor in (source, start, body, end):
                location(file, anchor)
            expect(source <= start <= body <= end <= fn["end"] and fn["line"] <= end,
                   "Invalid Java guard range: "+fid)
        for site in fn.get("decoratorSites", []):
            location(file, site["line"])
            location(file, site["end"])
            expect(site["line"] <= site["end"] < fn["line"], "Invalid decorator: "+fid)
        for decl in fn.get("declarations", []):
            expect(decl.get("kind") == "http" and decl.get("confidence") == "declaration"
                   and all(text(decl.get(key)) for key in ("framework", "method"))
                   and (text(decl.get("path")) or (decl["framework"] == "django" and decl.get("path") == "")),
                   "Invalid HTTP declaration: "+fid)
            location(decl["file"], decl["line"])
            if "end" in decl:
                location(decl["file"], decl["end"])
                expect(decl["line"] <= decl["end"], "Invalid HTTP registration range: "+fid)
            for source in (decl.get("receiverSite"), decl.get("via")):
                if source:
                    location(source["file"], source["line"])
        cfg = fn.get("cfg")
        nodes = set()
        if cfg:
            nodes = {n["id"] for n in cfg["nodes"]}
            expect(len(nodes) == len(cfg["nodes"]) and cfg["entry"] in nodes, "Invalid CFG entry: "+fid)
            for n in cfg["nodes"]:
                inside(fn, n)
            for edge in cfg["edges"]:
                expect(edge["from"] in nodes and edge["to"] in nodes, "Unbound CFG edge: "+fid)
        for key in ("calls", "returns", "branches", "assertions", "responses"):
            for item in fn.get(key, []):
                inside(fn, item)
                expect(not item.get("node") or item["node"] in nodes, "Unbound CFG fact: "+fid)
        for action in fn.get("responses", ()):
            expect(action.get("file") == file and "end" in action
                   and any(d["framework"] == action.get("framework") for d in fn.get("declarations", ()))
                   and action.get("kind") in ("status", "send", "return", "raise")
                   and text(action.get("method")) and text(action.get("text")),
                   "Invalid HTTP action: "+fid)
            if "status" in action:
                expect(type(action["status"]) is int and 100 <= action["status"] <= 599,
                       "Invalid HTTP status: "+fid)
            if "statusLine" in action:
                expect("status" in action and type(action["statusLine"]) is int
                       and action["line"] <= action["statusLine"] <= action["end"],
                       "Invalid HTTP status location: "+fid)
            if action["kind"] in ("return", "raise"):
                expect("status" in action and "node" in action and any(
                    row.get("node") == action["node"] and row["line"] == action["line"]
                    and row["kind"] == action["kind"] and row.get("condition") == action.get("condition")
                    for row in fn["returns"]), "HTTP action missing return or raise evidence: "+fid)
            if source := action.get("bindingSite"):
                location(source["file"], source["line"])
                location(source["file"], source["end"])
                expect(source["file"] == file and source["line"] <= source["end"] <= action["line"]
                       and text(action.get("binding")), "Invalid HTTP constructor import: "+fid)
    functions = {fn["id"]: fn for fn in data["functions"]}
    field_ids = set()
    for field in data.get("graphqlFields", ()):
        key, origin, role, target = (field[k] for k in ("id", "origin", "role", "target"))
        expect(text(key) and key not in field_ids and field["kind"] in OPERATIONS and text(field["name"])
               and origin in ("graphene", "sdl"), "Invalid or duplicate GraphQL field: "+key)
        field_ids.add(key)
        expect(role in ("resolver", "mutate", "hook", "candidate", "unresolved")
               and (target in functions if target else target == "" and role in ("candidate", "unresolved"))
               and (not target or role != "unresolved") and (origin != "sdl" or role == "unresolved"),
               "Invalid GraphQL binding: "+key)
        schema = field["schema"]
        location(schema["file"], schema["line"])
        location(field["file"], field["line"])
        expect(field["evidence"], "Missing GraphQL evidence: "+key)
        for site in field["evidence"]:
            location(site["file"], site["line"])
            expect(text(site["kind"]), "Missing GraphQL evidence kind: "+key)
            if origin == "sdl":
                expect(site["file"] == schema["file"] == field["file"], "Cross-contract evidence: "+key)
    for fn in functions.values():
        for declaration in fn.get("declarations", []):
            via = declaration.get("via")
            if via and via.get("function"):
                target = functions.get(via["function"])
                expect(target and target["file"] == via["file"], "Unknown route factory: "+fn["id"])
                inside(target, via)
        for call in fn["calls"]:
            expect(not call.get("target") or call["target"] in ids, "Missing call target: "+fn["id"])
            expect(set(call.get("candidates", [])) <= ids, "Invalid candidate set: "+fn["id"])
            expect(not call.get("target") or not call.get("candidates"), "Ambiguous call target: "+fn["id"])
    for item in data["findings"]:
        fn = functions[item["function"]]
        item.setdefault("file", fn["file"])
        inside(fn, item)
        expect(item["file"] == fn["file"], "Finding outside declaration: "+fn["id"])
        if item.get("node"):
            expect(any(n["id"] == item["node"] for n in fn.get("cfg", {}).get("nodes", [])),
                   "Unbound finding: "+fn["id"])
        if "callLine" in item:
            expect(any(c["line"] == item["callLine"] for c in fn["calls"]), "Missing finding call: "+fn["id"])
        for other in item.get("related", []):
            location(other["file"], other["line"])


def line_counts(snapshot):
    # A full repository's decoded source lines need not coexist with its syntax facts.
    return {file: (snapshot.root/file).read_text("utf-8-sig", errors="replace").count("\n") + 1
            for file in snapshot.hashes}


def collect(snapshot, mode="auto", policy=None, *, python_roots=(), graphql=True):
    groups = defaultdict(list)
    for name in snapshot.hashes:
        if name != snapshot.graphql_schema:
            groups[kind(name)].append(name)
    data = dict(schema="invaria-analysis/1", pin=snapshot.pin, snapshot=snapshot.fingerprint,
                sources=snapshot.hashes, engines=[], functions=[], diagnostics=[], findings=[], skipped=[])
    for family, paths in sorted(groups.items()):
        if all(p.endswith("go.mod") for p in paths):
            continue
        doc, errors = adapter(snapshot, paths, family, mode, python_roots)
        if doc is None:
            data["skipped"].extend(paths)
            message = f"{family} 解析器不可用，跳过 {len(paths)} 个文件。"
            if family == "java" and errors:
                message += " " + errors[-1]
            data["diagnostics"].append(dict(file=paths[0], line=1, message=message))
            continue
        engine = dict(family=family, name=doc["engine"], files=len(paths), fallback=bool(errors))
        if "versions" in doc:
            engine["versions"] = doc["versions"]
        data["engines"].append(engine)
        for key in ("functions", "diagnostics", "findings"):
            data[key].extend(doc[key])
    data["functions"].sort(key=lambda f: (f["file"], f["line"], f["id"]))
    if graphql:
        graphql_fields(snapshot, data, groups.get("python", ()), python_roots)
    if not data["engines"] and data["skipped"]:
        raise RuntimeError("No available adapter. " + " ".join(d["message"] for d in data["diagnostics"]))
    validate(data, line_counts(snapshot))
    for fn in data["functions"]:
        for declaration in fn.get("declarations", []):
            if test_scope({"file": declaration["file"]}):
                declaration["testOnly"] = True
        if any(not d.get("testOnly") for d in fn.get("declarations", [])):
            # A source-backed public registration outweighs a naming convention
            # (e.g. an HTTP handler called test_connection). Test files stay private.
            fn["test"] = False
        if basis := test_scope(fn):
            fn.update(test=True, testBasis=basis)
        if fn.get("responses"):
            active = {d["framework"] for d in fn["declarations"] if not d.get("testOnly")}
            actions = [a for a in fn["responses"] if a["framework"] in active]
            if actions and not fn.get("test"):
                fn["responses"] = actions
            else:
                fn.pop("responses")
    graph = {fn["id"]: fn for fn in data["functions"]}
    analysis = audit(graph, policy)
    data["findings"].extend(analysis.pop("findings"))
    data["architecture"] = analysis
    for f in data["findings"]:
        if not f.get("node"):
            nodes = graph[f["function"]].get("cfg", {}).get("nodes", [])
            choices = [n for n in nodes if n["line"] == f["line"]]
            if len(choices) == 1:
                f["node"] = choices[0]["id"]
    data["findings"].sort(key=lambda f: (f["confidence"] != "proven", f["file"], f["line"], f["kind"], str(f.get("value"))))
    data["diagnostics"].sort(key=lambda d: (d.get("file", ""), d.get("line", 0), d.get("message", "")))
    return data


def excerpts(snapshot, data, context, extra=()):
    """Export only referenced lines, plus explicit optional context around those locations."""
    points = defaultdict(set)
    for field in data.get("graphqlFields", ()):
        for site in (field, field["schema"], *field["evidence"]):
            points[site["file"]].add(site["line"])
    for fn in data["functions"]:
        file = fn["file"]
        points[file].add(fn["line"])
        for anchors in guard_lines(fn):
            points[file].update(anchors)
        for key in ("calls", "returns", "branches", "assertions", "decoratorSites"):
            points[file].update(where["line"] for where in fn.get(key, []))
        for action in fn.get("responses", ()):
            for source in (action, action.get("bindingSite")):
                if source:
                    points[file].update(range(source["line"], min(source["line"] + 64, source["end"] + 1)))
                    points[file].add(source["end"])
            if "statusLine" in action:
                points[file].add(action["statusLine"])
        for decl in fn.get("declarations", []):
            end = decl.get("end", decl["line"])
            points[decl["file"]].update(range(decl["line"], min(decl["line"] + 64, end + 1)))
            points[decl["file"]].add(end)
            for source in (decl.get("receiverSite"), decl.get("via")):
                if source:
                    points[source["file"]].add(source["line"])
        points[file].update(n["line"] for n in fn.get("cfg", {}).get("nodes", []))
    for f in data["findings"]:
        points[f["file"]].add(f["line"])
        for loc in f.get("related", []):
            points[loc["file"]].add(loc["line"])
    for call in data.get("architecture", {}).get("coverage", {}).get("unchecked", ()):
        points[call["file"]].add(call["line"])
        points[call["targetFile"]].add(call["targetLine"])
    for file, line in extra:
        if file in snapshot.hashes:
            points[file].add(line)
    result = {}
    for name, anchors in points.items():
        lines = (snapshot.root/name).read_text("utf-8-sig", errors="replace").split("\n")
        numbers = {k for n in anchors for k in range(max(n-context, 1), min(n+context, len(lines))+1)}
        result[name] = {n: lines[n-1] for n in sorted(numbers)}
    return result
