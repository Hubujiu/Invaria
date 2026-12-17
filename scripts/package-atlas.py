"""Build the installable Skill and the lightweight, offline Invaria atlas.

Release inputs are explicit. No checkout, npm module, virtual environment,
generated report folder, local config or unreviewed file is recursively copied.
"""
from __future__ import annotations

import argparse
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parents[1]
SKILL = "skills/invaria-flow"
SKILL_FILES = """
SKILL.md agents/openai.yaml requirements-universal.txt
references/architecture.md references/layered.policy.json
references/atlas.md references/formal.md references/graph.md references/graphql.md references/indexing.md
references/native-facts.md references/pr-context.md references/project.md references/universal.md
scripts/context.py references/extensions.md references/context.md references/concurrency.md
references/example/display.flow.json references/example/labels.py references/example/profile.py
scripts/analyze.py scripts/architecture.py scripts/atlas_segments.py scripts/check_graph.py scripts/collect_facts.py
scripts/facts_dispatch.py scripts/facts_go.go scripts/facts_go.py scripts/facts_java.py scripts/facts_native.py
scripts/facts_graphene.py scripts/facts_graphql_sdl.py
scripts/facts_python.py scripts/facts_python_flow.py scripts/facts_python_outcomes.py scripts/facts_python_routes.py
scripts/facts_universal.py scripts/facts_universal_links.py scripts/facts_web.mjs scripts/facts_web.py scripts/syntax_tree.py
scripts/flow_view.py scripts/formal.py scripts/formal_everystate.py scripts/formal_extract.py
scripts/java_index.py scripts/lookup.py scripts/pr_context.py scripts/pr_focus.py scripts/pr_reading.py scripts/project_map.py
scripts/project_receipts.py scripts/python_index.py scripts/scan.py scripts/schema_index.py scripts/source_snapshot.py
templates/atlas.html templates/atlas-segments.js templates/project-map.html
""".split()
EXAMPLES = {
    "pocket-library": "README.md atlas.labels.json borrow.flow.json borrow.mmd giveBack.flow.json giveBack.mmd "
                      "handoff.flow.json handoff.mmd index.html mine.flow.json mine.mmd project.json receipts.json replay.py",
    "ticket-office": "README.md policy.json ticket.labels.json fix.labels.json",
    "rough-model": "broken.json broken.py fixed.json fixed.py labels.json tests/observe.py",
    "rough-python": "atlas.labels.json batch.py counter.py devices.py policy.py",
    "rough-web": "README.md src/desk.mjs src/printer.ts src/rules.ts test/desk.test.mjs",
    "rough-go": "README.md go.mod claim/policy.go desk/issue.go desk/issue_test.go desk/record.go",
    "rough-polyglot": "Booth.cs Desk.java counter.js front.rs kiosk.py queue.go terminal.ts",
    "rough-router": "README.md queue.js route.py rules.py worker.js",
    "rough-graphql": "README.md atlas.labels.json observations.json urls.py roastery/__init__.py "
                     "roastery/archive.py roastery/commands.py roastery/gateway.py roastery/selectors.py "
                     "roastery/desk/__init__.py roastery/desk/catalog.py roastery/desk/counter.py",
    "rough-service": "README.md atlas.labels.json charges/api.ts intake/api.py pickup/api.go pickup/go.mod",
    "stock-java": "Checkout.java Demo.java Stock.java atlas.labels.json reserve.flow.json reserve.mmd",
}
BUNDLES = {
    "vendor/ticket-office.bundle": "bd79399e91ced9eed726bfcb39d811d0d4b22ae868914c30c888533a47533be4",
    "vendor/pocket-library.bundle": "8124a422b233199bd06ca437558316b9bac867c9c3067a03c6be681c42d7efa7",
    "vendor/rough-service.bundle": "29e69c851910ccb09493080f0676202d05dc9671b57a653e8aee570a1b672640",
}
PROJECT_FILES = [
    "atlas.html", "scripts/build-atlas.py", "scripts/evaluate-atlas.py", "scripts/package-atlas.py",
    "scripts/atlas-lock.py", "scripts/evaluate-interfaces.py",
    "model/atlas.md", "model/atlas.lock.json", "model/atlas-benchmark.json", "model/atlas-benchmark.md", "model/atlas-cases.json",
    "model/interface-cases.json", "model/interface-benchmark.md", "model/atlas-service.json", "model/atlas-performance.md",
    "examples/saleor-20058.labels.json", "examples/saleor-full.labels.json", "examples/petclinic-owner.labels.json",
    "scripts/evaluate-graphql.py", "scripts/replay-roast.py", "model/graphql-benchmark.md", "model/graphql-cases.json",
    "model/graphql-public.json",
    "tests/python.mjs", "tests/project-map.test.mjs", "tests/library.browser.mjs",
    "tests/atlas-service.test.mjs", "tests/pr-reading.test.mjs", "tests/atlas-lock.test.mjs",
    "tests/project-receipts.test.mjs", "tests/layer-coverage.test.mjs",
    "tests/formal-model.test.mjs", "tests/formal-scope.test.mjs", "tests/atlas-saleor.acceptance.mjs",
    "tests/http-outcomes.test.mjs",
    "tests/graphene.test.mjs", "tests/graphql-roots.test.mjs", "tests/graphql-sdl.test.mjs",
    "tests/graphql-integration.test.mjs", "tests/graphql.browser.mjs", "tests/graphql-public.acceptance.mjs",
    "tests/syntax-tree.test.mjs", "tests/java-adapter.test.mjs", "tests/java-cst.test.mjs", "tests/flow-java.test.mjs",
    "model/atlas-tree-sitter.md", "tests/java-blind.test.mjs", "tests/tree-sitter-cross.test.mjs",
    "tests/java-reference.acceptance.mjs", "tests/JavaSyntaxReference.java", "tests/java-resolution.test.mjs",
    "tests/facts-universal.test.mjs", "tests/universal-cst.test.mjs", "tests/java-guards.browser.mjs",
    "tests/atlas.test.mjs", "tests/atlas-segments.test.mjs", "tests/atlas.browser.mjs", "tests/atlas-large.browser.mjs",
    *BUNDLES, *(f"examples/{folder}/{file}" for folder, names in EXAMPLES.items() for file in names.split()),
]
LOCK = "model/atlas.lock.json"
GALLERY = "atlas.html"
SOURCE_SCOPES = {"rough-python", "rough-service", "rough-polyglot", "rough-web",
                 "rough-go", "rough-router", "rough-graphql", "stock-java"}
