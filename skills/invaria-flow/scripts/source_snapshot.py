"""Copy an explicit source scope, without checking out or executing a target.

Working files may include local edits. A Git revision is read from its object
database, bypassing working files, filters, replacements, hooks and symlinks.
"""
from collections import Counter
from dataclasses import dataclass
from fnmatch import fnmatchcase
from hashlib import sha256
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
from typing import Iterable

LANGUAGES = {".py": "python", ".js": "web", ".jsx": "web", ".mjs": "web", ".cjs": "web",
             ".ts": "web", ".tsx": "web", ".mts": "web", ".cts": "web",
             ".go": "go", ".java": "java", ".rs": "rust", ".cs": "csharp"}
IGNORE = frozenset({".git", ".hg", ".svn", ".idea", ".venv", "venv", "__pycache__",
                    ".mypy_cache", ".cache", "node_modules", ".next", ".gradle", ".tox",
                    "dist", "target", "build", "output", "vendor", "site-packages"})
MAX_FILE = 8 * 1024 * 1024
MAX_TREE = 512 * 1024 * 1024


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def digest(raw):
    return sha256(raw).hexdigest()


def git_args(repo, *cmd):
    repo = repo.resolve()
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_ATTR_NOSYSTEM="1",
               GIT_NO_LAZY_FETCH="1", GIT_CEILING_DIRECTORIES=str(repo.parent),
               GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0", GIT_ALLOW_PROTOCOL="")
    argv = ["git", "--no-pager", "--no-replace-objects", "-C", str(repo), "-c", "core.fsmonitor=false", "-c",
            "core.hooksPath="+os.devnull, "--literal-pathspecs", *cmd]
    # Resolve the program from the trusted tool directory. Only Git itself changes
    # into the source repository, after executable selection has finished.
    return dict(args=argv, env=env, cwd=Path(__file__).resolve().parent, stderr=subprocess.PIPE)


def git(repo, *cmd):
    options = git_args(repo, *cmd)
    return subprocess.run(**options, check=True, stdout=subprocess.PIPE, timeout=90).stdout


def resolve(repo, revision):
    if not (repo / ".git").exists() or not revision or revision.startswith("-"):
        raise ValueError("Specify a local Git root and revision")
    oid = git(repo, "rev-parse", "--verify", "--end-of-options", revision + "^{commit}").decode().strip()
    if not re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", oid):
        raise ValueError("Unknown Git revision")
    return oid


def kind(name):
    p = PurePosixPath(name)
    if p.name == "go.mod":
        return "go"
    return LANGUAGES.get(p.suffix.lower())


def safe_name(name):
    return isinstance(name, str) and bool(name) and not re.search(r"[\\:\x00-\x1f]", name) and all(
        part not in ("", ".", "..", ".git") for part in name.split("/"))


def _inventory(repo, commit, excluded):
    if commit:
        for record in git(repo, "ls-tree", "-r", "-z", "-l", "--full-tree", commit).split(b"\0"):
            if not record:
                continue
            metadata, path = record.split(b"\t", 1)
            mode, typ, oid, size = metadata.split()
            name = path.decode("utf8")
            if mode not in (b"100644", b"100755") or typ != b"blob":
                excluded["link-or-submodule"] += 1
                continue
            yield name, int(size), oid
        return

    def on_error(error):
        raise error

    for parent, dirs, files in os.walk(repo, onerror=on_error, followlinks=False):
        base = Path(parent)
        keep = []
        for name in sorted(dirs):
            path = base / name
            if name in IGNORE:
                continue
            if path.is_symlink() or path.resolve() != path:
                excluded["link-or-submodule"] += 1
            else:
                keep.append(name)
        dirs[:] = keep
        for name in sorted(files):
            path = base / name
            if path.is_symlink() or not path.is_file() or path.resolve() != path:
                excluded["link-or-submodule"] += 1
                continue
            yield path.relative_to(repo).as_posix(), path.stat().st_size, None


def _objects(repo, selected):
    # Use literal object IDs. A working path is never passed as a Git revision.
    proc = subprocess.Popen(**git_args(repo, "cat-file", "--batch"), stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    with proc:
        try:
            for name, size, oid in selected:
                proc.stdin.write(oid+b"\n")
                proc.stdin.flush()
                header = proc.stdout.readline().split()
                if header != [oid, b"blob", str(size).encode()]:
                    raise ValueError("Invalid Git blob: "+name)
                raw = proc.stdout.read(size)
                if len(raw) != size or proc.stdout.read(1) != b"\n":
                    raise ValueError("Incomplete Git blob: "+name)
                yield name, raw
        finally:
            proc.stdin.close()
            if proc.wait(timeout=20):
                raise ValueError("Cannot read local Git objects")


def _working_files(repo, selected):
    """Detect changes after inventory, before any bytes enter the analysis snapshot."""
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    for name, size, _ in selected:
        path = repo / name
        if path.resolve() != path or path.is_symlink():
            raise ValueError("Source path changed while scanning: "+name)
        with os.fdopen(os.open(path, flags), "rb") as source:
            before = os.fstat(source.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_size != size:
                raise ValueError("Source changed while scanning: "+name)
            raw = source.read(size + 1)
            after = os.fstat(source.fileno())
        if len(raw) != size or before.st_mtime_ns != after.st_mtime_ns:
            raise ValueError("Source changed while scanning: "+name)
        yield name, raw


@dataclass
class Snapshot:
    root: Path
    commit: str | None
    hashes: dict[str, str]
    omitted: dict[str, int]
    graphql_schema: str | None = None

    @property
    def fingerprint(self):
        return digest(canonical(self.hashes))

    @property
    def pin(self):
        return self.commit or self.fingerprint


def snapshot(repo: Path, folder: Path, revision=None, include: Iterable[str]=(), exclude: Iterable[str]=(),
             *, graphql_schema=None):
    repo = repo.resolve(strict=True)
    if not repo.is_dir():
        raise ValueError("Expected a source directory")
    if graphql_schema is not None and (not safe_name(graphql_schema) or
            PurePosixPath(graphql_schema).suffix.lower() not in (".graphql", ".graphqls", ".gql")):
        raise ValueError("--graphql-schema requires a repository-relative .graphql, .graphqls or .gql file")
    commit = resolve(repo, revision) if revision else None
    excluded, selected, total = Counter(), [], 0
    for name, size, oid in _inventory(repo, commit, excluded):
        if IGNORE.intersection(PurePosixPath(name).parts[:-1]):
            continue
        if include and not any(fnmatchcase(name, p) for p in include):
            continue
        if any(fnmatchcase(name, p) for p in exclude):
            continue
        # Never pick up client queries or an adjacent contract implicitly.
        if not kind(name) and name != graphql_schema:
            excluded["non-source"] += 1
            continue
        if not safe_name(name):
            raise ValueError("Unsafe source name: "+repr(name))
        if size > MAX_FILE:
            raise ValueError("Source exceeds 8 MiB, explicitly exclude it: "+name)
        total += size
        if total > MAX_TREE:
            raise ValueError("Source scope exceeds 512 MiB. Use --include to select one area.")
        selected.append((name, size, oid))
    folder.mkdir()
    hashes = {}
    inputs = (_objects if commit else _working_files)(repo, sorted(selected))
    for name, raw in inputs:
        if len(raw) > MAX_FILE:
            raise ValueError("Oversized source: "+name)
        target = folder/name
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("xb") as f:
            f.write(raw)
        hashes[name] = digest(raw)
    return Snapshot(folder, commit, hashes, dict(sorted(excluded.items())),
                    graphql_schema if graphql_schema in hashes else None)
