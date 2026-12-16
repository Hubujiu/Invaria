"""Run only the mapped Saleor tests against a fresh, disposable PostgreSQL.

The source is read by commit, extracted into output/quality-*, and discarded.
No Saleor checkout, database or saved browser record is used as a test target.
Use the Python environment prepared from that commit's locked dev dependencies.
"""
from __future__ import annotations

import argparse
import contextlib
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile
import time
import zipfile

from saleor_database import postgres
from saleor_env import prepare, repo, pin, root

MANIFEST = root / "vendor/saleor-quality.json"
OUTPUT = root / "vendor/saleor-quality-runs.json"
PYTEST_FLAGS = [
    "-o", "addopts=", "--disable-socket", "--allow-hosts=127.0.0.1,::1",
    "--allow-unix-socket", "--record-mode=none", "--ds=saleor.tests.settings",
    "--assert=plain", "-p", "no:cacheprovider", "-p", "no:xdist",
    "-p", "no:xdist.looponfail", "--tb=short", "-q",
]


def digest(path):
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def node_id(test):
    if not re.fullmatch(r"(?:saleor/)(?:\w+/)+test_\w+\.py", test["file"]):
        raise ValueError("Unsafe test path")
    if not re.fullmatch(r"test_\w+", test["name"]):
        raise ValueError("Invalid test name")
    return test["file"] + "::" + test["name"]


def fresh_source(folder, selected):
    archive = folder / "source.zip"
    subprocess.run(["git", "--no-replace-objects", "archive", "--format=zip",
                    "--output=" + str(archive), pin], cwd=repo, check=True)
    tree = folder / "s"
    with zipfile.ZipFile(archive) as archive_file:
        archive_file.extractall(tree)
    for test in selected.values():
        node_id(test)
        actual = (tree / test["file"]).read_text("utf8").splitlines()[test["line"]-1]
        if not actual.startswith("def " + test["name"] + "("):
            raise ValueError("Test mapping does not match pinned source")
    return tree


