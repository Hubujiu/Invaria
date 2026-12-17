"""Assemble the offline demonstration from pinned examples via the public analysis pipeline."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
EXAMPLES = ROOT / "examples"
sys.path.insert(0, str(ROOT/"skills/invaria-flow/scripts"))

from analyze import build, render
from source_snapshot import digest


def clone_bundle(workspace, name):
    dest = workspace/name
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0",
               GIT_ALLOW_PROTOCOL="file")
    subprocess.run(["git", "-c", "core.hooksPath="+os.devnull, "clone", "--no-checkout", "--template=",
                    "--quiet", str(ROOT/"vendor"/(name+".bundle")), str(dest)], env=env, check=True)
    return dest


def gallery(workspace, core=False, checker=None):
    result = []
    def add(key, title, repo, **options):
        args = dict(repo=repo, title=title, include=[], exclude=[], entry=[], head=None, base=None, model=[],
                    everystate=None, engine="native", policy=None, labels=None, context=2, facts_only=False)
        scratch = workspace / ("build-"+key)
        scratch.mkdir()
        data, _, summary = build(SimpleNamespace(**(args | options)), scratch)
        if data["skipped"]:
            raise ValueError(f"{key}: skipped source files. Install the documented parsers or use --core.")
        result.append(dict(id=key, title=title, data=data))
        print(key, summary["pin"][:8], "functions", summary["functions"], "findings", summary["findings"])
        return data

    tickets = clone_bundle(workspace, "ticket-office")
    names = EXAMPLES/"ticket-office"
    configs = dict(policy=names/"policy.json", entry=["counter.py::purchase", "counter.py::available"])
    first = "56e0d374b4059ebe0927651818f345d9ccb34052"
    second = "31e04f4a40aac9ffb2f490f5e2105f6304ee2fd4"
    last = "961dce7316bfaa7337bbc8f6db6319eedf5c1efb"
    add("ticket", "夜场票务 · 新增候补", tickets, base=first, head=second, labels=names/"ticket.labels.json", **configs)
    add("fix", "夜场票务 · 修复后", tickets, base=second, head=last, labels=names/"fix.labels.json", **configs)
    library = clone_bundle(workspace, "pocket-library")
    library_files = EXAMPLES/"pocket-library"
    add("library", "口袋图书馆", library, base="6168b3424874da4384fb028c61ede97bfc08fb27",
        head="09f17b1c797bf67c61ca1bfde7a254a1d40fa4cf", labels=library_files/"atlas.labels.json",
        observations=(library_files/"project.json", library_files/"receipts.json"))
    parcel = EXAMPLES/"rough-python"
    add("parcel", "包裹分拣", parcel, labels=parcel/"atlas.labels.json",
        entry=["counter.py::sort_parcel", "counter.py::sort_checked", "counter.py::sort_with_fallback", "batch.py::process"])
    seat = EXAMPLES/"rough-model"
    add("seat", "预订最后一个座位", seat, include=["broken.py", "fixed.py"], labels=seat/"labels.json",
        model=[seat/"broken.json", seat/"fixed.json"], everystate=checker)
    coffee = EXAMPLES/"rough-graphql"
    add("graphql", "烘焙店 · 两套 GraphQL 接口", coffee, labels=coffee/"atlas.labels.json")
    if not core:
        device_files = EXAMPLES/"rough-service"
        devices = add("service", "旧设备回收站", clone_bundle(workspace, "rough-service"),
                      base="a3ca1e75f4665a50a2bc4b7f0104214c533b5c81",
                      head="b0aa8cd32354a46ea621d528cc6208cad0ddb6a7",
                      labels=device_files/"atlas.labels.json")
        for name, expected in devices["sources"].items():
            if digest((device_files/name).read_bytes()) != expected:
                raise ValueError(f"Device example and PR head disagree on {name}")
        add("languages", "七种语言 · 取号机", EXAMPLES/"rough-polyglot", engine="auto")
        add("web", "借阅终端 · JS 与 TS", EXAMPLES/"rough-web", engine="native")
        add("go", "业务受理 · Go", EXAMPLES/"rough-go", engine="native")
        add("router", "派送与队列 · 限定输入", EXAMPLES/"rough-router", engine="native")
        stock = EXAMPLES/"stock-java"
        add("stock", "库存预留 · Java 实例锁", stock, engine="auto", labels=stock/"atlas.labels.json",
            entry=["Checkout.java::Checkout.submit", "Stock.java::Stock.reserve", "Stock.java::Stock.available"])
    return dict(schema="invaria-gallery/1", projects=result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--core", action="store_true", help="Only the Python examples. No optional dependencies.")
    parser.add_argument("--everystate", type=Path, help="Cross-check the seat models using a verified binary.")
    parser.add_argument("--verify", action="store_true", help="Rebuild in isolation and compare with the saved gallery.")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    dest = args.output or ROOT / ("output/atlas-core.html" if args.core else "atlas.html")
    with tempfile.TemporaryDirectory(prefix="invaria-atlas-") as tmp:
        payload = gallery(Path(tmp), args.core, args.everystate)
    raw = render(payload)
    if args.verify:
        if not dest.is_file() or dest.is_symlink() or dest.read_bytes() != raw:
            raise ValueError("Stale gallery. Check program files, scope, solver, translations, parser versions and template.")
    else:
        dest.parent.mkdir(exist_ok=True, parents=True)
        with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as f:
            f.write(raw)
        os.replace(f.name, dest)
    print("Verified" if args.verify else "Built", dest, digest(raw))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, RuntimeError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc))
