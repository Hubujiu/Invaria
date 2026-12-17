"""Build a portable demo with two genuine Git repositories, no hooks, logs or local config."""
from __future__ import annotations

from collections import OrderedDict
from hashlib import sha256
import argparse
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import zipfile

ReleaseZip = runpy.run_path(str(Path(__file__).with_name("release_zip.py")))["ReleaseZip"]


root = Path(__file__).resolve().parents[1]
saleor = root / "output/sources/saleor"
orbit = root / "orbit-shop"
prefix = "Invaria/"
config = """[core]
    repositoryformatversion = 0
    filemode = false
    bare = false
    logallrefupdates = true
    symlinks = false
    autocrlf = false
"""
remote = """[remote "origin"]
    url = https://github.com/saleor/saleor.git
    fetch = +refs/heads/main:refs/remotes/origin/main
[branch "main"]
    remote = origin
    merge = refs/heads/main
"""

ROOT_FILES = ("README.md", "HANDOFF.md", "index.html", "atlas.html", "start.cmd", "start-workbench.cmd",
              "server.mjs", "package.json", ".gitignore", ".gitattributes")
SOURCES = {
    "panorama": (".py", ".html", ".js", ".css", ".txt"),
    "ui": (".js", ".css", ".html", ".svg"), "lib": (".mjs",), "model": (".mjs", ".md", ".cfg", ".tla", ".json"),
    "docs": (".md", ".json", ".sha256", ".txt", "SHA256SUMS"), "formal": (".mjs", ".js", ".md", ".cfg", ".tla", ".css", ".json"),
    "tests": (".mjs", ".py"), "scripts": (".py", ".mjs"),
    "examples": (".diff", ".md", ".json", ".mmd", ".java", ".py", ".go", ".mod", ".rs", ".cs",
                 ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts", ".html", ".cfg", ".tla"),
    "skills/invaria-flow": (".md", ".py", ".yaml", ".mjs", ".go", ".html", ".json"),
    "vendor": ("-LICENSE", ".woff2", ".json", ".json.gz", ".bundle"),
}
SKIP = {"__pycache__", "node_modules", "venv", "env", "output", "dist", "target", "build", "coverage"}


def demo_files(base):
    """Preserve the skill and example trees. Do not follow links or export local runtime data."""
    for name in ROOT_FILES:
        path = base / name
        if not path.is_file() or path.is_symlink():
            raise ValueError("Missing or linked demo input: " + name)
        yield path
    for folder, suffixes in SOURCES.items():
        directory = base / folder
        if not directory.is_dir() or directory.resolve() != directory:
            raise ValueError("Missing or linked demo directory: " + folder)
        for parent, dirs, files in os.walk(directory):
            here = Path(parent)
            dirs[:] = sorted(d for d in dirs if folder in ("skills/invaria-flow", "examples", "formal", "docs", "vendor")
                             and not d.startswith(".") and d not in SKIP
                             and (here/d).resolve() == here/d)
            for name in sorted(files):
                path = here / name
                if path.is_symlink() or not path.is_file() or name.startswith("."):
                    continue
                if name.endswith(suffixes) or path in (
                        base/"tests/JavaSyntaxReference.java",
                        base/"vendor/saleor-demo.sqlite", base/"skills/invaria-flow/requirements-universal.txt",
                        base/"skills/invaria-flow/templates/atlas-segments.js",
                        base/"skills/invaria-flow/references/layered.policy.json"):
                    yield path


def git_options(where, *args, index=None):
    # read-tree writes only our temporary index. Suppress post-index-change,
    # inherited Git configuration, lazy fetches and any project fsmonitor.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_ATTR_NOSYSTEM="1",
               GIT_NO_LAZY_FETCH="1", GIT_OPTIONAL_LOCKS="0", GIT_ALLOW_PROTOCOL="",
               GIT_TERMINAL_PROMPT="0", GIT_CEILING_DIRECTORIES=str(where.parent))
    if index is not None:
        env["GIT_INDEX_FILE"] = str(index)
    argv = ["git", "--no-pager", "--no-replace-objects", "-C", str(where),
            "-c", "core.fsmonitor=false", "-c", "core.hooksPath="+os.devnull, *args]
    return dict(args=argv, cwd=root, env=env)


def git(where, *args, data=None, index=None):
    return subprocess.check_output(**git_options(where, *args, index=index), input=data)


