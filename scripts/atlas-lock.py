"""Check the recorded bytes of the full offline atlas. No parsers or Git needed.

After an independently reviewed rebuild and scripts/build-atlas.py --verify,
use --write to record a new baseline. This is a consistency check, not a rebuild,
a signature or a guarantee about the correctness of the analysis.
"""
from __future__ import annotations

import argparse
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
LOCK = "model/atlas.lock.json"
SKILL = "skills/invaria-flow"
GALLERY = "atlas.html"
PROJECTS = ("ticket", "fix", "library", "parcel", "seat", "graphql", "service", "languages", "web", "go", "router", "stock")
FIXTURES = {"parcel": "rough-python", "service": "rough-service", "languages": "rough-polyglot",
            "web": "rough-web", "go": "rough-go", "router": "rough-router", "graphql": "rough-graphql",
            "stock": "stock-java"}
# Mirror source_snapshot without importing code we are supposed to verify.
SUFFIXES = set(".py .js .jsx .mjs .cjs .ts .tsx .mts .cts .go .java .rs .cs".split())
SKIP = set(""".git .hg .svn .idea .venv venv __pycache__ .mypy_cache .cache node_modules .next .gradle
              .tox dist target build output vendor site-packages""".split())
FIXED = {
    "scripts/build-atlas.py", f"{SKILL}/templates/atlas.html", f"{SKILL}/templates/project-map.html",
    f"{SKILL}/requirements-universal.txt",
    "vendor/pocket-library.bundle", "vendor/ticket-office.bundle", "vendor/rough-service.bundle",
    "examples/pocket-library/project.json", "examples/pocket-library/receipts.json",
    "examples/pocket-library/atlas.labels.json", "examples/rough-python/atlas.labels.json",
    "examples/rough-service/atlas.labels.json",
    "examples/rough-graphql/atlas.labels.json",
    "examples/stock-java/atlas.labels.json",
    "examples/ticket-office/policy.json", "examples/ticket-office/ticket.labels.json",
    "examples/ticket-office/fix.labels.json",
    # The seat example has an explicit include list. Its observation tests are separate.
    *(f"examples/rough-model/{name}" for name in ("broken.py", "fixed.py", "broken.json", "fixed.json", "labels.json")),
}


def checked(root, name, *, directory=False):
    path = root/name
    valid = path.is_dir() if directory else path.is_file()
    if not valid or path.is_symlink() or path.resolve() != path:
        raise ValueError("Missing or linked atlas input: " + name)
    return path


def inventory(root):
    """Discover additions, including nested source files in the open source scopes."""
    names = FIXED.copy()
    scripts = checked(root, f"{SKILL}/scripts", directory=True)
    for path in scripts.iterdir():
        if path.suffix in {".py", ".go", ".mjs"} and path.name != "formal_extract.py":
            names.add(path.relative_to(root).as_posix())
    for directory, pattern in ((f"{SKILL}/templates", "*.html"), (f"{SKILL}/templates", "*.js"),
                               ("scripts", "build-atlas*.py"),
                               ("examples/pocket-library", "*.flow.json")):
        for path in checked(root, directory, directory=True).glob(pattern):
            names.add(path.relative_to(root).as_posix())
    for folder in (*FIXTURES.values(), "rough-model", "ticket-office", "pocket-library"):
        for path in checked(root, "examples/"+folder, directory=True).glob("*.json"):
            if path.name in {"labels.json", "policy.json"} or path.name.endswith((".labels.json", ".policy.json")):
                names.add(path.relative_to(root).as_posix())
    for folder in FIXTURES.values():
        base = checked(root, "examples/"+folder, directory=True)
        for parent, dirs, files in base.walk(on_error=raise_error):
            dirs[:] = sorted(set(dirs) - SKIP)
            for item in dirs + files:
                path = parent/item
                if path.is_symlink() or path.resolve() != path:
                    raise ValueError("Linked atlas input: " + path.relative_to(root).as_posix())
            for item in files:
                if item == "go.mod" or Path(item).suffix.lower() in SUFFIXES:
                    names.add((parent/item).relative_to(root).as_posix())
    return sorted(names)


def raise_error(error):
    raise error


def hashes(root):
    result = {}
    for name in inventory(root):
        with checked(root, name).open("rb") as stream:
            result[name] = file_digest(stream, "sha256").hexdigest()
    return result


def check_gallery(root, raw, inputs):
    """Reject a partial gallery or different working and embedded source snapshots."""
    payload = raw.partition(b'<script id="payload" type="application/json">')[2].partition(b"</script>")[0]
    doc = json.loads(payload or b"{}")
    if (doc.get("schema") != "invaria-gallery/1"
            or tuple(item["id"] for item in doc.get("projects", [])) != PROJECTS):
        raise ValueError("Expected the full atlas gallery. Rebuild and verify it before recording.")
    views = {item["id"]: item["data"] for item in doc["projects"]}
    for key, folder in FIXTURES.items():
        prefix = f"examples/{folder}/"
        files = {name[len(prefix):]: value for name, value in inputs.items()
                 if name.startswith(prefix) and not name.endswith(".json")}
        if files != views[key]["sources"]:
            raise ValueError("Source snapshot differs from the gallery: " + prefix)
    # The service PR must end at the advertised revision of its companion bundle.
    service = views["service"]
    with checked(root, "vendor/rough-service.bundle").open("rb") as stream:
        refs = stream.read(2048).partition(b"\n\n")[0].splitlines()
    if service["pin"] != service["pr"]["head"] or (service["pin"]+" HEAD").encode() not in refs:
        raise ValueError("Service revision differs from the bundled HEAD")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--write", action="store_true", help="Record current hashes only. Does not rebuild or verify.")
    args = parser.parse_args()
    raw = checked(ROOT, GALLERY).read_bytes()
    current = {"schema": "invaria-atlas-lock/1", "artifact": {GALLERY: sha256(raw).hexdigest()}, "inputs": hashes(ROOT)}
    encoded = (json.dumps(current, sort_keys=True, indent=2, ensure_ascii=False)+"\n").encode()
    path = ROOT/LOCK
    checked(ROOT, "model", directory=True)
    if args.write:
        check_gallery(ROOT, raw, current["inputs"])
        if path.exists() or path.is_symlink():
            checked(ROOT, LOCK)
        with tempfile.TemporaryDirectory(dir=path.parent) as temp:
            staged = Path(temp)/"atlas.lock.json"
            staged.write_bytes(encoded)
            os.replace(staged, path)
        print("Recorded current hashes only. No rebuild performed.")
    else:
        recorded = checked(ROOT, LOCK).read_bytes()
        if recorded != encoded:
            # Never open paths supplied by a lock file. Compare with our own inventory.
            saved = json.loads(recorded)
            changed = []
            for field in ("artifact", "inputs"):
                prior, actual = saved[field], current[field]
                changed.extend(name for name in sorted(prior.keys() | actual.keys())
                               if prior.get(name) != actual.get(name))
            raise ValueError("Stale atlas or modified lock: " + ", ".join(changed[:12] or [LOCK]))
        print("Matched recorded hashes. No rebuild performed.")
    print(GALLERY, current["artifact"][GALLERY], len(current["inputs"]), "inputs")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, TypeError, KeyError, AttributeError, RuntimeError) as error:
        sys.exit(f"Atlas lock check failed: {error}")