class Results:
    """Keep only identifiers, duration and phase outcomes, never raw tracebacks."""

    def __init__(self, selected):
        self.nodes = {node_id(t): key for key, t in selected.items()}
        self.observed = {}
        self.phase = {}
        self.failures = {}
        self.by_case = {key: [] for key in selected}
        if len(self.nodes) != len(selected):
            raise ValueError("Duplicate test selector")

    def pytest_collection_finish(self, session):
        for item in session.items:
            short = item.nodeid.partition("[")[0]
            if short not in self.nodes or item.nodeid in self.observed:
                raise RuntimeError("Unexpected test collected")
            key = self.nodes[short]
            row = {"node": item.nodeid, "status": "missing", "ms": 0, "problem": ""}
            self.observed[item.nodeid] = row
            self.phase[item.nodeid] = {}
            self.by_case[key].append(row)

    def pytest_runtest_makereport(self, item, call):
        """Read failure locations before pytest renders the traceback.

        Store neither raw exception text nor local variables. For positional
        checks on order/checkout lines, report only counts or relative positions
        already observed by the test. Never issue an extra query or change time.
        """
        if call.when != "call" or call.excinfo is None:
            return
        for entry in reversed(call.excinfo.traceback):
            if entry.path != item.path:
                continue
            line = entry.lineno + 1
            kind = call.excinfo.type.__name__
            if not re.fullmatch(r"[A-Za-z_]\w{0,72}", kind):
                kind = "Exception"
            detail = f"{kind} · 测试第 {line} 行"
            key = self.nodes[item.nodeid.partition("[")[0]]
            names = entry.frame.f_locals
            if key in {"fulfillInput", "fulfillCreate", "fulfillApproval"}:
                a = names.get("order_line1", names.get("order_line"))
                b = names.get("order_line2")
                if a is not None and b is not None:
                    fields = [vars(a), vars(b)]
                    quantities = [r.get("quantity") for r in fields]
                    if all(type(q) is int for q in quantities):
                        detail += f" · 按顺序读到的订单行数量为 {quantities}"
                    if fields[0].get("created_at") and fields[0]["created_at"] == fields[1].get("created_at"):
                        detail += "，两行创建时间相同"
            elif key == "cartE2E" and isinstance(names.get("checkout_data"), dict):
                lines = names["checkout_data"].get("lines", [])
                keys = [names.get(f"product{i}_variant_id") for i in range(1, 5)]
                if isinstance(lines, list) and all(keys) and all(
                    isinstance(row, dict) and isinstance(row.get("variant"), dict)
                    and row["variant"].get("id") in keys for row in lines
                ):
                    positions = [keys.index(row["variant"]["id"])+1 for row in lines]
                    detail += f" · 按商品准备顺序编号，返回顺序为 {positions}"
            self.failures[item.nodeid] = {"line": line, "problem": detail}
            return

    def pytest_runtest_logreport(self, report):
        row = self.observed[report.nodeid]
        row["ms"] += int(round(report.duration * 1000))
        phase = self.phase[report.nodeid]
        phase[report.when] = report.outcome
        if report.failed:
            row["status"] = "fail" if report.when == "call" else "error"
            row["problem"] = {"setup": "准备出错", "call": "测试失败", "teardown": "清理出错"}[report.when]
            if report.when == "call":
                row.update(self.failures.get(report.nodeid, {}))
        elif report.skipped or hasattr(report, "wasxfail"):
            if row["status"] not in {"fail", "error"}:
                row["status"] = "skip"
                row["problem"] = "跳过或预期失败"
        elif report.when == "teardown" and row["status"] == "missing":
            if all(phase.get(k) == "passed" for k in ("setup", "call", "teardown")):
                row["status"] = "pass"

    def cases(self):
        results = {}
        for key, rows in self.by_case.items():
            statuses = [row["status"] for row in rows]
            if not rows or "missing" in statuses:
                raise RuntimeError("Incomplete execution for " + key)
            status = next(s for s in ("error", "fail", "skip", "pass") if s in statuses)
            results[key] = {
                "status": status, "count": len(rows), "passed": statuses.count("pass"),
                "failed": statuses.count("fail"), "errors": statuses.count("error"),
                "skipped": statuses.count("skip"), "ms": sum(r["ms"] for r in rows),
                "items": rows,
            }
        return results

    def pytest_runtest_call(self, item):
        # Observe that the first DB-backed test uses Django's test database,
        # with migrations run (not --nomigrations or a reused database).
        if hasattr(self, "migrations"):
            return
        from django.db import connection
        if connection.connection is None:
            return
        with connection.cursor() as cur:
            cur.execute("SELECT current_database(), COUNT(*) FROM django_migrations")
            database, self.migrations = cur.fetchone()
        if database != "test_postgres" or self.migrations < 1:
            raise RuntimeError("Unexpected test database")


def run(tree, url, selected):
    prepare(path=tree, database=url, tests=True)
    import django
    import pytest
    import psycopg

    with psycopg.connect(url) as db:
        version = db.execute("SHOW server_version").fetchone()[0].split()[0]
    django.setup()
    import saleor.urls  # noqa: F401  GraphQL types load before migration imports
    from django.db import connections

    for connection in connections.all():
        opts = connection.settings_dict
        if opts["HOST"] != "127.0.0.1" or str(opts["PORT"]) != url.split(":")[-1].split("/")[0]:
            raise RuntimeError("Only disposable connections can be used")

    observer = Results(selected)
    try:
        code = pytest.main([*PYTEST_FLAGS, *observer.nodes], plugins=[observer])
    finally:
        connections.close_all()

    if code not in (0, 1):
        raise RuntimeError("pytest did not complete, exit code " + str(code))
    cases = observer.cases()
    counts = {k:sum(c[k] for c in cases.values()) for k in ("passed", "failed", "skipped", "errors")}
    if (code == 0) != (counts["failed"] == counts["errors"] == 0):
        raise RuntimeError("Inconsistent result and exit code")
    return {
        "engine": f"Python {platform.python_version()} · Django {django.get_version()} · PostgreSQL {version} · pytest {pytest.__version__}",
        "clock": {"platform": platform.system(), "implementation": time.get_clock_info("time").implementation,
                  "resolutionMs": time.get_clock_info("time").resolution * 1000},
        "mode": "完整迁移 · 独立临时数据库",
        "migrations": observer.migrations,
        "functions": len(cases), "total": sum(counts.values()), **counts,
        "exitCode": int(code), "cases": cases,
    }


