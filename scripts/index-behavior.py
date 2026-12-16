"""Bind one complete skill scan to the Saleor Git snapshot, then project browser evidence."""
import argparse
import gzip
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys

root = Path(__file__).resolve().parents[1]
skill = root / "skills/invaria-flow/scripts"
sys.path.insert(0, str(skill))
from scan import records, schema_data, save, payload, sha
from lookup import fullname

vendor = root / "vendor"
repo = root / "output/sources/saleor"
orm = json.loads(gzip.decompress((vendor / "saleor-entities.json.gz").read_bytes()))
pin = orm["pin"]
operations = {
    "allocate": "saleor.warehouse.management.allocate_stocks",
    "decrease": "saleor.warehouse.models.Stock.decrease_stock",
    "fulfill": "saleor.warehouse.management.decrease_stock",
    "preorder": "saleor.warehouse.management.allocate_preorders",
}


def method_info(row, method):
    branches = []
    for b in method["branches"]:
        if b["kind"] in {"return", "raise", "except", "continue", "break"}:
            label = b["label"] if not b["when"] else " → ".join((*b["when"], b["label"]))
            branches.append({"line": b["line"], "label": label[:220]})
    local = [{"kind": g["kind"], "scope": g["scope"], "line": g["sourceLine"],
              "end": g["end"], "expression": g["expression"]} for g in method["guards"]]
    locks = [{"line": c["line"], "label": c["expression"]} for c in method["calls"]
             if c.get("effect") == "row-lock-query"]
    args = [p["name"] for p in method["parameters"] if p["name"] not in {"self", "cls"}]
    return {
        "file": row["path"], "line": method["line"], "end": method["end"],
        "name": method["name"], "symbol": fullname(row, method),
        "owner": method["owner"], "arguments": args,
        "guards": local, "locks": locks, "branches": branches, "annotations": method["annotations"],
        "expressions": [{"label": e["target"]+" = "+e["expression"], "line": e["line"]}
                        for e in method.get("expressions", [])],
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("index", type=Path)
    args = ap.parse_args()
    db = schema_data(args.index)
    manifest = json.loads((args.index/"manifest.json").read_text("utf8"))
    if not db or db["pin"] != pin or db["ormPin"] != pin:
        raise ValueError("Use the pinned PostgreSQL and ORM snapshots with the scan.")
    source_paths = subprocess.check_output(
        ["git", "--no-replace-objects", "ls-tree", "-r", "--name-only", "-z", pin], cwd=repo
    ).decode().strip("\0").split("\0")
    expected = sorted(p for p in source_paths if p.endswith((".py", ".java")))
    if expected != sorted(manifest["files"]):
        raise ValueError("Index must cover all tracked .py and .java files from the pinned commit")
    # No working-copy assumptions. Compare normalized source bytes with the real Git objects.
    chunk = subprocess.check_output(["git", "--no-replace-objects", "cat-file", "--batch"], cwd=repo,
                                    input="".join(pin+":"+p+"\n" for p in expected).encode())
    offset = 0
    by_decl = {(v["file"], k): k for k, v in orm["classes"].items() if v.get("file")}
    entities = {}
    methods = {}
    callers = {k: [] for k in operations}
    signature = {val: k for k, val in operations.items()}
    covered = {}
    for path, row in zip(expected, records(args.index), strict=True):
        head = chunk.index(b"\n", offset)
        _, kind, size = chunk[offset:head].split()
        data = chunk[head+1:head+1+int(size)]
        offset = head+int(size)+2
        if (row["path"] != path or kind != b"blob" or row["warnings"] or
                row.get("textHash") != sha(data.removeprefix(b"\xef\xbb\xbf").replace(b"\r\n", b"\n"))):
            raise ValueError("Recheck the indexed file " + path)
        if "/tests/" in path or "/migrations/" in path or path.startswith("tests/"):
            continue
        for m in row["methods"]:
            decl = by_decl.get((path, m["owner"]))
            if decl and not m["name"].startswith("__"):
                entities.setdefault(decl, []).append(method_info(row, m))
                covered[path] = row["textHash"]
            sym = fullname(row, m)
            if sym in signature:
                methods[signature[sym]] = method_info(row, m)
                covered[path] = row["textHash"]
            for c in m["calls"]:
                key = signature.get(c.get("resolved"))
                if key:
                    callers[key].append({
                        "file": path, "line": c["line"], "label": m["qualified"],
                        "guards": [g["expression"] for g in m["guards"] if g["id"] in c["guards"]],
                        "match": c["name"],
                    })
                    covered[path] = row["textHash"]
    if set(methods) != set(operations) or offset != len(chunk):
        raise ValueError("Recheck modeled service calls and Git objects")
    result = {
        "pin": pin, "stats": manifest["stats"], "database": manifest["database"]["stats"],
        "analyzers": manifest["analyzers"] | {"lookup.py": sha((skill/"lookup.py").read_bytes().replace(b"\r\n", b"\n"))},
        "builder": sha256(Path(__file__).read_bytes().replace(b"\r\n", b"\n")).hexdigest(),
        "covered": covered, "classes": entities, "operations": methods, "callers": callers,
    }
    save(vendor / "saleor-behavior.json.gz", gzip.compress(payload(result), compresslevel=9, mtime=0))
    print("Bound", len(expected), "sources,", len(entities), "classes,",
          sum(map(len, entities.values())), "methods,", {k: len(v) for k, v in callers.items()})


if __name__ == "__main__":
    main()
