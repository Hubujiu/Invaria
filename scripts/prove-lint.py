"""Run the exact pre-commit Ruff version with writes disabled, on pinned Git blobs."""
import hashlib
import io
import json
import re
import shutil
import subprocess
import tempfile
import tomllib
from datetime import datetime, timezone
from pathlib import Path

from saleor_env import root, pin, repo


def digest(data):
    return hashlib.sha256(data).hexdigest()


def git(*args, request=None):
    return subprocess.check_output(["git", "--no-replace-objects", *args], cwd=repo, input=request)


def source_tree(folder, names):
    request = b"".join(f"{pin}:{name}\n".encode() for name in names)
    stream = io.BytesIO(git("cat-file", "--batch", request=request))
    for name in names:
        dest = folder / name
        if not dest.resolve().is_relative_to(folder) or not re.fullmatch(r"[-\w./]+", name):
            raise ValueError("Unsafe source name")
        _, kind, length = stream.readline().split()
        if kind != b"blob":
            raise ValueError(name)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(stream.read(int(length)))
        if stream.read(1) != b"\n":
            raise ValueError("Truncated git blob")


def batches(names):
    # Keep each Windows process command line below the platform limit.
    block = []
    size = 0
    for name in names:
        if size + len(name) > 16000:
            yield block
            block, size = [], 0
        block.append(name)
        size += len(name) + 3
    if block:
        yield block


def run():
    binary = shutil.which("ruff")
    if not binary:
        raise RuntimeError("Install ruff==0.12.11")
    files = sorted(n for n in git("ls-tree", "-r", "--name-only", "-z", pin).decode().split("\0")
                   if n.endswith((".py", ".pyi")) and not n.startswith((".semgrep/", "vendored/")))
    with tempfile.TemporaryDirectory(prefix="invaria-ruff-") as tmp:
        folder = Path(tmp).resolve()
        project, hooks = "pyproject.toml", ".pre-commit-config.yaml"
        source_tree(folder, [project, hooks, *files])
        config = tomllib.loads((folder / project).read_text("utf-8"))["tool"]["ruff"]["lint"]
        expected = re.search(r"ruff-pre-commit\s+rev: [0-9a-f]+ # frozen: v(\S+)",
                             (folder / hooks).read_text("utf-8"))[1]

        def command(*args, finding=False):
            proc = subprocess.run([binary, *args], cwd=folder, text=True, encoding="utf-8",
                                  capture_output=True, timeout=180)
            if proc.returncode not in ((0, 1) if finding else (0,)) or proc.stderr.strip():
                raise ValueError(f"Ruff error {proc.returncode} {proc.stderr[:500]}")
            return proc.returncode, proc.stdout.strip()

        version = command("--version")[1]
        if version != "ruff " + expected:
            raise RuntimeError("Use the pre-commit version " + expected)
        settings = command("check", "--no-cache", "--show-settings", "saleor/product/models.py")[1]
        body = settings.split("linter.rules.enabled = [", 1)[1].split("]", 1)[0]
        active = {code: name for name, code in re.findall(r"([\w-]+) \(([A-Z]+\d+)\)", body)}
        if not active or len(active) != body.count("(") or set(active) & set(config["ignore"]):
            raise ValueError("Unrecognized Ruff settings")
        diagnostics = []
        unformatted = []
        for batch in batches(files):
            status, raw = command("check", "--no-cache", "--no-fix", "--output-format=json", *batch, finding=True)
            issues = json.loads(raw)
            if bool(issues) != bool(status):
                raise ValueError("Unexpected diagnostic status")
            for entry in issues:
                path = Path(entry["filename"]).relative_to(folder).as_posix()
                if path not in batch or entry["code"] not in active:
                    raise ValueError("Unscoped Ruff result")
                diagnostics.append({"path": path, "line": entry["location"]["row"], "rule": entry["code"]})
            status, raw = command("format", "--no-cache", "--check", *batch, finding=True)
            changed = [Path(line.removeprefix("Would reformat: ")).as_posix()
                       for line in raw.splitlines() if line.startswith("Would reformat: ")]
            if bool(status) != bool(changed) or not set(changed).issubset(batch):
                raise ValueError("Unexpected formatting report")
            unformatted.extend(changed)
        # Ignore list rationale comes directly from the repo, tied to each source line.
        exclusions = []
        for i, line in enumerate((folder / project).read_text("utf-8").splitlines(), 1):
            hit = re.match(r'\s*"([A-Z]+\d+)",?\s*#\s*(.*)', line)
            if hit and hit[1] in config["ignore"]:
                exclusions.append({"code": hit[1], "reason": hit[2], "line": i})
        if [row["code"] for row in exclusions] != config["ignore"]:
            raise ValueError("Recheck the configured exclusions")
        report = {
            "pin": pin, "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "runnerHash": digest(Path(__file__).read_bytes().replace(b"\r\n", b"\n")),
            "inputs": {name: digest((folder / name).read_bytes().replace(b"\r\n", b"\n")) for name in [project, hooks]},
            "version": expected, "fileCount": len(files), "scopeHash": digest("\n".join(files).encode()),
            "selected": config["select"], "enabled": active, "ignored": exclusions,
            "issues": diagnostics, "unformatted": unformatted
        }
    (root / "vendor/saleor-lint.json").write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n",
                                                  encoding="utf-8", newline="\n")
    print(version, len(files), "files", len(active), "rules", len(diagnostics), "findings",
          len(unformatted), "reformats needed")
    return int(bool(diagnostics or unformatted))


if __name__ == "__main__":
    raise SystemExit(run())
