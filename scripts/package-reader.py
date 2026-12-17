"""Build and smoke-test independent Skill, offline reader, report and toolkit releases."""

from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
import posixpath
import re
import shutil
import subprocess
import sys
import tempfile
from zipfile import ZipFile

from release_zip import ReleaseZip

ROOT = Path(__file__).resolve().parents[1]
SKILL = "invaria-flow"
TOOLKIT = "Invaria-Toolkit"
READER = "Invaria-Reader.html"
REVIEW = "Invaria-Review.html"
REPORT = "Invaria-evaluation.md"
LINK = re.compile(r"\[([^]\n]+)\]\(([^)\n]+)\)")

# Explicit allowlists keep local target projects, caches and evidence from the
# optional commerce demo out of both lightweight archives.
SKILL_FILES = """
SKILL.md agents/openai.yaml
references/graph.md references/context.md references/indexing.md
references/concurrency.md references/extensions.md
references/example/labels.py references/example/profile.py references/example/display.flow.json
scripts/check_graph.py scripts/context.py scripts/scan.py scripts/lookup.py
scripts/java_index.py scripts/python_index.py scripts/schema_index.py
""".split()
READER_FILES = """
lib/atlas.mjs lib/atlas-links.mjs scripts/atlas.mjs scripts/atlas-evaluation.mjs scripts/atlas-probes.mjs scripts/atlas-review.mjs
scripts/build-atlas.mjs scripts/reader-assets.mjs scripts/get-tlc.mjs
ui/primitives.js ui/atlas.js ui/atlas.css ui/atlas-init.js ui/base.css ui/index.html ui/mark.svg
ui/atlas-links.js ui/atlas-links.css
vendor/icons.json vendor/inter.woff2 vendor/noto-sc.woff2
vendor/INTER-LICENSE vendor/LUCIDE-LICENSE vendor/NOTO-LICENSE
tests/atlas-evaluation.test.mjs tests/atlas-browser.py tests/formal.test.mjs tests/formal-browser.py
tests/atlas-review.test.mjs tests/atlas-review-browser.py
tests/atlas-links.test.mjs tests/atlas-links-browser.py
docs/atlas/questions.json docs/atlas/ratings.json docs/atlas/trial/README.md docs/atlas/trial/follow-up.md
docs/atlas/reader.md docs/atlas/links.md docs/atlas/measurements.md docs/atlas/evaluation.md
examples/lens-atomic.mjs formal/view.js formal/view.css formal/README.md
formal/static.mjs formal/effects.mjs formal/model.mjs formal/inputs.mjs
formal/graph.mjs formal/generate.mjs formal/evidence/orbit.json formal/evidence/tlc.json
formal/spec/SharedLimit.tla formal/spec/base.cfg formal/spec/cas.cfg
formal/spec/fixed.cfg formal/spec/risk.cfg formal/spec/split.cfg
""".split()


def copy_file(base, dest, name):
    path = base / name
    if path.resolve() != path or not path.is_file() or not path.is_relative_to(base):
        raise ValueError(f"Missing or invalid source file: {name}")
    (dest / name).parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(path, dest / name)


def toolkit_files():
    yield from READER_FILES
    cases = json.loads((ROOT / "docs/atlas/questions.json").read_text("utf-8"))
    for key in cases:
        if not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_-]{0,95}", key):
            raise ValueError(f"Unexpected graph id: {key}")
        yield f"examples/atlas/{key}.flow.json"
        yield f"vendor/atlas/{key}.json"
        guide = "scau" if key.startswith("scau-") else key
        yield f"docs/atlas/{guide}.md"
    # The immutable study inputs and answers have independent manifests.
    for source in ("trial/SHA256SUMS", "trial/follow-up.sha256", "round-1/SHA256SUMS",
                   "round-2/SHA256SUMS", "round-3/SHA256SUMS"):
        manifest = f"docs/atlas/{source}"
        yield manifest
        for line in (ROOT / manifest).read_text("utf-8").splitlines():
            digest, name = line.split("  ", 1)
            if not re.fullmatch(r"(study[1-4]/)?[a-zA-Z0-9_-]+(?:\.flow)?\.(md|txt|json|sha256)", name):
                raise ValueError(f"Unexpected entry in {manifest}: {name}")
            path = posixpath.join(posixpath.dirname(manifest), name)
            if sha256((ROOT / path).read_bytes()).hexdigest() != digest:
                raise ValueError(f"Study evidence drift: {path}")
            yield path


def check_links(folder):
    for doc in folder.rglob("*.md"):
        for _, href in LINK.findall(doc.read_text("utf-8")):
            if href.startswith(("https://", "http://", "#")):
                continue
            target = (doc.parent / href.split("#")[0]).resolve()
            if not target.is_relative_to(folder) or not target.exists():
                raise ValueError(f"Missing link in {doc.name}: {href}")


def archive(folder):
    check_links(folder)
    dest = folder.with_suffix(".zip")
    with ReleaseZip(dest) as out:
        for path in sorted(folder.rglob("*")):
            if path.is_file():
                out.write(path, path.relative_to(folder.parent).as_posix())
    with ZipFile(dest) as package:
        if package.testzip():
            raise ValueError(f"ZIP verification failed: {dest}")
        # Exercise only the bytes in the ZIP, away from the source tree.
        package.extractall(folder.parent / "unpacked")
    return folder.parent / "unpacked" / folder.name


