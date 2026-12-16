"""Trace candidate callers and callees, keeping every protection at its declaration."""
from __future__ import annotations

import argparse
from collections import defaultdict, deque
import json
from pathlib import Path
import re

from scan import records, schema_data, save

MAX_NEIGHBORS = 80


def fullname(row, method):
    module = row.get("module") or row.get("package")
    return ".".join(filter(None, (module, method["qualified"])))


def identity(row, method):
    return f"{row['path']}#{method['line']}.{method.get('column', 0)}:{method['qualified']}"


def _model_map(db):
    by_table = {}
    by_decl = defaultdict(set)
    for table, meta in (db or {}).get("tables", {}).items():
        by_table[table] = meta
        for col in meta["columns"].values():
            for field in col["modelFields"]:
                if field.get("file"):
                    by_decl[(field["file"], field["model"])].add(table)
    return by_table, by_decl


def _summaries(rows, models):
    by_table, by_decl = models
    for row in rows:
        classes = {cl["qualified"]: cl for cl in row["classes"]}
        for method in row["methods"]:
            owner = classes.get(method["owner"], {})
            table = owner.get("table")
            targets = sorted(by_decl.get((row["path"], method["owner"]), []))
            if table in by_table and table not in targets:
                targets.append(table)
            tags = owner.get("annotations", [])
            role = ("entity" if targets or "Entity" in tags else
                    "entity-candidate" if owner.get("entity") else
                    "service" if "Service" in tags else
                    "class" if method["owner"] else "function")
            item = {
                "id": identity(row, method), "name": method["name"], "qualified": method["qualified"],
                "symbol": fullname(row, method), "arity": len(method["parameters"]),
                "owner": method["owner"], "role": role, "file": row["path"],
                "line": method["line"], "end": method["end"], "tables": targets,
                "methodProtection": [g["kind"] for g in method["guards"] if g["scope"] == "method"],
            }
            if row["language"] == "java":
                for key in ("constructor", "varargs", "incompleteOverloads"):
                    if method.get(key):
                        item[key] = method[key]
                if "static" in method["modifiers"]:
                    item["static"] = True
            yield item


def _receiver(value):
    return re.split(r"[\[<|, ]", value.replace("'", "").replace('"', '').strip())[0].split(".")[-1]


def _java_accepts(candidate, count, static_only):
    # An incomplete header can leave static and arity unknown.
    if static_only and candidate.get("static", False) is False:
        return False
    arity = candidate["arity"]
    return arity is None or count == arity or (candidate.get("varargs", False) and count >= arity - 1)


def resolve(row, method, call, names):
    """Return only syntactic candidates. Dynamic dispatch or transaction setup still needs review."""
    candidates = names.get(call["name"], ())
    if not candidates or call["kind"] == "constructor":
        return [], ""
    if row["language"] == "java":
        receiver = _receiver(call.get("receiverType", ""))
        if not receiver and call.get("receiver") in ("", "this"):
            receiver = method["owner"].split(".")[-1]
        if not receiver and call.get("receiver", "").isidentifier():
            receiver = call["receiver"]
        if not receiver:
            return [], ""
        count = call["arity"]
        static_only = not call["receiver"] and "static" in method["modifiers"]
        hits = [m for m in candidates if m["owner"].split(".")[-1] == receiver and
                m["file"].endswith(".java") and not m.get("constructor") and _java_accepts(m, count, static_only)]
        same = [m for m in hits if m["file"] == row["path"]]
        basis = "declared-receiver-and-arity"
        if same and (call["receiver"] in ("", "this") or call.get("selfInvocation")):
            hits, basis = same, "same-class"
        # Skipping a broken overload must never make its sibling look unique.
        if any(_java_accepts(bad, count, static_only)
               for m in hits for bad in m.get("incompleteOverloads", ())):
            return [], "incomplete-overload"
        return hits, basis
    resolved = call.get("resolved")
    if not resolved:
        return [], ""
    if call.get("selfInvocation") or "." not in resolved:
        return ([m for m in candidates if m["file"] == row["path"] and m["qualified"] == resolved],
                "same-file")
    hits = [m for m in candidates if m["symbol"] == resolved and m["file"].endswith(".py")]
    if hits:
        return hits, "module-import"
    receiver_type = _receiver(call.get("receiverType", ""))
    if receiver_type:
        return ([m for m in candidates if m["owner"] == receiver_type and m["file"].endswith(".py")],
                "parameter-type")
    return [], ""


