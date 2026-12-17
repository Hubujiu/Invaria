"""Lossless display projection of a small subset of static control flow.

Collapse only pure literal match arms. The edges of every projected route carry
indices into the original CFG, so it is always possible to inspect each test.
"""
import ast
from collections import defaultdict


def literal_case(node):
    if node["kind"] != "case" or not node["text"].startswith("case ") or len(node["text"]) > 512:
        return None
    try:
        expr = ast.parse(node["text"][5:], mode="eval").body
    except (SyntaxError, ValueError, RecursionError):
        return None
    value = expr.value if isinstance(expr, ast.Constant) else None
    return value if isinstance(value, str) and 0 < len(value) <= 48 else None


def _arms(start, nodes, incoming, outgoing, edges, protected):
    route = outgoing[start]
    if len(route) != 1 or edges[route[0]]["kind"] != "next" or edges[route[0]].get("confidence"):
        return None
    route = route.copy()
    arms, hidden, values = [], set(), set()
    while True:
        key = edges[route[-1]]["to"]
        node = nodes[key]
        if node["kind"] != "case":
            if len(arms) < 2 or key == start:
                return None
            arms.append(dict(to=key, kind="unmatched", condition="其他值", evidence=route))
            return hidden, arms
        label = literal_case(node)
        if (len(arms) >= 6 or not label or label in values or key in protected or key in hidden or
                len(incoming[key]) != 1 or len(outgoing[key]) != 2):
            return None
        pair = {edges[i]["kind"]: i for i in outgoing[key] if not edges[i].get("confidence")}
        if set(pair) != {"true", "false"}:
            return None
        target = edges[pair["true"]]["to"]
        if nodes[target]["kind"] not in ("return", "raise", "throw") or outgoing[target]:
            return None
        values.add(label)
        hidden.add(key)
        arms.append(dict(to=target, kind="case", condition=label, line=node["line"],
                         evidence=route+[pair["true"]]))
        route = route+[pair["false"]]


def project_flow(fn, protected=()):
    cfg = fn.get("cfg")
    if not cfg or fn.get("language") != "python":
        return None
    nodes = {n["id"]: n for n in cfg["nodes"]}
    edges = cfg["edges"]
    incoming, outgoing = defaultdict(list), defaultdict(list)
    for k, edge in enumerate(edges):
        incoming[edge["to"]].append(k)
        outgoing[edge["from"]].append(k)
    removed, replacements = set(), {}
    for key, node in nodes.items():
        if node["kind"] != "match":
            continue
        result = _arms(key, nodes, incoming, outgoing, edges, protected)
        if result:
            hidden, arms = result
            removed.update(hidden)
            replacements[key] = [{**a, "from": key} for a in arms]
    if not removed:
        return None
    visible = [n for key, n in nodes.items() if key not in removed]
    paths = []
    for n in visible:
        key = n["id"]
        if key in replacements:
            paths.extend(replacements[key])
        else:
            paths.extend({**edges[k], "evidence": [k]} for k in outgoing[key])
    if (cfg["entry"] in removed or any(p["to"] in removed for p in paths)
            or {k for p in paths for k in p["evidence"]} != set(range(len(edges)))):
        return None
    return dict(entry=cfg["entry"], nodes=visible, edges=paths,
                limitations=cfg.get("limitations", []), collapsed=len(removed))


def describe(data, labels):
    """A caption is display text only. Never overwrite a condition, result or confidence."""
    by_id = {f["id"]: f for f in data["functions"]}
    marked = defaultdict(set)
    for finding in data["findings"]:
        if finding.get("node"):
            marked[finding["function"]].add(finding["node"])
    for f in data["functions"]:
        cfg = f.get("cfg")
        if not cfg:
            continue
        titles = (labels or {}).get("steps", {}).get(f["id"], {})
        targets = defaultdict(list)
        for call in f["calls"]:
            if call.get("target") in by_id:
                targets[call.get("node") or call["line"]].append(by_id[call["target"]])
        line_count = defaultdict(int)
        for node in cfg["nodes"]:
            line_count[node["line"]] += 1
        for node in cfg["nodes"]:
            addr = str(node["line"])+"."+node["kind"]
            if addr in titles:
                node["caption"] = titles[addr]
                marked[f["id"]].add(node["id"])
            elif node["kind"] in ("step", "statement"):
                matches = targets.get(node["id"], [])
                if not matches and line_count[node["line"]] == 1:
                    matches = targets.get(node["line"], [])
                if len(matches) == 1 and matches[0].get("title", matches[0]["symbol"]) != matches[0]["symbol"]:
                    node["caption"] = matches[0]["title"]
        if view := project_flow(f, marked[f["id"]]):
            f["view"] = view