SOURCE_SUFFIXES = set(".py .js .jsx .mjs .cjs .ts .tsx .mts .cts .go .java .rs .cs".split())
README = """# Invaria 功能地图

解压后在现代浏览器中打开 [atlas.html](atlas.html)，可离线查看功能、调用、分支遗漏、变更与模型反例。
[口袋图书馆手工版](examples/pocket-library/index.html) 保留了人工核对的业务图。
[烘焙店](atlas.html?project=graphql#operations) 可以对照两套接口中同名功能指向的代码。
[库存预留](atlas.html?project=stock#flow?f=Stock.java%3A%3AStock.reserve) 可以沿 Java 方法查看实例监视器的边界。

用 Python 3.12 执行 `python -B -X utf8 scripts/atlas-lock.py` 即可离线核对页面和构建输入是否与随包记录相符。
此检查不调用分析器，不会判断规则本身是否正确。

## 分析自己的项目

使用 Python 3.12 和 Git，在本目录执行以下命令。首次构建请指定尚不存在的输出目录。

    python -B -X utf8 skills/invaria-flow/scripts/analyze.py examples/rough-python --out output/first
    python -B -X utf8 skills/invaria-flow/scripts/analyze.py examples/rough-python --verify output/first

打开 `output/first/index.html` 查看结果。把 `examples/rough-python` 换成项目路径即可分析自己的代码。
[使用说明](model/atlas.md) 介绍多语言依赖、分析边界和重建步骤。
[验证记录](model/atlas-benchmark.md) 列出对照样本及结果。
分段大图需要浏览器支持 `DecompressionStream`，详见[大图加载验收](model/atlas-performance.md)。

安装 Skill 时，将 `skills/invaria-flow` 整个目录复制到本地的 `$CODEX_HOME/skills` 下，默认是 `~/.codex/skills`。
本包不含本机工具链、依赖缓存或目标项目的运行环境。
"""


