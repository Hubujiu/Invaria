"""Offline Tree-sitter primitives for the selected UTF-8 source bytes.

Only load grammars installed in the interpreter environment and pinned by this
Skill. The returned tree preserves syntax errors and missing tokens. Adapters
choose which declarations to trust and how to report those errors.
"""
import re
import site
import sys
from email.parser import HeaderParser
from functools import lru_cache
from importlib import import_module
from importlib.machinery import PathFinder
from importlib.metadata import distribution
from importlib.util import find_spec
from pathlib import Path

COMMENT = {"comment", "line_comment", "block_comment"}
_PACKAGES = {
    "python": "tree_sitter_python",
    "go": "tree_sitter_go",
    "java": "tree_sitter_java",
    "csharp": "tree_sitter_c_sharp",
    "rust": "tree_sitter_rust",
    "javascript": "tree_sitter_javascript",
    "typescript": "tree_sitter_typescript",
    "tsx": "tree_sitter_typescript",
}

_LOCK = Path(__file__).resolve().parents[1] / "requirements-universal.txt"


@lru_cache(maxsize=2)
def _pins(content):
    return tuple(re.findall(r"^(tree-sitter[\w-]*)==([\d.]+)", content, re.MULTILINE))


def pinned_versions():
    # Read the lock on each request, including same-size replacements in a long-lived process.
    return dict(_pins(_LOCK.read_text("utf8")))


@lru_cache(maxsize=16)
def _wheel_version(metadata):
    # Reuse parsed headers only while the actual wheel metadata is unchanged.
    return HeaderParser().parsestr(metadata)["Version"]


def _check_package(package, versions, pins):
    name = package.replace("_", "-")
    installed = distribution(name)
    actual = versions[name] = _wheel_version(installed.read_text("METADATA") or "")
    expected = pins.get(name)
    if not expected or actual != expected:
        raise ValueError(f"{name} 需要 {expected}，当前为 {actual}")
    spec = find_spec(package)
    if not spec or not spec.origin:
        raise ImportError(package)
    return package, actual, Path(installed.locate_file("")), spec.origin


@lru_cache(maxsize=16)
def _grammar(grammar, packages, search_path):
    """Share immutable languages only after validating the wheel and import origins."""
    sites = {Path(path).resolve() for path in site.getsitepackages()}
    if site.ENABLE_USER_SITE:
        sites.add(Path(site.getusersitepackages()).resolve())
    for package, _, directory, origin in packages:
        spec = PathFinder.find_spec(package, search_path)
        directory = directory.resolve()
        if (directory not in sites or not spec or spec.origin != origin
                or Path(origin).resolve() != directory / package / "__init__.py"):
            raise ImportError(f"{package} 的位置与解释器安装目录不符")
    from tree_sitter import Language, Parser
    module = import_module(_PACKAGES[grammar])
    factory = "language_" + grammar if grammar in {"typescript", "tsx"} else "language"
    return Parser, Language(getattr(module, factory)())


def parser_for(grammar, versions):
    """Return a fresh parser and record the runtime and grammar distribution versions."""
    try:
        package = _PACKAGES[grammar]
        pins = pinned_versions()
        packages = tuple(_check_package(name, versions, pins) for name in ("tree_sitter", package))
        parser, language = _grammar(grammar, packages, tuple(sys.path))
        return parser(language)
    except (KeyError, ImportError, AttributeError, ValueError, TypeError, OSError) as error:
        raise RuntimeError(
            f"{grammar} 语法解析依赖不可用或版本不符（{error}），请在隔离环境安装 skills/invaria-flow/requirements-universal.txt"
        ) from error


def parse_source(grammar, raw: bytes):
    """Parse a single buffer without normalizing its byte offsets or line endings."""
    if not isinstance(raw, bytes):
        raise TypeError("parse_source requires UTF-8 bytes")
    raw.decode("utf8")
    return parser_for(grammar, {}).parse(raw)


def field(node, *names):
    if node:
        for name in names:
            if (child := node.child_by_field_name(name)) is not None:
                return child


def children(node):
    return [n for n in node.named_children if n.type not in COMMENT] if node else []


def walk(node, stop=()):
    """Named nodes in source order, including stop nodes but excluding their children."""
    stack = [node]
    while stack:
        current = stack.pop()
        yield current
        if current.type not in stop:
            stack.extend(reversed(children(current)))


def unwrap(node, kinds=("parenthesized_expression", "expression_list", "argument")):
    while node and node.type in kinds:
        parts = children(node)
        if len(parts) != 1:
            break
        node = parts[0]
    return node


def text(node):
    """A bounded excerpt. Use node.text for exact bytes, including long identifiers."""
    if not node:
        return ""
    if node.end_byte - node.start_byte > 1024:
        return node.text[:1024].decode("utf8", "ignore") + "…"
    return node.text.decode("utf8")


def line(node):
    return node.start_point.row + 1


def span(node):
    """One-based inclusive lines from Tree-sitter's half-open UTF-8 byte positions."""
    first = line(node)
    return {"line": first, "end": max(first, node.end_point.row + int(node.end_point.column > 0))}
