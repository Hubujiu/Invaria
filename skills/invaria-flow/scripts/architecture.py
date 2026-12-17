"""Derive project structure solely from resolved call sites and declared policy."""
from collections import Counter, defaultdict, deque
from fnmatch import fnmatchcase

from source_snapshot import canonical, digest


def expect(ok, why):
    if not ok:
        raise ValueError(why)


def text(value):
    return isinstance(value, str) and bool(value.strip())


def components(adjacency):
    """Iterative Kosaraju decomposition, also safe for deep generated call chains."""
    reverse = {k: [] for k in adjacency}
    for src, targets in adjacency.items():
        for dst in targets:
            reverse[dst].append(src)
    order = []
    seen = set()
    for root in adjacency:
        if root in seen:
            continue
        stack = [(root, False)]
        while stack:
            v, visited = stack.pop()
            if visited:
                order.append(v)
            elif v not in seen:
                seen.add(v)
                stack.append((v, True))
                stack.extend((n, False) for n in adjacency[v] if n not in seen)
    seen.clear()
    for root in reversed(order):
        if root in seen:
            continue
        stack, group = [root], []
        seen.add(root)
        while stack:
            v = stack.pop()
            group.append(v)
            for n in reverse[v]:
                if n not in seen:
                    seen.add(n)
                    stack.append(n)
        yield sorted(group)


def witness(group, adjacency):
    """Return a concrete cycle through the first member, not a fictitious SCC ordering."""
    start, members = group[0], set(group)
    parents = {start: None}
    queue = deque([start])
    while queue:
        src = queue.popleft()
        for dst in adjacency[src]:
            if dst == start:
                path = [src]
                while parents[src] is not None:
                    src = parents[src]
                    path.append(src)
                return [*reversed(path), start]
            if dst in members and dst not in parents:
                parents[dst] = src
                queue.append(dst)
    raise ValueError("Expected a cycle in the connected component")


def layer_map(policy, files):
    expect(isinstance(policy, dict) and policy.get("schema") == "invaria-policy/1" and
           not set(policy)-{"schema", "layers", "forbidCycles"}, "Invalid architecture policy")
    expect(type(policy.get("forbidCycles", False)) is bool, "forbidCycles must be boolean")
    expect(isinstance(policy.get("layers", []), list), "layers must be a list")
    layers = {}
    for rule in policy.get("layers", []):
        k = rule["id"]
        expect(text(k) and k not in layers and not set(rule)-{"id", "include", "allows"},
               "Missing, duplicate or unknown layer rule")
        for field in ("include", "allows"):
            expect(isinstance(rule.get(field), list) and all(map(text, rule[field])), "Invalid layer "+field)
        expect(rule["include"], "Missing include globs for "+k)
        layers[k] = rule
    for rule in layers.values():
        expect(set(rule["allows"]) <= set(layers), "Unknown layer in allows")
    by_file = {}
    for path in files:
        matches = [k for k, r in layers.items() if any(fnmatchcase(path, glob) for glob in r["include"])]
        expect(len(matches) <= 1, "Overlapping layer rules on "+path)
        if matches:
            by_file[path] = matches[0]
    return layers, by_file


