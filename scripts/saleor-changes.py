"""Build the versioned evidence bundle from a pinned Git object database.

Only two small, explicitly pinned snippets run. No checkout, imports of Saleor,
or execution of code from a workspace, a PR or an input file is needed.
"""
from __future__ import annotations

import ast
import collections
import json
import re
import subprocess
from pathlib import Path
from types import SimpleNamespace as Record

ROOT = Path(__file__).resolve().parents[1]
REPO = ROOT / "output/sources/saleor"
PIN = "b53cd6818e1bfa31037f27285a248bd89aa1dd06"
REVISIONS = {
    "cart": "3d55246dee4755014cf218c08a78d0d61acf3241",
    "stock": "62c1fd378587345ab245bc242baf52456cde7f51",
    "tax": "f2f4d44476e0237916c37ff3cffcda2e8b87af8e",
    "promotion": "d2f08adcb5a3ab90d29ca2b7a4ea35bcadcc2947",
    "notify": "8385ca60ecefa3a068aed3d1a28188e096cdc543",
    "filter": "697574a4c4d9af3add0bbd21b07f86024c89a336",
    "lint": "1d707dcf6127b098c187a181e5ee344017cdb064",
}


def git(*args):
    return subprocess.check_output(["git", "--no-replace-objects", *args], cwd=REPO).decode("utf8")


def invoke_part(statements, **scope):
    code = compile(ast.Module(body=statements, type_ignores=[]), "<pinned Saleor excerpt>", "exec")
    exec(code, scope)
    return scope


def probe_cart(rev):
    path = "saleor/checkout/utils.py"
    nodes = list(ast.walk(ast.parse(git("show", rev + ":" + path))))
    name = "_match_lines_data_to_locked_lines"
    calls = [n for n in nodes if isinstance(n, ast.Expr) and isinstance(n.value, ast.Call)
             and isinstance(n.value.func, ast.Name) and n.value.func.id == name]
    helper = [n for n in nodes if isinstance(n, ast.FunctionDef) and n.name == name]
    decision, = [n for n in nodes if isinstance(n, ast.Assign)
                 and ast.unparse(n).startswith("line = lines_by_id.get(line_data.line_id) if line_data.line_id else None")]
    assert len(calls) == len(helper) <= 1
    rows = []
    for count, force, identifier in [(1, False, None), (0, False, None), (1, True, None),
                                     (2, False, None), (1, False, "1")]:
        incoming = Record(variant_id="v", force_new_line=force, line_id=identifier)
        existing = [Record(pk=i + 1, variant_id="v") for i in range(count)]
        result = invoke_part(
            [*helper, *calls, decision], defaultdict=collections.defaultdict,
            line_data=incoming, checkout_lines_data=[incoming], checkout_lines=existing,
            lines_by_id={str(line.pk): line for line in existing},
        )
        rows.append(dict(existing=count, force=force, explicit=identifier,
                         line=incoming.line_id, update=result["line"] is not None))
    return dict(rows=rows, decision=decision.lineno, hook=calls[0].lineno if calls else None)


class ImmutableQuery(tuple):
    def filter(self, *, discounted_price_dirty):
        return ImmutableQuery(row for row in self if row["dirty"] == discounted_price_dirty)


def probe_filter(rev):
    path = "saleor/product/utils/variant_prices.py"
    tree = ast.parse(git("show", rev + ":" + path))
    branch, = [n for n in ast.walk(tree) if isinstance(n, ast.If) and ast.unparse(n.test) == "only_dirty_products"]
    results = []
    for enabled in [True, False]:
        query = ImmutableQuery([dict(channel="A", dirty=True), dict(channel="B", dirty=False)])
        result = invoke_part([branch], product_channel_listings=query, only_dirty_products=enabled)
        results.append(dict(enabled=enabled, channels=[r["channel"] for r in result["product_channel_listings"]]))
    return dict(rows=results, line=branch.lineno)


def changes(rev):
    git("merge-base", "--is-ancestor", rev, PIN)
    parent, subject, date = git("show", "-s", "--format=%P%n%s%n%cI", rev).strip().splitlines()
    files = []
    for stat in git("diff", "--no-renames", "--numstat", parent, rev).splitlines():
        added, removed, path = stat.split("\t")
        patch = git("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
                    "-U3", parent, rev, "--", path)
        files.append(dict(path=path, add=int(added), delLines=int(removed), patch=patch))
    return dict(base=parent, head=rev, date=date, title=subject, pr=re.findall(r"#(\d+)", subject)[-1], files=files)


if __name__ == "__main__":
    assert git("rev-parse", "HEAD").strip() == PIN
    records = {key: changes(rev) for key, rev in REVISIONS.items()}
    for key, probe in [("cart", probe_cart), ("filter", probe_filter)]:
        records[key]["probe"] = {side: probe(records[key][side]) for side in ["base", "head"]}
    cart = records["cart"]["probe"]
    assert [r["update"] for r in cart["base"]["rows"]] == [False, False, False, False, True]
    assert [r["update"] for r in cart["head"]["rows"]] == [True, False, False, False, True]
    assert records["filter"]["probe"]["head"]["rows"][0]["channels"] == ["A"]
    output = ROOT / "vendor/saleor-changes.json"
    output.write_text(json.dumps({"pin": PIN, "records": records}, ensure_ascii=False, indent=2) + "\n", encoding="utf8")
    print(len(records), "commits,", sum(len(r["files"]) for r in records.values()), "real Git patches,",
          "10 line matching decisions, 4 queryset decisions")
