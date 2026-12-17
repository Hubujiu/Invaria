"""A pinned, read-only fact graph. No project code, hooks or build tools run."""

import json
import re
import sys
import tomllib
from collections import Counter, defaultdict
from hashlib import sha256
from pathlib import Path
from pathlib import PurePosixPath as PathKey

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "skills/invaria-flow/scripts"))
from source_snapshot import IGNORE, _inventory, _objects, canonical, resolve, safe_name
from source_snapshot import git as git

LANG = {
    **dict.fromkeys((".cpp", ".cc", ".cxx", ".h", ".hpp", ".hh"), "cpp"),
    ".c": "c",
    ".py": "python",
    ".rs": "rust",
    ".go": "go",
    ".java": "java",
    ".js": "javascript",
    ".mjs": "javascript",
    ".ts": "typescript",
    ".tsx": "tsx",
    ".cs": "csharp",
}
CONFIG = {
    "CMakeLists.txt",
    "Cargo.toml",
    "pyproject.toml",
    "package.json",
    "go.mod",
    "README.md",
    "README.rst",
    "setup.cfg",
    "Makefile",
    "pom.xml",
    "build.gradle",
}
TEST = re.compile(r"(^|[/_.-])(tests?|testing|fixtures?|specs?|__tests__)([/_.-]|$)", re.I)
AUX = re.compile(r"^(scripts?|tools?|docs?|examples?|benchmarks?|samples?)/", re.I)


def key(*parts):
    return sha256(canonical(parts)).hexdigest()[:14]


def scope(path):
    return "test" if TEST.search(path) else "tool" if AUX.search(path) else "source"


def snapshot(repo, pin):
    excluded = Counter()
    files, selected, total = {}, [], 0
    for name, size, oid in _inventory(repo, pin, excluded):
        p = PathKey(name)
        if not safe_name(name) or set(p.parts) & (IGNORE | {"third_party", "external", "generated"}):
            excluded["external-or-unsafe"] += 1
        elif p.suffix.lower() not in LANG and p.name not in CONFIG:
            excluded["unsupported-or-asset"] += 1
        elif size > 1_500_000 or total + size > 64_000_000:
            excluded["size-limit"] += 1
        else:
            total += size
            selected.append((name, size, oid))
    for name, data in _objects(repo, selected):
        try:
            if b"\0" in data:
                excluded["binary"] += 1
            else:
                files[name] = data.decode("utf-8-sig").replace("\r\n", "\n").split("\n")
        except UnicodeError:
            excluded["encoding"] += 1
    return files, excluded


