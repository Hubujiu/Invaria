"""Rerun five unstable Saleor selectors with controlled line timestamps and UUID ordering.

The selected upstream tests, assertions, ORM ordering and checkout/fulfillment
implementations are unchanged. This intervention is not an ordinary pytest run.
"""
import argparse
import contextlib
from datetime import timedelta
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
from uuid import UUID

from saleor_database import postgres
from saleor_env import pin, prepare, root

HERE = Path(__file__).resolve()
QUALITY = runpy.run_path(str(HERE.with_name("prove-quality.py")))
SELECTED = {"cartE2E": 142, "fulfillInput": 127, "fulfillCreate": 36, "fulfillApproval": 114}
CONDITIONS = ("distinct-forward", "distinct-reverse", "tied-forward", "tied-reverse")
ADDED = tuple("added-" + key for key in CONDITIONS)


def run(tree, url, selected):
    prepare(tree, database=url, tests=True)
    import django
    import pytest
    import psycopg

    django.setup()
    import saleor.urls
    from django.db import connections
    from saleor.checkout.models import CheckoutLine
    from saleor.order.models import OrderLine
    if not Path(saleor.urls.__file__).is_relative_to(tree):
        raise RuntimeError("Expected archived Saleor source")
    for db in connections.all():
        if db.settings_dict["HOST"] != "127.0.0.1" or str(db.settings_dict["PORT"]) != url.rsplit(":", 1)[1].split("/")[0]:
            raise RuntimeError("Expected disposable PostgreSQL")
    with psycopg.connect(url) as pg:
        version = pg.execute("SHOW server_version").fetchone()[0].split()[0]

    class Matrix(QUALITY["Results"]):
        def __init__(self):
            super().__init__(selected)
            self.conditions = {}

        def pytest_generate_tests(self, metafunc):
            controls = CONDITIONS + ADDED if metafunc.function.__name__ == selected["cartE2E"]["name"] else CONDITIONS
            metafunc.parametrize("line_order", controls, indirect=True)

        @pytest.fixture(autouse=True)
        def line_order(self, request, monkeypatch):
            case = request.node.nodeid
            key = self.nodes[case.partition("[")[0]]
            model = CheckoutLine if key == "cartE2E" else OrderLine
            if tuple(model._meta.ordering) != ("created_at", "id"):
                raise RuntimeError("Unexpected line ordering")
            added = request.param in ADDED
            condition = request.param.removeprefix("added-")
            tied, reverse = condition.startswith("tied-"), condition.endswith("-reverse")
            size = 4 if added else 2
            identifiers = []
            default_id = model._meta.pk.get_default
            created_at = model._meta.get_field("created_at")
            save_date = created_at.pre_save
            rows = []

            def assign_id():
                i = len(identifiers)
                if i >= size:
                    return default_id()
                position = size * 2 - 3 - i if reverse and i >= size-2 else i
                identifiers.append(UUID(int=100000 + position, version=4))
                return identifiers[-1]

            def assign_time(instance, add):
                stamp = save_date(instance, add)
                if add and len(rows) < size:
                    if rows:
                        # Keep the initial pair ordered when isolating the later add-lines call.
                        step = 0 if tied and len(rows) == size-1 else 1
                        stamp = rows[-1][0] + timedelta(microseconds=step)
                        instance.created_at = stamp
                    rows.append((stamp, instance.pk))
                return stamp

            monkeypatch.setattr(model._meta.pk, "get_default", assign_id)
            monkeypatch.setattr(created_at, "pre_save", assign_time)
            yield
            if (len(rows) != size or [r[1] for r in rows] != identifiers or
                    (rows[-2][0] == rows[-1][0]) != tied or (rows[-2][1] > rows[-1][1]) != reverse):
                raise RuntimeError("Line setup did not match "+case)
            node = self.nodes_by_key[key]
            if key == "fulfillInput":
                node += "[" + str(request.node.callspec.params["fulfillment_auto_approve"]) + "]"
            self.conditions[case] = (request.param, node)

    probe = Matrix()
    probe.nodes_by_key = {key: node for node, key in probe.nodes.items()}
    try:
        code = pytest.main([*QUALITY["PYTEST_FLAGS"], *probe.nodes], plugins=[probe])
    finally:
        connections.close_all()
    if code not in (0, 1):
        raise RuntimeError(f"pytest did not complete ({code})")
    cases = {condition: [] for condition in CONDITIONS + ADDED}
    for key, result in probe.cases().items():
        for row in result["items"]:
            condition, node = probe.conditions[row["node"]]
            cases[condition].append(dict(id=key, node=node, status=row["status"],
                                         line=row.get("line"), problem=row["problem"]))
    for condition, rows in cases.items():
        added = condition in ADDED
        failed = condition.endswith("tied-reverse")
        count = 1 if added else 5
        if len(rows) != count or len({row["node"] for row in rows}) != count:
            raise AssertionError("Missing test selector")
        for row in rows:
            line = 181 if added else SELECTED[row["id"]]
            if row["status"] != ("fail" if failed else "pass") or (failed and row["line"] != line):
                raise AssertionError(f"Recheck {condition} {row['id']} {row['status']} L{row['line']}")
            positions = "[1, 2, 4, 3]" if added else "[2, 1]" if row["id"] == "cartE2E" else "[2, 3]"
            if failed and positions not in row["problem"]:
                raise AssertionError("Unexpected failure location or item order")
    return dict(cases=cases, engine=f"PostgreSQL {version} · Django {django.get_version()} · pytest {pytest.__version__}",
                migrations=probe.migrations, flags=QUALITY["PYTEST_FLAGS"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-bin", type=Path, required=True)
    pg_bin = parser.parse_args().pg_bin.resolve(strict=True)
    for name in ("PYTEST_ADDOPTS", "PYTEST_PLUGINS", "PYTEST_DISABLE_PLUGIN_AUTOLOAD", "PGSERVICE", "PGOPTIONS", "PGHOSTADDR"):
        os.environ.pop(name, None)
    manifest = json.loads(QUALITY["MANIFEST"].read_text("utf8"))
    if manifest["pin"] != pin:
        raise RuntimeError("Unexpected test catalog")
    selected = {key: manifest["tests"][key] for key in SELECTED}
    inputs = [HERE, QUALITY["MANIFEST"], *(HERE.with_name(name) for name in (
        "prove-quality.py", "saleor_database.py", "saleor_env.py"))]
    hashes = {path.relative_to(root).as_posix(): QUALITY["digest"](path) for path in inputs}
    with tempfile.TemporaryDirectory(dir=root/"output", prefix="line-order-") as name:
        folder = Path(name)
        tree = QUALITY["fresh_source"](folder, selected)
        print("Checking four ordering conditions on a fresh cluster", flush=True)
        with postgres(pg_bin) as url, contextlib.chdir(tree), (folder/"run.log").open("w", encoding="utf8") as out:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                report = run(tree, url, selected)
    if any(QUALITY["digest"](root/file) != value for file, value in hashes.items()):
        raise RuntimeError("Proof inputs changed")
    result = dict(pin=pin, inputs=hashes, **report)
    dest = root/"vendor/saleor-ordering.json"
    dest.write_text(json.dumps(result, ensure_ascii=False, indent=2)+"\n", encoding="utf8", newline="\n")
    print(report["engine"], "verified five selectors and a separate add-lines trial in each of four conditions")


if __name__ == "__main__":
    sys.exit(main())