def read_input(root, name):
    path = root / name
    if not path.is_relative_to(root) or path.is_symlink() or path.resolve() != path or not path.is_file():
        raise ValueError(f"Missing or linked release input: {name}")
    with path.open("rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > 16 * 1024 * 1024:
            raise ValueError(f"Unexpected release input: {name}")
        raw = stream.read()
    if name in BUNDLES:
        if sha256(raw).hexdigest() != BUNDLES[name]:
            raise ValueError(f"Unrecognized Git bundle: {name}")
        return raw
    raw.decode("utf-8")
    if b"\r\n" in raw:
        raise ValueError(f"Expected LF line endings: {name}")
    if re.search(rb"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----", raw):
        raise ValueError(f"Private key detected: {name}")
    if name in {"atlas.html", "examples/pocket-library/index.html"}:
        if b"/*PROJECT_DATA*/" in raw or b"default-src 'none'" not in raw or b"</html>" not in raw:
            raise ValueError(f"Expected a populated offline page: {name}")
    return raw


def atlas_input(name):
    """Mirror atlas-lock.py scopes using archive member names, never a checkout scan."""
    path = PurePosixPath(name)
    folder, file = path.parent.as_posix(), path.name
    if name in BUNDLES or name == f"{SKILL}/requirements-universal.txt":
        return True
    if folder == "scripts":
        return file.startswith("build-atlas") and file.endswith(".py")
    if folder == f"{SKILL}/scripts":
        return path.suffix in {".py", ".go", ".mjs"} and file != "formal_extract.py"
    if folder == f"{SKILL}/templates":
        return path.suffix in {".html", ".js"}
    if len(path.parts) < 3 or path.parts[0] != "examples":
        return False
    scope = path.parts[1]
    if len(path.parts) == 3:
        if scope in SOURCE_SCOPES | {"rough-model", "ticket-office", "pocket-library"}:
            if file in {"labels.json", "policy.json"} or file.endswith((".labels.json", ".policy.json")):
                return True
        if scope == "pocket-library":
            return file in {"project.json", "receipts.json"} or file.endswith(".flow.json")
        if scope == "rough-model":
            return file in {"broken.py", "fixed.py", "broken.json", "fixed.json"}
    return scope in SOURCE_SCOPES and (file == "go.mod" or path.suffix.lower() in SOURCE_SUFFIXES)


def validate_atlas_lock(files):
    """Check repository-relative POSIX names and exact member bytes. Return None or raise ValueError."""
    # Include the minimum release set even if both a member and its lock entry disappeared.
    members = set(files) | set(PROJECT_FILES) | {f"{SKILL}/{name}" for name in SKILL_FILES}
    names = sorted(name for name in members if atlas_input(name))
    for name in [LOCK, GALLERY, *names]:
        if not isinstance(files.get(name), bytes):
            raise ValueError(f"Missing atlas release input: {name}")
    current = {"schema": "invaria-atlas-lock/1", "artifact": {GALLERY: sha256(files[GALLERY]).hexdigest()},
               "inputs": {name: sha256(files[name]).hexdigest() for name in names}}
    expected = (json.dumps(current, sort_keys=True, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    if files[LOCK] == expected:
        return
    # Only for diagnostics. A name supplied by the lock is never opened or executed.
    try:
        recorded = json.loads(files[LOCK])
        changed = []
        for section in ("artifact", "inputs"):
            saved, actual = recorded[section], current[section]
            changed.extend(name for name in sorted(saved.keys() | actual.keys())
                           if name not in saved or name not in actual or saved[name] != actual[name])
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
        raise ValueError(f"Invalid atlas lock: {LOCK}") from None
    raise ValueError("Stale atlas or modified lock: " + ", ".join(changed[:12] or [LOCK]))


def archive(prefix, files):
    """Stable member order, timestamps, permissions and compression across builds."""
    buffer = BytesIO()
    with zipfile.ZipFile(buffer, "w") as out:
        for name, data in sorted(files.items()):
            entry = zipfile.ZipInfo(f"{prefix}/{name}", (1980, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | 0o644) << 16
            out.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    with zipfile.ZipFile(buffer) as check:
        if check.testzip() is not None:
            raise ValueError("ZIP CRC verification failed")
    return buffer.getvalue()


def build(root, skill_only=False):
    root = root.resolve(strict=True)
    skill = {name: read_input(root, f"{SKILL}/{name}") for name in SKILL_FILES}
    result = {"Invaria-skill.zip": archive("invaria-flow", skill)}
    if not skill_only:
        project = {name: read_input(root, name) for name in PROJECT_FILES}
        project.update({f"{SKILL}/{name}": raw for name, raw in skill.items()})
        project["README.md"] = README.encode("utf-8")
        validate_atlas_lock(project)
        result["Invaria-atlas.zip"] = archive("Invaria-atlas", project)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT / "output", help="Directory for both ZIP archives.")
    parser.add_argument("--verify", action="store_true", help="Rebuild in memory and compare byte for byte.")
    parser.add_argument("--skill-only", action="store_true", help="Package only skills/invaria-flow.")
    args = parser.parse_args()
    releases = build(ROOT, args.skill_only)
    if args.out.is_symlink():
        raise ValueError("Refusing a linked output directory")
    for name in releases:
        if (args.out / name).is_symlink():
            raise ValueError(f"Refusing a linked archive: {name}")
    if not args.verify:
        args.out.mkdir(parents=True, exist_ok=True)
    for name, raw in releases.items():
        target = args.out / name
        if args.verify:
            if not target.is_file() or target.read_bytes() != raw:
                raise ValueError(f"Missing, stale or modified release: {name}")
        else:
            with tempfile.TemporaryDirectory(dir=args.out, prefix=".package-") as work:
                staged = Path(work) / name
                staged.write_bytes(raw)
                os.replace(staged, target)
        print("Verified" if args.verify else "Built", target, len(raw), "bytes", sha256(raw).hexdigest())


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, zipfile.BadZipFile) as error:
        sys.exit(f"Packaging failed: {error}")
