"""Small, source-linked reading aids for changed functions. Never classify a defect."""
from collections import defaultdict


def _two_paths(change, fn):
    """Keep an introduced if only when both arms are explicit in the PR and the CFG."""
    choices = change["branches"]["added"]
    if len(choices) != 1 or choices[0].get("kind") != "if":
        return None
    branch = choices[0]
    start = branch.get("node")
    cfg = fn.get("cfg") or {}
    nodes = {n["id"]: n for n in cfg.get("nodes", [])}
    if len(nodes) != len(cfg.get("nodes", [])) or start not in nodes:
        return None
    source = nodes[start]
    if (source["kind"] != "if" or source["line"] != branch["line"]
            or not any(source["line"] <= line <= source.get("end", source["line"])
                       for line in change["after"]["lines"])):
        return None
    edges = defaultdict(list)
    for edge in cfg.get("edges", []):
        if edge.get("confidence"):
            return None
        edges[edge["from"]].append((edge["kind"], edge["to"]))
    if sorted(kind for kind, _ in edges[start]) != ["false", "true"]:
        return None
    # A PR fact may change solely because its guard changed. Keep such a statement
    # even if its text was already present in the old version.
    actions = {row.get("node") for key in ("assignments", "calls")
               for row in change.get(key, {}).get("added", [])}
    returns = {row.get("node") for row in change["returns"]["added"] if row.get("kind") == "return"}
    paths = {"condition": start}
    for side, first in edges[start]:
        path = [first]
        if first in actions and nodes.get(first, {}).get("kind") == "statement":
            if len(edges[first]) != 1 or edges[first][0][0] != "next":
                return None
            path.append(edges[first][0][1])
        last = path[-1]
        if last not in returns or nodes.get(last, {}).get("kind") != "return" or edges[last]:
            return None
        paths[side] = path
    if not set(paths["true"]).isdisjoint(paths["false"]):
        return None
    return paths


def attach_reading(data):
    """Attach only after-version node IDs. No rewriting, path inference or scoring."""
    functions = {f["id"]: f for f in data["functions"]}
    for item in data["pr"]["direct"]:
        item.pop("reading", None)
        if item["test"] or item["status"] != "modified" or item.get("mapping") == "uncertain":
            continue
        if not item.get("before") or not item.get("after"):
            continue
        fn = functions.get(item["after"]["id"])
        if fn and (paths := _two_paths(item, fn)):
            item["reading"] = paths
