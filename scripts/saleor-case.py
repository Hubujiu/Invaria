"""Reproduce Saleor #19876 against Django ORM fields on a private SQLite database.

Only the Git blobs pinned below can be parsed into executable functions. Original
aggregation methods and the test body are retained. The fixture has exactly two
eligible stocks, no allocations and no other reservations. It is not the complete
Saleor application or its Postgres/Redis test environment.
"""
from __future__ import annotations

import ast
from datetime import datetime, timezone
from hashlib import sha256
from itertools import product
import json
from pathlib import Path
import platform
import sqlite3
import subprocess
import sys
from types import SimpleNamespace
from typing import cast

import django
from django.conf import settings
from django.db import connection, models
from django.db.models import F, OuterRef, QuerySet, Subquery, Sum
from django.db.models.functions import Coalesce
from django.test.utils import CaptureQueriesContext


root = Path(__file__).resolve().parents[1]
repo = root / "output/sources/saleor"
commit = "62c1fd378587345ab245bc242baf52456cde7f51"
base = "e6f8775128e419e84555af85edc9841166404aaf"
path = "saleor/warehouse/availability.py"
tests_path = "saleor/warehouse/tests/test_stock_availability.py"
model_path = "saleor/warehouse/models.py"
case_name = "test_get_available_quantity_with_equal_quantities_in_different_stocks"
blobs = {
    "before": "c45ffef268cf86920ff697850e2ecbe5568f199e",
    "after": "b087b850dbae284146548ad4f93f7010a6d90d35",
    "model": "7a5ee4ef02b00efcf838379758198feb62ad63ef",
    "test": "c3189a00558da84ca0a231b44398f38f5b6ff245",
}


def git(*args):
    return subprocess.check_output(["git", "--no-replace-objects", *args], cwd=repo).decode("utf-8")


def pinned(key, rev, file):
    if git("rev-parse", f"{rev}:{file}").strip() != blobs[key]:
        raise RuntimeError("Unexpected source revision")
    return git("cat-file", "blob", blobs[key])


def function(tree, name):
    return next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == name)


def compiled(nodes, filename):
    # Compile the selected definitions, preserving the exact statements and line numbers.
    module = ast.Module(nodes, type_ignores=[])
    return compile(module, filename, "exec", optimize=0)