def relocate(match, standalone=False, base="docs/atlas"):
    label, href = match.groups()
    if href.startswith(("https://", "http://", "#")):
        return match.group()
    local = posixpath.normpath(posixpath.join(base, href))
    if standalone:
        if local.startswith("index.html#") or local == "index.html":
            local = READER + local[len("index.html"):]
        elif local == "docs/atlas/evaluation.md":
            local = "#evaluation"
        elif local == "docs/atlas/measurements.md":
            local = "#measurements"
        else:
            package = SKILL if local.startswith("skills/invaria-flow/") else TOOLKIT
            return f"[{label}]({package}.zip)（包内 `{local.removeprefix('skills/invaria-flow/')}`）"
    return f"[{label}]({local})"


def standalone_report(toolkit):
    docs = toolkit / "docs/atlas"
    main = (docs / "evaluation.md").read_text("utf-8")
    detail = (docs / "measurements.md").read_text("utf-8")
    trial = (docs / "trial/follow-up.md").read_text("utf-8")
    note = (f"> [交互评审页]({REVIEW}) · [独立阅读器]({READER}) · [工具包]({TOOLKIT}.zip)\n>\n"
            "> 同目录下的两个 HTML 都可单独打开。文末附[逐题量测](#measurements)和[技能补充试读](#follow-up)。包内路径从解压后的根目录算起。")
    title, _, body = main.partition("\n")
    text = body.rstrip() + '\n\n<a id="measurements"></a>\n\n' + detail
    body = LINK.sub(lambda m: relocate(m, standalone=True), text)
    appendix = LINK.sub(lambda m: relocate(m, standalone=True, base="docs/atlas/trial"), trial)
    return (f'<a id="evaluation"></a>\n\n{title}\n\n{note}\n{body.rstrip()}\n\n'
            f'<a id="follow-up"></a>\n\n{appendix}')


def run(folder, *args):
    result = subprocess.run(args, cwd=folder, stdout=subprocess.PIPE)
    if result.returncode:
        sys.stderr.buffer.write(result.stdout)
        result.check_returncode()


def smoke_skill(folder):
    def script(name, *args):
        run(folder, sys.executable, "-B", "-X", "utf8", f"scripts/{name}.py", *args)

    data = "references/example"
    index = "../sample-index"
    graph = [data + "/display.flow.json", "--repo", data, "--index", index]
    script("scan", data, "--out", index, "--jobs", "1")
    script("lookup", index, "profile.display_name", "--depth", "1")
    script("check_graph", *graph)
    script("context", *graph, "--reading", "--lines", "15")
    script("context", *graph, "--node", "name")
    script("context", *graph, "--ref", "clean", "--reverse")


def package(stage):
    skill = stage / SKILL
    for name in SKILL_FILES:
        copy_file(ROOT / "skills" / SKILL, skill, name)
    unpacked_skill = archive(skill)
    smoke_skill(unpacked_skill)

    toolkit = stage / TOOLKIT
    for name in sorted(set(toolkit_files())):
        copy_file(ROOT, toolkit, name)
    guide = (ROOT / "docs/atlas/toolkit.md").read_text("utf-8")
    (toolkit / "README.md").write_text(LINK.sub(relocate, guide), "utf-8", newline="\n")
    formal = toolkit / "formal/README.md"
    text = formal.read_text("utf-8").replace("[阅读技能](../skills/invaria-flow/SKILL.md)", "独立的 invaria-flow 阅读技能")
    formal.write_text(text, "utf-8", newline="\n")
    run(toolkit, "node", "scripts/build-atlas.mjs", "../" + READER)
    shutil.copyfile(stage / READER, toolkit / "index.html")
    unpacked = archive(toolkit)
    run(unpacked, "node", "scripts/atlas.mjs", "--check")
    run(unpacked, "node", "scripts/atlas-evaluation.mjs", "--check")
    run(unpacked, "node", "scripts/atlas-probes.mjs", "--check")
    run(unpacked, "node", "--test", "tests/atlas-evaluation.test.mjs",
        "tests/atlas-review.test.mjs", "tests/atlas-links.test.mjs", "tests/formal.test.mjs")
    run(unpacked, "node", "scripts/build-atlas.mjs", "output/rebuilt.html")
    if (unpacked / "output/rebuilt.html").read_bytes() != (stage / READER).read_bytes():
        raise ValueError("The extracted toolkit did not reproduce the reader.")
    run(unpacked, "node", "scripts/atlas-review.mjs", "--reader", "index.html", "--out", str(stage / REVIEW))
    graph = f"../{SKILL}/references/example"
    run(unpacked, "node", "scripts/build-atlas.mjs", "output/sample.html", "--graph",
        graph + "/display.flow.json", "--repo", graph, "--index", "../sample-index")
    (stage / REPORT).write_text(standalone_report(toolkit), "utf-8", newline="\n")
    check_links(stage)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT / "output/reader-release")
    dest = parser.parse_args().out.resolve()
    dest.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".reader-", dir=dest) as work:
        stage = Path(work)
        package(stage)
        for name in (READER, REVIEW, REPORT, SKILL + ".zip", TOOLKIT + ".zip"):
            path = stage / name
            print(name, path.stat().st_size, "bytes", sha256(path.read_bytes()).hexdigest())
            path.replace(dest / name)


if __name__ == "__main__":
    main()
