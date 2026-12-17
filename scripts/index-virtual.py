"""Index selected Saleor parameter groups from the shipped, pinned source pack.

Python 3.12, standard library only. This script never imports Saleor or follows
arbitrary call targets. Cross-module callers come from the behavior index.
One selected direct call in the same module is verified against its own AST.
"""
import argparse
import ast
import gzip
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VENDOR = ROOT / "vendor"
# Only these explicit business parameters form a reading aid. Infrastructure
# and implementation options remain in the linked, full function declaration.
GROUPS = {
    "allocate": ("order_lines_info", "country_code", "channel", "check_reservations", "checkout_lines"),
    "preorder": ("order_lines_info", "channel_slug", "check_reservations", "checkout_lines"),
    "fulfill": ("order_lines_info", "allow_stock_to_be_exceeded"),
}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read(name):
    return json.loads(gzip.decompress((VENDOR / ("saleor-" + name + ".json.gz")).read_bytes()))


def signature(source, node, method, selected):
    args = node.args
    if node.name != method["name"] or args.vararg or args.kwarg or method["owner"]:
        raise ValueError("Only indexed module functions with explicit parameters are supported")
    positional = args.posonlyargs + args.args
    all_args = positional + args.kwonlyargs
    names = [arg.arg for arg in all_args]
    if names != method["arguments"] or not set(selected) <= set(names):
        raise ValueError("Signature drift: " + node.name)
    defaults = [None] * (len(positional) - len(args.defaults)) + args.defaults + args.kw_defaults
    fields = []
    for arg, default in zip(all_args, defaults, strict=True):
        if arg.arg not in selected:
            continue
        field = {"id": arg.arg, "line": arg.lineno, "type": ast.get_source_segment(source, arg.annotation)}
        # Lexical reads in the selected service, not runtime execution counts.
        field["uses"] = sorted({ref.lineno for ref in ast.walk(node) if isinstance(ref, ast.Name)
                                and isinstance(ref.ctx, ast.Load) and ref.id == arg.arg})
        if default is not None:
            field["default"] = ast.get_source_segment(source, default)
        fields.append(field)
    return [arg.arg for arg in positional], fields


def bind(source, call, method, positional, fields):
    if (not isinstance(call.func, ast.Name) or call.func.id != method["name"]
            or len(call.args) > len(positional) or any(isinstance(v, ast.Starred) for v in call.args)):
        raise ValueError("Ambiguous or indirect call: " + method["name"])
    values = {name: ("positional", value) for name, value in zip(positional, call.args)}
    for keyword in call.keywords:
        if keyword.arg is None or keyword.arg in values or keyword.arg not in method["arguments"]:
            raise ValueError("Cannot bind keyword: " + str(keyword.arg))
        values[keyword.arg] = ("keyword", keyword.value)
    result = {}
    for field in fields:
        name = field["id"]
        if name not in values:
            if "default" not in field:
                raise ValueError("Missing required argument: " + name)
            result[name] = {"kind": "default"}
            continue
        kind, expr = values[name]
        result[name] = {"kind": kind, "line": expr.lineno, "end": expr.end_lineno,
                        "text": ast.get_source_segment(source, expr)}
    return result


def build():
    pack, index = read("sources"), read("behavior")
    if pack["pin"] != index["pin"]:
        raise ValueError("Mismatched source and behavior snapshots")
    trees, groups = {}, {}

    def lookup(path, line, kind):
        source = pack["code"][path]
        if path not in trees:
            if sha(source.encode()) != index["covered"][path]:
                raise ValueError("Stale source: " + path)
            trees[path] = ast.parse(source)
        matches = [n for n in ast.walk(trees[path]) if isinstance(n, kind) and n.lineno == line]
        if len(matches) != 1:
            raise ValueError(f"Check {path}:{line} for an unambiguous {kind.__name__}")
        return source, matches[0]

    for key, selected in GROUPS.items():
        method = index["operations"][key]
        source, node = lookup(method["file"], method["line"], ast.FunctionDef)
        positions, fields = signature(source, node, method, selected)
        calls = []
        for caller in index["callers"][key]:
            file, line = caller["file"], caller["line"]
            source, call = lookup(file, line, ast.Call)
            calls.append({"file": file, "line": line, "bindings": bind(source, call, method, positions, fields)})
        if key == "allocate":
            # The cross-module index only resolves imports. This function also
            # has one selected, top-level call in the warehouse service itself.
            file = method["file"]
            source = pack["code"][file]
            owner, = (n for n in trees[file].body if isinstance(n, ast.FunctionDef)
                      and n.name == "increase_allocations")
            call, = (stmt.value for stmt in owner.body if isinstance(stmt, ast.Expr)
                     and isinstance(stmt.value, ast.Call) and isinstance(stmt.value.func, ast.Name)
                     and stmt.value.func.id == method["name"])
            calls.append({"file": file, "line": call.lineno, "local": owner.name, "ownerLine": owner.lineno,
                          "bindings": bind(source, call, method, positions, fields)})
        groups[key] = {"symbol": method["symbol"], "fields": fields, "calls": calls}
    return {"pin": pack["pin"], "builder": sha(Path(__file__).read_bytes().replace(b"\r\n", b"\n")),
            "groups": groups}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="compare without writing")
    options = parser.parse_args()
    result = build()
    path = VENDOR / "saleor-virtual.json"
    if options.check:
        if result != json.loads(path.read_bytes()):
            raise SystemExit("Rebuild vendor/saleor-virtual.json")
    else:
        path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf8", newline="\n")
    print(len(result["groups"]), "parameter groups,", sum(len(g["calls"]) for g in result["groups"].values()),
          "verified call sites", result["pin"])