class Graph:
    def __init__(self, repo, revision):
        self.pin = resolve(repo, revision)
        self.files, self.excluded = snapshot(repo, self.pin)
        self.nodes, self.edges, self.evidence, self.gaps = {}, [], {}, []
        self.modules, self.actions, self.types = {}, defaultdict(list), defaultdict(list)
        self.targets, self.versions = {}, {}
        self.seen = set()
        for path in self.files:
            self.modules[path] = self.node(
                "module",
                PathKey(path).name,
                path,
                1,
                language=LANG.get(PathKey(path).suffix.lower(), "manifest"),
            )

    def cite(self, path, line, end=None):
        end = end or line
        assert 1 <= line <= end <= len(self.files[path]), (path, line, end)
        ref = "e" + key(self.pin, path, line, end)
        self.evidence[ref] = dict(pin=self.pin, file=path, line=line, end=end)
        return ref

    def node(self, kind, name, path, line, end=None, **attrs):
        ident = "n" + key(kind, path, name, line)
        self.nodes[ident] = dict(
            id=ident,
            kind=kind,
            name=name,
            file=path,
            scope=scope(path),
            ref=self.cite(path, line, end),
            **attrs,
        )
        if kind != "module":
            self.edge("owns", self.modules[path], ident, path, line, "syntax")
        return ident

    def edge(self, kind, a, b, path, line, mode="candidate", **attrs):
        ref = self.cite(path, line)
        sig = (kind, a, b, ref, mode, attrs.get("symbol"))
        if sig not in self.seen:
            self.seen.add(sig)
            self.edges.append(dict(id="r" + key(*sig), kind=kind, src=a, dst=b, ref=ref, mode=mode, **attrs))

    def gap(self, path, line, reason):
        self.gaps.append(dict(ref=self.cite(path, line), reason=reason))

    def build(self):
        """Read literal build declarations only. Never evaluate CMake or Cargo."""
        links, tests, definitions, cargo = [], set(), [], {}
        for path, rows in self.files.items():
            f = PathKey(path)
            src = "\n".join(rows)
            if f.name == "CMakeLists.txt":
                # Keep line offsets while dropping comments. Dynamic arguments stay unresolved.
                clean = re.sub(r"(?m)#.*$", "", src)
                wrappers = set()
                for m in re.finditer(r"(?ims)^\s*function\s*\(\s*(\w+).*?\)(.*?)^\s*endfunction", clean):
                    if re.search(r"(?i)\badd_test\s*\(", m[2]):
                        wrappers.add(m[1].lower())
                for m in re.finditer(r"(?im)^[ \t]*(\w+)\s*\(([^()]*)\)", clean):
                    cmd, args = m[1].lower(), m[2].replace('"', "").split()
                    line = clean.count("\n", 0, m.start()) + 1
                    if not args or "$" in args[0]:
                        continue
                    name = args[0]
                    if cmd == "add_test":
                        name = args[1] if name == "NAME" and len(args) > 1 else name
                        tests.add(name)
                        if "COMMAND" in args:
                            command = args[args.index("COMMAND") + 1 :]
                            if command:
                                tests.add(command[0])
                        definitions.append((path, line, name, "test", args[1:]))
                    elif cmd in {"add_library", "add_executable", "add_custom_target"} | wrappers:
                        kind = (
                            "test"
                            if cmd in wrappers or TEST.search(name)
                            else "executable"
                            if cmd == "add_executable"
                            else "build"
                            if cmd == "add_custom_target"
                            else "static"
                            if "STATIC" in args
                            else "library"
                        )
                        definitions.append((path, line, name, kind, args[1:]))
                    elif cmd in {"target_link_libraries", "add_dependencies"}:
                        links.extend(
                            (name, dep, path, line, cmd)
                            for dep in args[1:]
                            if dep not in {"PRIVATE", "PUBLIC", "INTERFACE"}
                        )
            elif f.name in {"Cargo.toml", "pyproject.toml", "package.json"}:
                try:
                    obj = json.loads(src) if f.suffix == ".json" else tomllib.loads(src)
                    if f.name == "Cargo.toml":
                        name = obj.get("package", {}).get("name", f.parent.name)
                        lib = obj.get("lib", {})
                        if "staticlib" in lib.get("crate-type", []):
                            line = next((i for i, r in enumerate(rows, 1) if "staticlib" in r), 1)
                            cargo[f.parent] = self.node(
                                "target", name, path, line, role="staticlib", language="rust"
                            )
                        for dep in obj.get("dependencies", {}):
                            line = next(
                                (i for i, r in enumerate(rows, 1) if r.strip().startswith(dep + " ")), 1
                            )
                            self.edge(
                                "depends",
                                cargo.get(f.parent, self.modules[path]),
                                None,
                                path,
                                line,
                                "build",
                                symbol=dep,
                            )
                    else:
                        entries = (
                            obj.get("project", {}).get("scripts", {})
                            if f.suffix == ".toml"
                            else obj.get("bin", {})
                        )
                        if isinstance(entries, str):
                            entries = {obj.get("name", path): entries}
                        for name, value in entries.items():
                            line = next((i for i, r in enumerate(rows, 1) if str(value) in r), 1)
                            self.node("entry", name, path, line, role="registration", binding=str(value))
                except (ValueError, AttributeError, TypeError):
                    self.gap(path, 1, "清单结构无法解析")
        for path, line, name, role, args in definitions:
            if name in self.targets:
                continue
            if name in tests:
                role = "test"
            t = self.targets[name] = self.node("target", name, path, line, role=role)
            folder = PathKey(path).parent
            if "IMPORTED" in args and folder in cargo:
                self.edge("artifact", t, cargo[folder], path, line, "candidate")
            for arg in args:
                source = str(folder / arg)
                if source in self.modules:
                    self.edge("compiles", t, self.modules[source], path, line, "build")
                elif "$" in arg and role in {"static", "library", "executable"}:
                    self.gap(path, line, "动态构建参数 " + arg)
        for src, dst, path, line, cmd in links:
            if src in self.targets:
                self.edge(
                    "links" if cmd == "target_link_libraries" else "depends",
                    self.targets[src],
                    self.targets.get(dst),
                    path,
                    line,
                    "build",
                    symbol=dst,
                )
        for folder, target in cargo.items():
            for path, module in self.modules.items():
                if PathKey(path).is_relative_to(folder / "src") and path.endswith(".rs"):
                    self.edge("contains", target, module, path, 1, "candidate")

    def export(self):
        return dict(
            schema="invaria.panorama/1",
            pin=self.pin,
            nodes=self.nodes,
            edges=self.edges,
            evidence=self.evidence,
            files=self.files,
            gaps=self.gaps,
            excluded=self.excluded,
            versions=self.versions,
            runtimeObserved=False,
        )