def audit(functions, policy=None):
    """A layer violation needs a configured rule. A cycle is otherwise an observation."""
    policy = policy if policy is not None else {"schema": "invaria-policy/1"}
    files = sorted({fn["file"] for fn in functions.values() if not fn.get("test")})
    layers, layer = layer_map(policy, files)
    adjacency = {name: {} for name in files}
    findings = []
    call_count, unchecked = 0, []
    for fid, fn in functions.items():
        if fn.get("test"):
            continue
        src = fn["file"]
        for call in fn["calls"]:
            target = functions.get(call.get("target"))
            if not target or target.get("test") or target["file"] == src:
                continue
            dst = target["file"]
            location = dict(file=src, line=call["line"], function=fid, target=target["id"])
            if call.get("node"):
                location["node"] = call["node"]
            adjacency[src].setdefault(dst, location)
            a, b = layer.get(src), layer.get(dst)
            if not layers:
                continue
            # Measure call sites, not distinct file pairs. An edge without a
            # classified endpoint is a coverage gap, never a proven violation.
            call_count += 1
            if not a or not b:
                missing = [side for side, name in (("source", a), ("target", b)) if not name]
                unchecked.append(dict(**location, targetFile=dst, targetLine=target["line"], missing=missing))
            elif a != b and b not in layers[a]["allows"]:
                findings.append(dict(**location, kind="layer-violation", confidence="proven", value=b,
                                     message=f"声明的依赖规则不允许 {a} 直接调用 {b}。",
                                     related=[dict(file=dst, line=target["line"])]))
    for group in components(adjacency):
        if len(group) < 2:
            continue
        path = witness(group, adjacency)
        chain = [adjacency[a][b] for a, b in zip(path, path[1:])]
        enforced = policy.get("forbidCycles", False)
        findings.append(dict(**chain[0], kind="dependency-cycle", value=" → ".join(path),
                             confidence="proven" if enforced else "structural", members=group,
                             message="模块调用形成闭环。" + ("项目规则禁止循环依赖。" if enforced else "请核对模块边界。"),
                             related=chain[1:]))
    result = dict(findings=findings, layers=layer, unclassified=sorted(set(files)-set(layer)) if layers else [],
                  ruleCount=len(layers)+int(policy.get("forbidCycles", False)))
    if layers:
        result["coverage"] = dict(files=len(files), classifiedFiles=len(layer), calls=call_count,
                                  checkedCalls=call_count - len(unchecked), unchecked=unchecked)
    return result


def public_roots(functions):
    """Exclude test callers and identify source components with no incoming resolved calls."""
    calls = {k: list(dict.fromkeys(c["target"] for c in v["calls"] if c.get("target") in functions
                                    and not functions[c["target"]].get("test")))
             for k, v in functions.items() if not v.get("test")}
    groups = list(components(calls))
    owner = {k: i for i, group in enumerate(groups) for k in group}
    inner = {owner[b] for a, children in calls.items() for b in children if owner[a] != owner[b]}
    roots = {}
    for i, group in enumerate(groups):
        if i in inner:
            continue
        visible = [v for v in group if functions[v]["public"]]
        for fid in visible or [group[0]]:
            roots[fid] = "cycle" if len(group) > 1 else "public-root" if visible else "local-root"
    return roots


def reach(start, functions, limit=300):
    """The shortest resolved call path to each module, without implying run order."""
    queue = deque([start])
    seen, parents, paths = {start}, {}, {}
    truncated = False
    while queue:
        fid = queue.popleft()
        fn = functions[fid]
        if fn["file"] not in paths:
            chain, cursor = [], fid
            while cursor in parents:
                edge = parents[cursor]
                chain.append(edge)
                cursor = edge["function"]
            paths[fn["file"]] = list(reversed(chain))
        for call in fn["calls"]:
            dst = call.get("target")
            if call.get("outside"):
                continue
            if not dst or dst in seen or functions[dst].get("test"):
                continue
            if len(seen) >= limit:
                # Finish every queued module. Returning here would hide all accepted
                # callees of a root which alone exceeded the limit.
                truncated = True
                continue
            seen.add(dst)
            parents[dst] = dict(function=fid, target=dst, file=fn["file"], line=call["line"])
            queue.append(dst)
    return paths, seen, truncated


def label_template(functions, hashes, graphql_fields=()):
    # Only editable display fields are accepted. Edges, steps and statuses always come from code.
    rows = {}
    for fid, fn in functions.items():
        if fn.get("test"):
            continue
        targets = {functions[c["target"]]["file"] for c in fn["calls"] if c.get("target")}
        for decl in fn.get("declarations", []):
            for source in (decl, decl.get("receiverSite"), decl.get("via")):
                if source and source["file"] != fn["file"]:
                    targets.add(source["file"])
        binding = [hashes[fn["file"]], fid, [(name, hashes[name]) for name in sorted(targets)]]
        rows[fid] = dict(hash=digest(canonical(binding)), title=fn["symbol"])
    # A field can be declared in a file with no functions. It can carry a pinned
    # translation without becoming a module in the executable call graph.
    files = {functions[key]["file"] for key in rows} | {field["file"] for field in graphql_fields}
    modules = {name: dict(hash=hashes[name], title=name) for name in sorted(files)}
    return dict(schema="invaria-labels/1", functions=rows, modules=modules)


