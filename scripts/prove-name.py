"""Verify a single fixed teaching patch, never submitted patch contents.

Use two fresh Django processes and a single disposable PostgreSQL cluster.
The second process sees the same unchanged migrations. No checkout is edited.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

from saleor_database import postgres
from saleor_env import pin, prepare, root

here = Path(__file__).resolve()
helper = runpy.run_path(str(here.with_name("prove-quality.py")))
patch_file = root / "examples/product-name.diff"
probe = here.with_name("product-probe.py")


def child():
    url = sys.stdin.readline().strip()
    tree = Path.cwd()
    prepare(tree, database=url, tests=True)
    import django
    import pytest
    django.setup()
    import saleor.urls  # noqa: F401
    from django.db import connections
    try:
        for db in connections.all():
            assert db.settings_dict["HOST"] == "127.0.0.1"
            assert str(db.settings_dict["PORT"]) == url.rsplit(":", 1)[-1].split("/")[0]
        result = pytest.main([
            *helper["PYTEST_FLAGS"], "--reuse-db",
            "saleor/graphql/product/tests/mutations/test_invaria_product_probe.py",
        ])
        assert result == 0, result
    finally:
        connections.close_all()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--pg-bin", type=Path, default=root/"output/pg-15/package/native/bin")
    options = parser.parse_args()
    payload = json.loads((root/"vendor/saleor-interfaces.json").read_text("utf8"))
    assert payload["pin"] == pin
    # Only the known literal replacement is permitted, even if a user later
    # edits the example file. Never apply an imported patch to this tree.
    patch_hash = helper["digest"](patch_file)
    assert patch_hash == "3fd81e1e2aa45577912f5609d486ca0c0c0172f8848c158d9cfd665b40c95d60"
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PG", "PYTEST_"))}
    result = {"pin": pin, "patchHash": patch_hash, "at": datetime.now(timezone.utc).isoformat(),
              "inputs": {path.name: helper["digest"](path) for path in (
                  here, probe, here.with_name("prove-quality.py"), here.with_name("saleor_env.py"),
                  here.with_name("saleor_database.py"), root/"vendor/saleor-interfaces.json")}}
    with tempfile.TemporaryDirectory(dir=root/"output", prefix="probe-name-") as tmp, postgres(options.pg_bin) as url:
        tree = helper["fresh_source"](Path(tmp), {})
        folder = tree/"saleor/graphql/product/tests/mutations"
        (folder/"document.graphql").write_text(payload["ops"]["productCreate"]["request"], "utf8")
        (folder/"test_invaria_product_probe.py").write_bytes(probe.read_bytes())
        model = tree/"saleor/product/models.py"
        lines = model.read_text("utf8").splitlines(keepends=True)
        assert lines[186].strip() == "name = models.CharField(max_length=250)"
        for side in ("before", "after"):
            if side == "after":
                lines[186] = lines[186].replace("max_length=250", "max_length=120")
                model.write_text("".join(lines), encoding="utf8", newline="\n")
            print("Running isolated productCreate", side, flush=True)
            subprocess.run([sys.executable, "-B", "-X", "utf8", here, "--child"], cwd=tree, env=env,
                           input=(url+"\n").encode(), check=True)
            result[side] = json.loads((folder/"report.json").read_text("utf8"))
            (folder/"report.json").unlink()
    assert result["before"]["modelLimit"] == 250 and result["after"]["modelLimit"] == 120
    output = root/"vendor/saleor-name-proof.json"
    output.write_text(json.dumps(result, ensure_ascii=False, indent=2)+"\n", encoding="utf8", newline="\n")
    print("Wrote", output.name)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Assertions required")
    if sys.argv[1:] == ["--child"]:
        child()
    else:
        main()
