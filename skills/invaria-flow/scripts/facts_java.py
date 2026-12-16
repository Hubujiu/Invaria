"""Tree-sitter Java declarations. Keep dispatch candidates separate from resolved calls."""
from collections import defaultdict
from pathlib import Path

from java_index import method_signature, scan_java
from lookup import _summaries, identity, resolve
from syntax_tree import parser_for


def analyze(root: Path, paths: list[str]):
    root = root.resolve()
    versions = {}
    parser_for("java", versions)
    rows = []
    for name in sorted(set(paths)):
        path = root/name
        if Path(name).is_absolute() or not path.is_relative_to(root) or path.resolve() != path or not path.is_file():
            raise ValueError("Java input outside snapshot: "+name)
        rows.append(scan_java(path.read_text("utf-8-sig"), name))
    names, ids, functions, diagnostics = defaultdict(list), {}, [], []
    for item in _summaries(rows, ({}, {})):
        names[item["name"]].append(item)
    for row in rows:
        for m in row["methods"]:
            ids[identity(row, m)] = f'{row["path"]}::{m["qualified"]}@{m["line"]}.{m["column"]}'
    for row in rows:
        file = row["path"]
        diagnostics.append(dict(file=file, line=1, message="Java 声明索引仅列候选调用与条件，未验证动态派发和控制流。"))
        for warning in row.get("warnings", []):
            anchor, _, detail = warning.partition(" ")
            located = anchor.startswith("L") and anchor[1:].isdigit()
            diagnostics.append(dict(file=file, line=int(anchor[1:]) if located else 1,
                                    message=detail if located else warning))
        for m in row["methods"]:
            branches, exits, calls = [], [], []
            for branch in m["branches"]:
                if branch["kind"] in ("return", "throw"):
                    exits.append(dict(kind="raise" if branch["kind"] == "throw" else "return",
                                      value=branch.get("value") or branch.get("exception") or branch["label"],
                                      line=branch["line"]))
                else:
                    branches.append(dict(kind=branch["kind"], line=branch["line"],
                                         condition=branch.get("condition") or branch["label"]))
            for call in m["calls"]:
                hits, basis = resolve(row, m, call, names)
                if basis == "incomplete-overload" and call["receiver"] not in ("", "this"):
                    diagnostics.append(dict(file=file, line=call["line"],
                                            message=f"{call['name']} 有可能匹配的残缺重载，未选择调用目标。"))
                calls.append(dict(name=call["name"], line=call["line"], target=None,
                                  candidates=sorted(ids[h["id"]] for h in hits), resolution=basis))
            fn = dict(id=ids[identity(row, m)], file=file, symbol=m["qualified"], language="java",
                      line=m["line"], end=m["end"], params=[p["name"] for p in m["parameters"]],
                      public="public" in m["modifiers"], test="Test" in m["annotations"],
                      calls=calls, returns=exits, branches=branches, guards=m["guards"])
            if signature := method_signature(m):
                fn["javaSignature"] = signature
            functions.append(fn)
    return dict(language="java", engine="java-declarations", versions=versions,
                functions=functions, findings=[], diagnostics=diagnostics)