def apply_labels(template, labels, functions):
    if labels is None:
        return
    expect(isinstance(labels, dict) and labels.get("schema") == template["schema"]
           and not set(labels)-{"schema", "modules", "functions", "steps"}
           and all(isinstance(labels.get(key, {}), dict) for key in ("modules", "functions", "steps")),
           "Labels can only describe functions, modules and pinned steps")
    for group in ("functions", "modules"):
        for key, row in labels.get(group, {}).items():
            expected = template[group].get(key)
            expect(expected and isinstance(row, dict) and expected["hash"] == row.get("hash"), "Stale translation: "+key)
            expect(not set(row)-{"title", "summary", "actor", "hash"} and text(row.get("title"))
                   and all(text(x) and len(x) <= 500 for x in row.values()), "Invalid display fields: "+key)
            expected.update(row)
    for fid, titles in labels.get("steps", {}).items():
        expect(fid in labels.get("functions", {}), "Step requires a pinned function label: "+fid)
        keys = Counter(str(n["line"])+"."+n["kind"] for n in functions[fid].get("cfg", {}).get("nodes", []))
        expect(isinstance(titles, dict) and all(keys[addr] == 1 and text(name) and len(name) <= 80
                                               for addr, name in titles.items()), "Stale or ambiguous step in "+fid)
    if labels.get("steps"):
        template["steps"] = labels["steps"]


def project(data, labels=None, entries=(), *, names=None):
    functions = {fn["id"]: fn for fn in data["functions"]}
    if names is None:
        names = label_template(functions, data["sources"], data.get("graphqlFields", ()))
        apply_labels(names, labels, functions)
    inferred = public_roots(functions)
    declared = {}
    for fid, fn in functions.items():
        sites = [d for d in fn.get("declarations", ()) if not d.get("testOnly")]
        if sites and not fn.get("test"):
            declared[fid] = sites
    if entries:
        mode = "selected"
        roots = {k: "selected" for k in entries}
    elif "focusPr" in data.get("scope", {}):
        # A root in this partial display need not be an application entry point.
        mode = "focus-pr"
        roots = {k: "pr-context" for k in inferred}
        for row in data["pr"]["direct"]:
            if row.get("after") and row["after"]["id"] in names["functions"]:
                roots[row["after"]["id"]] = "pr-change"
    else:
        mode = "declared" if declared else "inferred"
        roots = {**inferred, **{k: "declared" for k in declared if k not in inferred}}
    expect(set(roots) <= set(names["functions"]), "Unknown entry: "+str(sorted(set(roots)-set(names["functions"]))))
    counts = defaultdict(int)
    for fid, fn in functions.items():
        fn.update(module=fn["file"], isEntry=fid in roots)
        if fid in names["functions"]:
            row = names["functions"][fid]
            fn.update({k: v for k, v in row.items() if k != "hash"})
            counts[fn["file"]] += 1
    issues = defaultdict(list)
    for i, finding in enumerate(data["findings"]):
        issues[finding["function"]].append(i)
    items = []
    for fid, basis in roots.items():
        fn = functions[fid]
        paths, seen, truncated = reach(fid, functions)
        item = dict(id=fid, title=fn["title"], actor=fn.get("actor", ""), summary=fn.get("summary", ""),
                    basis=basis, primary=mode != "declared" or fid in declared,
                    modules=list(paths), paths=paths, reachable=len(seen), truncated=truncated,
                    findings=sorted({i for k in seen for i in issues.get(k, [])}))
        if fid in declared:
            item["declarations"] = declared[fid]
        items.append(item)
    data["entries"] = items if entries else sorted(items, key=lambda v: (
        not v["primary"], not v["findings"], -len(v["modules"]), v["id"]))
    data["entrySummary"] = dict(mode=mode, declarations=sum(map(len, declared.values())),
                                declaredFunctions=len(declared), inferredRoots=len(inferred),
                                primary=sum(item["primary"] for item in items), total=len(items))
    data["modules"] = [dict(id=k, file=k, title=v["title"], summary=v.get("summary", ""), functions=counts[k])
                       for k, v in names["modules"].items() if k in counts]
    for field in data.get("graphqlFields", ()):
        title = names["modules"][field["file"]]["title"]
        if title != field["file"]:
            field["moduleTitle"] = title
    return names