def lookup(folder, symbol, file="", depth=1, limit=30):
    if not (0 <= depth <= 5 and 1 <= limit <= 200):
        raise ValueError("depth must be 0–5 and limit 1–200")
    db = schema_data(folder)
    tables, by_decl = _model_map(db)
    methods = list(_summaries(records(folder), (tables, by_decl)))
    names = defaultdict(list)
    for m in methods:
        names[m["name"]].append(m)
    matches = [m for m in methods if (symbol in {m["name"], m["qualified"], m["symbol"], m["id"]}) and
               (not file or file == m["file"])]
    report = {"query": symbol, "matches": matches[:limit], "count": len(matches),
              "ambiguous": len(matches) > 1, "nodes": [], "calls": [], "tables": {}, "warnings": [],
              "scope": "Static candidates only. Guards belong to their declaring method or block. "
                       "Verify overrides, callbacks, framework interception and transaction lifetime."}
    if len(matches) != 1:
        report["warnings"].append("Supply the exact symbol ID or a unique --file and method. No arbitrary match chosen.")
        return report
    root = matches[0]["id"]
    adjacency = defaultdict(list)
    blocked = defaultdict(list)
    files = defaultdict(set)
    for m in methods:
        files[m["file"]].add(m["id"])
    for row in records(folder):
        for method in row["methods"]:
            parent = identity(row, method)
            for call in method["calls"]:
                hits, reason = resolve(row, method, call, names)
                # The Java index already reports unqualified and this calls.
                if reason == "incomplete-overload" and call["receiver"] not in ("", "this"):
                    blocked[parent].append(f"{parent} L{call['line']}: incomplete overload of "
                                           f"{call['name']}, no unique edge.")
                if not hits:
                    continue
                for m in hits[:MAX_NEIGHBORS]:
                    result = {"from": parent, "to": m["id"], "line": call["line"], "basis": reason,
                              "alternatives": len(hits), "ambiguous": len(hits) != 1,
                              "callerGuards": call["guards"], "receiver": call["receiver"],
                              "when": call.get("when", []), "proxyRisk": call.get("transactionProxyRisk", False)}
                    adjacency[parent].append(result)
                    adjacency[m["id"]].append(result)
    queue, selected = deque([(root, 0)]), {root: 0}
    while queue:
        cur, distance = queue.popleft()
        if distance >= depth:
            continue
        for edge in adjacency.get(cur, []):
            if edge["ambiguous"]:
                continue
            tip = edge["to"] if cur == edge["from"] else edge["from"]
            if tip not in selected:
                if len(selected) == limit:
                    report["truncated"] = True
                    break
                selected[tip] = distance+1
                queue.append((tip, distance+1))
    for cur in selected:
        report["warnings"].extend(blocked.get(cur, ()))
        for edge in adjacency.get(cur, []):
            if edge["from"] == cur and edge["to"] in selected and (edge["to"] != cur or edge not in report["calls"]):
                report["calls"].append(edge)
            if edge["ambiguous"] and edge["from"] == cur:
                warning = f"{cur} L{edge['line']}: {edge['alternatives']} possible definitions, no unique edge."
                if warning not in report["warnings"]:
                    report["warnings"].append(warning)
    summary = {m["id"]: m for m in methods if m["id"] in selected}
    for row in records(folder):
        if not (selected.keys() & files[row["path"]]):
            continue
        report["warnings"].extend(f"{row['path']}: {w}" for w in row["warnings"])
        for method in row["methods"]:
            key = identity(row, method)
            if key not in selected:
                continue
            obj = {**summary[key], "depth": selected[key], "guards": method["guards"],
                   "branches": method["branches"], "expressions": method.get("expressions", []),
                   "effects": [c for c in method["calls"] if c.get("effect") or c.get("transactionProxyRisk")]}
            report["nodes"].append(obj)
            for table in obj["tables"]:
                t = tables[table]
                report["tables"][table] = {k: t[k] for k in ("primaryKey", "foreignKeys", "referencedBy", "models")}
                report["tables"][table]["columns"] = list(t["columns"])
    report["nodes"].sort(key=lambda n: (n["depth"], n["id"]))
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("index", type=Path)
    parser.add_argument("symbol")
    parser.add_argument("--file", default="")
    parser.add_argument("--depth", type=int, default=1)
    parser.add_argument("--limit", type=int, default=30)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    report = lookup(args.index, args.symbol, args.file, args.depth, args.limit)
    data = (json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode()
    if args.output:
        if args.output.exists():
            raise FileExistsError("Choose a new report path")
        save(args.output, data)
    else:
        import sys
        sys.stdout.buffer.write(data)