settings.configure(
    SECRET_KEY="local-orm-check",
    INSTALLED_APPS=["django.contrib.contenttypes"],
    DATABASES={"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}},
    DATABASE_CONNECTION_DEFAULT_NAME="default",
)
django.setup()


class Variant(models.Model):
    track_inventory = True

    class Meta:
        app_label = "contenttypes"
        db_table = "variant"


class Warehouse(models.Model):
    class Meta:
        app_label = "contenttypes"
        db_table = "warehouse"


class StockQuerySet(models.QuerySet):
    def get_variant_stocks(self, channel_slug, variant, **kwargs):
        # Both warehouses in this fixture are eligible for the user's channel/country.
        return self.filter(variant=variant)


class Stock(models.Model):
    warehouse = models.ForeignKey(Warehouse, on_delete=models.CASCADE)
    variant = models.ForeignKey(Variant, on_delete=models.CASCADE, related_name="stocks")
    quantity = models.IntegerField(default=0)
    objects = StockQuerySet.as_manager()

    class Meta:
        app_label = "contenttypes"
        db_table = "stock"


class Allocation(models.Model):
    stock = models.ForeignKey(Stock, on_delete=models.CASCADE, related_name="allocations")
    quantity_allocated = models.IntegerField()

    class Meta:
        app_label = "contenttypes"
        db_table = "allocation"


class InsufficientStock(Exception):
    pass


def execute():
    for model in (Variant, Warehouse, Stock, Allocation):
        with connection.schema_editor() as editor:
            editor.create_model(model)
    variant = Variant.objects.create()
    stocks = [Stock.objects.create(warehouse=Warehouse.objects.create(), variant=variant) for _ in range(2)]
    config = SimpleNamespace(slug="main")
    model_text = pinned("model", commit, model_path)
    klass = next(n for n in ast.parse(model_text).body if isinstance(n, ast.ClassDef) and n.name == "StockQuerySet")
    query_method = function(klass, "annotate_available_quantity")
    context = dict(
        Stock=Stock, Allocation=Allocation, StockQuerySet=StockQuerySet, StockWithAvailableQuantity=Stock,
        cast=cast, F=F, QuerySet=QuerySet, OuterRef=OuterRef, Subquery=Subquery, Sum=Sum, Coalesce=Coalesce,
        settings=settings, COUNTRY_CODE="US", InsufficientStock=InsufficientStock, InsufficientStockData=dict,
    )
    exec(compiled([query_method], model_path), context)
    StockQuerySet.annotate_available_quantity = context["annotate_available_quantity"]
    test_text = pinned("test", commit, tests_path)
    test = function(ast.parse(test_text), case_name)
    params = ast.literal_eval(test.decorator_list[0].args[1])
    test.decorator_list = []  # Feed the upstream parameter table directly, without pytest collection.
    report = {
        "commit": commit, "base": base, "blobs": blobs, "path": path, "testPath": tests_path,
        "at": datetime.now(timezone.utc).isoformat(), "python": platform.python_version(),
        "django": django.get_version(), "sqlite": sqlite3.sqlite_version,
        "runner": sha256(Path(__file__).read_bytes()).hexdigest(),
        "diff": git("diff", "--no-color", "--no-ext-diff", base, commit, "--", path, tests_path),
        "testName": case_name, "testLine": test.lineno, "cases": [], "matrix": {},
    }
    for key, rev in (("before", base), ("after", commit)):
        src = ast.parse(pinned(key, rev, path))
        bodies = [function(src, name) for name in ("_get_available_quantity", "get_available_quantity", "check_stock_quantity")]
        namespace = context.copy()
        exec(compiled(bodies, path), namespace)
        exec(compiled([test], tests_path), namespace)
        available = namespace["get_available_quantity"]
        check = namespace["check_stock_quantity"]
        for index, (name, pair, requested, expected) in enumerate(params):
            if key == "before":
                report["cases"].append(dict(stock=pair, requested=requested, expected=expected))
            result = {}
            try:
                namespace[case_name](name, pair, requested, expected, variant, config)
                result["status"] = "pass"
            except AssertionError:
                result["status"] = "fail"
            with CaptureQueriesContext(connection) as queries:
                value = available(variant, "US", config.slug, calculate_stocks_with_shipping_zones=True)
            result["observed"] = value
            result["sql"] = queries[-1]["sql"]
            try:
                check(variant, "US", config.slug, requested, include_shipping_zones=True)
                result["accepted"] = True
            except InsufficientStock:
                result["accepted"] = False
            report["cases"][index][key] = result
        # A separately labelled input sweep, not additional upstream tests.
        cells = []
        for a, b in product(range(7), repeat=2):
            for stock, value in zip(stocks, (a, b)):
                stock.quantity = value
                stock.save(update_fields=["quantity"])
            cells.append(available(variant, "US", config.slug, calculate_stocks_with_shipping_zones=True))
        report["matrix"][key] = cells
    states = [[c[k]["status"] for c in report["cases"]] for k in ("before", "after")]
    if states != [["pass","fail"],["pass","pass"]] or report["matrix"]["after"] != [a+b for a,b in product(range(7), repeat=2)]:
        raise RuntimeError("Unexpected regression result")
    return report


if __name__ == "__main__":
    data = execute()
    if "--json" in sys.argv:
        print(json.dumps(data, separators=(",", ":")))
    else:
        (root / "vendor/saleor-case.json").write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
        for case in data["cases"]:
            print(case["stock"], "expected",case["expected"], "before",case["before"]["observed"],
                  case["before"]["status"], "after",case["after"]["observed"], case["after"]["status"])
        for side in ("before", "after"):
            mismatches = sum(x != (i // 7 + i % 7) for i, x in enumerate(data["matrix"][side]))
            print(side, "mismatches", mismatches, "/ 49")
