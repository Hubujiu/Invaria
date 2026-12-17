"""Index Python and Java behavior with a read-only schema. Only Java needs Tree-sitter."""
from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
import fnmatch
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import tokenize

from python_index import scan_python

HERE = Path(__file__).resolve().parent
MAX_SOURCE = 8 * 1024 * 1024
FORMAT = "invaria-index/1"
SKIP = {".git", ".venv", "node_modules", "__pycache__", ".idea", ".tox", ".gradle",
        ".mypy_cache", ".ruff_cache", ".pytest_cache", ".hg", ".svn", "site-packages"}


def payload(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def save(path, raw):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".iv-", delete=False) as f:
        name = Path(f.name)
        f.write(raw)
    try:
        os.replace(name, path)
    finally:
        name.unlink(missing_ok=True)


def fingerprint(java=False, with_schema=False):
    files = [HERE/"scan.py", HERE/"python_index.py"]
    if with_schema:
        files.append(HERE/"schema_index.py")
    if java:
        files.extend((HERE/"java_index.py", HERE/"syntax_tree.py", HERE.parent/"requirements-universal.txt"))
    return {p.name: sha(p.read_bytes().replace(b"\r\n", b"\n")) for p in files}


def discover(root, omit, includes, excludes):
    def failed(err):
        raise err

    result = []
    for directory, sub, files in os.walk(root, onerror=failed, followlinks=False):
        parent = Path(directory)
        sub[:] = sorted(name for name in sub if name not in SKIP and parent / name not in omit
                        and not (parent/name).is_symlink() and not (parent/name).is_junction())
        for name in files:
            f = parent / name
            if f.suffix not in {".py", ".java"} or f.is_symlink() or not f.is_file():
                continue
            path = f.relative_to(root).as_posix()
            if includes and not any(fnmatch.fnmatchcase(path, pat) for pat in includes):
                continue
            if any(fnmatch.fnmatchcase(path, pat) for pat in excludes):
                continue
            stamp = f.stat()
            result.append((path, stamp.st_size, stamp.st_mtime_ns, stamp.st_ino))
    return sorted(result)


def _file(task):
    directory, desc, version, cache = task
    path, size, _, _ = desc
    language = "java" if path.endswith(".java") else "python"
    skeleton = dict(path=path, language=language, classes=[], methods=[], warnings=[])
    if size > MAX_SOURCE:
        skeleton["warnings"].append("文件超过 8 MiB，已跳过，不能据此判断行为。")
        return payload(skeleton), False
    raw = (Path(directory)/path).read_bytes()
    if len(raw) > MAX_SOURCE or len(raw) != size:
        raise ValueError(f"File changed during scan: {path}")
    digest = sha(raw)
    cache_path = None
    if cache:
        key = sha(payload([FORMAT, version, path, digest]))
        cache_path = Path(cache)/"sources"/key[:2]/(key+".json.gz")
        try:
            with gzip.open(cache_path, "rb") as reader:
                block = reader.read(64 * 1024 * 1024 + 1)
            if len(block) <= 64 * 1024 * 1024:
                check, body = block[:64], block[64:]
                if sha(key.encode()+body).encode() == check:
                    return body, True
        except (OSError, EOFError, ValueError):
            pass
    try:
        if language == "python":
            encoding = tokenize.detect_encoding(io.BytesIO(raw).readline)[0]
            if encoding.lower().replace("_", "-") not in {"utf-8", "utf-8-sig", "ascii", "iso-8859-1", "latin-1", "gbk", "gb18030", "cp1252"}:
                raise ValueError("Unsupported encoding")
            text = raw.decode(encoding)
            result = scan_python(text.replace("\r\n", "\n"), path)
        else:
            from java_index import scan_java
            text = raw.decode("utf-8-sig").replace("\r\n", "\n")
            result = scan_java(text, path)
        result["textHash"] = sha(text.replace("\r\n", "\n").encode())
    except (SyntaxError, UnicodeError, ValueError, LookupError, RecursionError) as err:
        result = skeleton
        result["warnings"].append(f"源文件无法完整解析，需人工复核（{type(err).__name__}）")
    result["sha256"] = digest
    blob = payload(result)
    if cache_path:
        header = sha(key.encode()+blob).encode()
        save(cache_path, gzip.compress(header+blob, compresslevel=2, mtime=0))
    return blob, False


def _batch(tasks):
    return [_file(t) for t in tasks]