def history_entry(previous):
    """A compact account of prior outcomes without expanding passed parameters."""
    failures = []
    for key, case in previous["cases"].items():
        for row in case["items"]:
            if row["status"] != "pass":
                entry = {"id": key, "node": row["node"], "status": row["status"],
                         "problem": row["problem"]}
                if "line" in row:
                    entry["line"] = row["line"]
                failures.append(entry)
    return {
        **{key: previous[key] for key in ("at", "total", "passed", "failed", "skipped", "errors", "runnerHash")},
        "source": "pytest-reports", "failures": failures,
    }


def history_for(result):
    """Keep comparable prior runs only. Always execute every selected test."""
    if not OUTPUT.is_file():
        return []
    previous = json.loads(OUTPUT.read_text("utf-8"))
    keys = ("pin", "manifestHash", "engine", "mode", "migrations", "functions")
    if any(result.get(k) != previous.get(k) for k in keys):
        return []
    def selectors(report):
        return {(key, row["node"]) for key, case in report["cases"].items() for row in case["items"]}

    expected = selectors(result)
    if expected != selectors(previous):
        return []
    history = [*previous.get("history", []), history_entry(previous)]
    for run in history:
        changes = run["failures"]
        seen = {(row["id"], row["node"]) for row in changes}
        if not seen <= expected or len(seen) != len(changes):
            raise ValueError("Unknown or duplicate selector in saved history")
        if run["total"] != len(expected) or run["passed"] != len(expected)-len(changes):
            raise ValueError("Inconsistent prior totals")
        for status, field in (("fail", "failed"), ("skip", "skipped"), ("error", "errors")):
            if sum(row["status"] == status for row in changes) != run[field]:
                raise ValueError("Prior outcomes do not match totals")
    return history


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--pg-bin", type=Path, default=root / "output/pg-15/package/native/bin")
    opts = parser.parse_args()
    pg_bin = opts.pg_bin.resolve(strict=True)
    if not __debug__:
        raise RuntimeError("Python assertions must be enabled")
    for name in ("PYTEST_ADDOPTS", "PYTEST_PLUGINS", "PYTEST_XDIST_AUTO_NUM_WORKERS",
                 "PYTEST_DISABLE_PLUGIN_AUTOLOAD", "PGSERVICE", "PGOPTIONS", "PGHOSTADDR"):
        os.environ.pop(name, None)
    manifest = json.loads(MANIFEST.read_text("utf-8"))
    if manifest["pin"] != pin or len(manifest["tests"]) != 67:
        raise RuntimeError("Unexpected test catalog or snapshot")

    started = time.monotonic()
    scripts = [Path(__file__), root/"scripts/saleor_database.py", root/"scripts/saleor_env.py"]
    hashes = {p.name:digest(p) for p in [MANIFEST, *scripts]}
    print("Extracting the pinned Git tree", flush=True)
    with tempfile.TemporaryDirectory(dir=root/"output", prefix="quality-run-") as name:
        folder = Path(name)
        tree = fresh_source(folder, manifest["tests"])
        print("Running mapped test selectors with a fresh PostgreSQL cluster", flush=True)
        with postgres(pg_bin) as url, contextlib.chdir(tree):
            # Raw Django output may contain local paths, keys, or fixture values.
            # Preserve only structured results and never put logs in the package.
            with (folder/"run.log").open("w", encoding="utf-8") as output:
                with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                    report = run(tree, url, manifest["tests"])
            if report["exitCode"]:
                for key, case in report["cases"].items():
                    if case["status"] != "pass":
                        print(key, case["status"], flush=True)
    if hashes != {p.name:digest(p) for p in [MANIFEST, *scripts]}:
        raise RuntimeError("Inputs changed during execution")
    result = {
        "pin": pin, "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "manifestHash": hashes[MANIFEST.name], "runnerHash": hashes["prove-quality.py"],
        "inputs": hashes, "elapsedMs": round((time.monotonic() - started)*1000),
        "flags": PYTEST_FLAGS,
        **report,
    }
    result["history"] = history_for(result)
    OUTPUT.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n",
                      encoding="utf-8", newline="\n")
    print(f"{result['passed']}/{result['total']} passed, {result['failed']} failed, "
          f"{result['errors']} errors, {result['skipped']} skipped", flush=True)
    return report["exitCode"]


if __name__ == "__main__":
    sys.exit(main())