def repository(out, where, refs, tmp, upstream=False):
    """Only export objects reachable from the known references, and canonical blobs."""
    head = refs["refs/heads/main"]
    base = prefix + where.relative_to(root).as_posix() + "/"
    print("Packing", where.name, head, flush=True)
    tmp.mkdir()
    idx = tmp / "index"
    git(where, "read-tree", head, index=idx)
    out.write(idx, base + ".git/index")
    out.writestr(base + ".git/config", config + (remote if upstream else ""))
    out.writestr(base + ".git/HEAD", "ref: refs/heads/main\n")
    for name, oid in refs.items():
        out.writestr(base + ".git/" + name, oid + "\n")
    if upstream:
        out.writestr(base + ".git/refs/remotes/origin/main", head + "\n")
        shallow = where / ".git/shallow"
        if shallow.exists():
            parents = git(where, "rev-list", "--max-parents=0", head).decode().splitlines()
            cut = [line for line in shallow.read_text().splitlines() if line in parents]
            if cut:
                out.writestr(base + ".git/shallow", "\n".join(cut) + "\n")
    pack = tmp / "pack"
    git(where, "pack-objects", "--quiet", "--threads=1", "--revs", str(pack),
        data=("\n".join(dict.fromkeys(refs.values())) + "\n").encode())
    for part in sorted(tmp.glob("pack-*")):
        out.write(part, base + ".git/objects/pack/" + part.name,
                  compress_type=zipfile.ZIP_STORED if part.suffix == ".pack" else zipfile.ZIP_DEFLATED)

    entries = git(where, "ls-tree", "-rz", head).rstrip(b"\0").split(b"\0")
    with subprocess.Popen(**git_options(where, "cat-file", "--batch"),
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as cat:
        for record in entries:
            header, filename = record.split(b"\t", 1)
            mode, kind, oid = header.split()
            if kind != b"blob":
                raise RuntimeError("Unsupported tree entry")
            cat.stdin.write(oid + b"\n")
            cat.stdin.flush()
            actual, typename, length = cat.stdout.readline().split()
            if actual != oid or typename != b"blob":
                raise RuntimeError("Unexpected blob")
            content = cat.stdout.read(int(length))
            if cat.stdout.read(1) != b"\n":
                raise RuntimeError("Bad Git stream")
            # Windows checkouts use regular files containing symlink targets.
            out.writestr(base + filename.decode(), content)
        cat.stdin.close()
    if cat.returncode:
        raise RuntimeError("Git blob export failed")


def project_snapshot(base):
    """Read the project once so the archive gets the same bytes we checked."""
    # Load our packaging tools only. Never import code from the example repositories.
    helper = Path(__file__).with_name("package-atlas.py")
    validate = runpy.run_path(str(helper))["validate_atlas_lock"]
    files = {p.relative_to(base).as_posix(): p.read_bytes() for p in demo_files(base)}
    validate(files)
    return files


def main():
    import gzip
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=root / "Invaria-demo.zip")
    target = parser.parse_args().output.resolve()
    if target.suffix.lower() != ".zip":
        parser.error("--output must be a .zip file")
    files = project_snapshot(root)
    snapshot = json.loads(gzip.decompress(files["vendor/saleor-index.json.gz"]))
    heads = OrderedDict()
    ref_list = git(root, "bundle", "list-heads", "vendor/orbit-shop.bundle").decode()
    for line in ref_list.splitlines():
        oid, name = line.split()
        if name.startswith(("refs/heads/", "refs/tags/")):
            heads[name] = oid
    if len(heads) != 9 or "refs/heads/main" not in heads:
        raise RuntimeError("Check the expected Orbit branches before packaging")
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".invaria-pack-", dir=target.parent) as work:
        tmp = Path(work)
        with ReleaseZip(tmp / target.name) as out:
            for name, raw in files.items():
                out.writestr(prefix + name, raw)
            repository(out, orbit, heads, tmp / "orbit")
            repository(out, saleor, {"refs/heads/main": snapshot["rev"]}, tmp / "saleor", True)
        with zipfile.ZipFile(tmp / target.name) as check:
            if check.testzip():
                raise RuntimeError("Archive verification failed")
            print("Verified", len(check.namelist()), "files")
        data = (tmp / target.name).read_bytes()
        (tmp / target.name).replace(target)
        print(target.name, len(data), "bytes", sha256(data).hexdigest())


if __name__ == "__main__":
    main()