def _results(tasks, workers):
    # Limit both the process count and the number of pending chunks, independent
    # of repository size. Emission order is always the sorted relative path.
    if workers == 1 or len(tasks) < 4:
        for task in tasks:
            yield _file(task)
        return
    chunk = max(1, min(16, len(tasks)//(workers * 3)))
    blocks = iter(tasks[i:i+chunk] for i in range(0, len(tasks), chunk))
    with ProcessPoolExecutor(max_workers=workers) as pool:
        pending = []
        for _ in range(2 * workers):
            group = next(blocks, None)
            if group:
                pending.append(pool.submit(_batch, group))
        while pending:
            yield from pending.pop(0).result()
            group = next(blocks, None)
            if group:
                pending.append(pool.submit(_batch, group))


def _reuse_previous(root, files, folder, previous, version, workers):
    """Use an unchanged stream only after checking content, even if mtimes match."""
    if (not previous or previous.get("parser") != version or
            sorted(previous["files"]) != [f[0] for f in files] or
            previous["snapshot"] != sha(payload(previous["files"]))):
        return False

    def matches(desc):
        path, size, _, _ = desc
        if size > MAX_SOURCE:
            return False
        return previous["files"][path] == sha((root/path).read_bytes())

    try:
        if workers == 1:
            if not all(map(matches, files)):
                return False
        else:
            with ThreadPoolExecutor(workers) as pool:
                for i in range(0, len(files), 256):
                    if not all(pool.map(matches, files[i:i+256])):
                        return False
        with gzip.open(folder/"sources.jsonl.gz", "rb") as f:
            return hashlib.file_digest(f, "sha256").hexdigest() == previous["contentHash"]
    except (OSError, EOFError, ValueError):
        return False


def scan(root, output, *, include=(), exclude=(), schema=None, orm=None, jobs=4, cache=None, timings=None):
    root = Path(root).resolve(strict=True)
    out = Path(output).resolve()
    cache = Path(cache).resolve() if cache else None
    if not root.is_dir() or out == root or cache == root or not 1 <= jobs <= 32:
        raise ValueError("Choose a separate index directory and 1–32 workers")
    if orm and not schema:
        raise ValueError("--orm requires --schema")
    for name in ("manifest.json", "sources.jsonl.gz", "schema.json"):
        f = out/name
        if f.is_symlink() or (f.exists() and not (out/"manifest.json").is_file()):
            raise ValueError("Choose a fresh output directory for the index")
    previous = json.loads((out/"manifest.json").read_text("utf-8")) if (out/"manifest.json").is_file() else None
    if previous is not None and previous.get("format") != FORMAT:
        raise ValueError("The requested output belongs to another project")
    if not schema and (out/"schema.json").exists():
        raise ValueError("The existing index contains a schema. Supply --schema again or choose another --out.")
    omit = {out, cache}
    start = time.perf_counter()
    files = discover(root, omit, include, exclude)
    if not files:
        raise ValueError("No matching .py or .java files. For a database only, use schema_index.py.")
    if schema:
        from schema_index import analyze_schema
    java = any(path.endswith(".java") for path, *_ in files)
    inputs = fingerprint(java, bool(schema))
    versions = {}
    if java:
        # Check the actual parser before looking at either cache, even on a warm scan.
        from syntax_tree import parser_for
        parser_for("java", versions)
    version = sha(payload([sys.version_info[:3], inputs, versions]))
    tasks = [(str(root), desc, version, str(cache) if cache else "") for desc in files]
    out.mkdir(parents=True, exist_ok=True)
    stats = dict(files=0, classes=0, methods=0, calls=0, guards=0, branches=0, warnings=0)
    manifest = {"format": FORMAT, "parser": version, "analyzers": inputs, "stats": stats, "files": {}, "warnings": [],
                "include": sorted(include), "exclude": sorted(exclude)}
    if java:
        manifest["parserPython"] = list(sys.version_info[:3])
        manifest["java"] = dict(engine="tree-sitter", versions=versions)
    schema_workers = (max(1, min(2, jobs//2)) if schema else 0)
    code_workers = max(1, jobs-schema_workers)
    db_cache = cache/"tables" if cache else None
    cache_hits = 0
    stream_hash = hashlib.sha256()
    with tempfile.TemporaryDirectory(dir=out, prefix=".iv-index-") as temp, ThreadPoolExecutor(1) as pool:
        directory = Path(temp)
        if schema and jobs > 1:
            future = pool.submit(analyze_schema, schema, orm=orm, jobs=schema_workers, cache=db_cache)
        else:
            future = None
        reused = bool(cache and previous and previous.get("analyzers") == inputs
                      and previous.get("java") == manifest.get("java")
                      and _reuse_previous(root, files, out, previous, version, code_workers))
        if reused:
            for key in ("stats", "files", "warnings", "contentHash", "snapshot"):
                manifest[key] = previous[key]
            cache_hits = len(files)
        else:
            with (directory/"sources.jsonl.gz").open("wb") as raw, gzip.GzipFile(
                    filename="", fileobj=raw, mode="wb", compresslevel=3, mtime=0) as f:
                for block, hit in _results(tasks, code_workers):
                    info = json.loads(block)
                    cache_hits += int(hit)
                    f.write(block + b"\n")
                    stream_hash.update(block + b"\n")
                    stats["files"] += 1
                    for field in ("classes", "methods", "warnings"):
                        stats[field] += len(info[field])
                    for method in info["methods"]:
                        for field in ("calls", "guards", "branches"):
                            stats[field] += len(method[field])
                    path = info["path"]
                    manifest["files"][path] = info.get("sha256")
                    manifest["warnings"].extend({"path": path, "issue": msg} for msg in info["warnings"])
            manifest["contentHash"] = stream_hash.hexdigest()
            manifest["snapshot"] = sha(payload(manifest["files"]))
        if schema:
            db = future.result() if future else analyze_schema(schema, orm=orm, jobs=1, cache=db_cache)
            raw = payload(db)
            (directory/"schema.json").write_bytes(raw)
            manifest["database"] = {k: db[k] for k in ("stats", "engine", "warnings", "pin", "ormPin", "schemaHash")}
            manifest["database"]["sha256"] = sha(raw)
        if discover(root, omit, include, exclude) != files or inputs != fingerprint(java, bool(schema)):
            raise ValueError("Sources or analyzer changed during scan. Retry on a stable snapshot.")
        save(directory/"manifest.json", payload(manifest))
        # Manifest goes last. Readers verify both hashes and reject mixed generations.
        for name in ["sources.jsonl.gz", "schema.json", "manifest.json"]:
            if (directory/name).exists():
                os.replace(directory/name, out/name)
    if timings is not None:
        timings.update(elapsedMs=round((time.perf_counter()-start)*1000, 1), cacheHits=cache_hits,
                       reusedStream=reused, sourceWorkers=code_workers, schemaWorkers=schema_workers)
    return manifest


def records(directory):
    root = Path(directory)
    report = json.loads((root/"manifest.json").read_text("utf-8"))
    if report.get("format") != FORMAT or sha(payload(report["files"])) != report.get("snapshot"):
        raise ValueError("Incomplete or unknown index")
    java = any(name.endswith(".java") for name in report["files"])
    if report["analyzers"] != fingerprint(java, bool(report.get("database"))):
        raise ValueError("The analyzer changed. Rebuild the index with this skill version.")
    if java:
        # Reading a completed index is offline. It only requires the local lock and scripts.
        from syntax_tree import pinned_versions
        pins = pinned_versions()
        expected = {name: pins.get(name) for name in ("tree-sitter", "tree-sitter-java")}
        if not all(expected.values()) or report.get("java") != dict(engine="tree-sitter", versions=expected):
            raise ValueError("Java grammar version mismatch. Rebuild the index with this skill version.")
        if report.get("parser") != sha(payload([report.get("parserPython"), report["analyzers"], expected])):
            raise ValueError("Java parser fingerprint mismatch. Rebuild the index with this skill version.")
    digest, count = hashlib.sha256(), 0
    with gzip.open(root/"sources.jsonl.gz", "rb") as f:
        for blob in f:
            digest.update(blob)
            row = json.loads(blob)
            count += 1
            if row.get("sha256") != report["files"].get(row["path"], "!missing"):
                raise ValueError("Source hash mismatch in catalog")
            yield row
    if report["contentHash"] != digest.hexdigest() or report["stats"]["files"] != count:
        raise ValueError("Mixed or incomplete source index")


def schema_data(directory):
    root = Path(directory)
    report = json.loads((root/"manifest.json").read_text("utf-8"))
    if not report.get("database"):
        return None
    data = (root/"schema.json").read_bytes()
    if sha(data) != report["database"]["sha256"]:
        raise ValueError("Mixed database snapshot")
    return json.loads(data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--jobs", type=int, default=min(6, os.cpu_count() or 1))
    parser.add_argument("--include", action="append", default=[], help="Root-relative glob. Repeat for more paths.")
    parser.add_argument("--exclude", action="append", default=[])
    parser.add_argument("--schema", type=Path)
    parser.add_argument("--orm", type=Path)
    parser.add_argument("--cache", type=Path)
    opts = vars(parser.parse_args())
    folder, root = opts.pop("out"), opts.pop("repo")
    timing = {}
    report = scan(root, folder, timings=timing, **opts)
    print(json.dumps({"snapshot": report["snapshot"], "source": report["stats"],
                      "database": report.get("database", {}).get("stats"), "run": timing}))


if __name__ == "__main__":
    try:
        main()
    except (ImportError, OSError, RuntimeError, ValueError) as error:
        sys.exit("Invaria scan failed: "+str(error))
