"""Static Python facts for a caller-selected snapshot. No target imports or evaluation."""
from __future__ import annotations

import ast
from collections import defaultdict
from pathlib import PurePosixPath
import sys

FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)


def module_index(paths, roots):
    """Only the repository, conventional src/ and declared import roots expose modules.

    Keep physical package identities. A duplicate package can shadow a symbol
    even if only one of the two packages defines that particular function.
    No PYTHONPATH, package metadata, sys.path or environment imports are used.
    """
    aliases, owners = {}, defaultdict(set)
    roots = tuple(dict.fromkeys((".", "src", *roots)))
    for file in paths:
        path = PurePosixPath(file)
        names = []
        for root in roots:
            if not path.is_relative_to(root):
                continue
            relative = path.relative_to(root)
            parts = relative.parts[:-1]
            for length in range(1, len(parts)+1):
                package = parts[:length]
                owners[".".join(package)].add(PurePosixPath(root, *package))
            if relative.name != "__init__.py":
                parts += (relative.stem,)
                owners[".".join(parts)].add(path)
            if parts:
                names.append(".".join(parts))
        aliases[file] = tuple(dict.fromkeys(names))
    ambiguous = {name for name, sources in owners.items() if len(sources) > 1}
    ambiguous.update(sys.stdlib_module_names.intersection(owners))
    return aliases, ambiguous, roots


def dotted(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        head = dotted(node.value)
        if head:
            return head + "." + node.attr
    return ""


def parameters(node):
    args = node.args
    return [arg for arg in [*args.posonlyargs, *args.args, args.vararg, *args.kwonlyargs, args.kwarg] if arg]


class Source:
    def __init__(self, file, text, modules):
        self.file = file
        path = PurePosixPath(file)
        self.package = path.parts[:-1]
        self.modules = modules
        self.lines = text.replace("\r\n", "\n").replace("\r", "\n").encode("utf-8").split(b"\n")

    def expr(self, node, *, multiline=False):
        """AST column offsets count UTF-8 bytes. Avoid re-splitting the file for every expression."""
        if node is None:
            return ""
        start, end = node.lineno - 1, node.end_lineno - 1
        if start == end:
            data = self.lines[start][node.col_offset:node.end_col_offset]
        else:
            parts = [self.lines[start][node.col_offset:], *self.lines[start+1:end],
                     self.lines[end][:node.end_col_offset]]
            data = b"\n".join(parts) if multiline else b" ".join(part.strip() for part in parts)
        return data.decode("utf-8")


class Scope(ast.NodeVisitor):
    """Collect bindings for one lexical scope. A shadowed name never resolves by spelling alone."""

    def __init__(self, src, node):
        self.src = src
        self.names = defaultdict(list)
        self.parameters = set()
        self.member_changes = []
        self.generator = False
        self.star = False
        self.direct = set(node.body)
        if isinstance(node, FUNCTIONS):
            for arg in parameters(node):
                self.parameters.add(arg.arg)
                self.bind(arg.arg)
        for stmt in node.body:
            self.visit(stmt)

    def bind(self, name, kind="dynamic", path=""):
        # Two assignments of the same syntactic category are still a rebind.
        self.names[name].append((kind, path))

    def visit_FunctionDef(self, node):
        self.bind(node.name, "local", node.name)
        if node not in self.direct:
            self.bind(node.name)
        # A walrus in a default, decorator or base is evaluated in this
        # scope. Bindings in the nested body belong to its own visitor.
        for deco in node.decorator_list:
            self.visit(deco)
        if isinstance(node, ast.ClassDef):
            for expr in (*node.bases, *node.keywords):
                self.visit(expr)
        else:
            self.visit(node.args)
            if node.returns:
                self.visit(node.returns)

    visit_ClassDef = visit_AsyncFunctionDef = visit_FunctionDef

    def visit_Lambda(self, node):
        self.visit(node.args)

    def visit_Yield(self, node):
        # Nested declarations visit their headers here but own their bodies.
        self.generator = True
        self.generic_visit(node)

    visit_YieldFrom = visit_Yield

    # The comprehension target is local, but named expressions within the
    # items and filters bind in the containing non-comprehension scope.
    def visit_comprehension(self, node):
        self.visit(node.iter)
        for guard in node.ifs:
            self.visit(guard)

    def visit_Name(self, node):
        if isinstance(node.ctx, (ast.Store, ast.Del)):
            self.bind(node.id)

    def visit_Attribute(self, node):
        if isinstance(node.ctx, (ast.Store, ast.Del)):
            self.member_changes.append(node)
        self.generic_visit(node)

    def visit_Call(self, node):
        if len(node.args) >= 2 and dotted(node.func).split('.')[-1] in ('setattr', 'delattr'):
            self.member_changes.append(node)
        self.generic_visit(node)

    def visit_ExceptHandler(self, node):
        if node.name:
            self.bind(node.name)
        self.generic_visit(node)

    def visit_MatchAs(self, node):
        if node.name:
            self.bind(node.name)
        self.generic_visit(node)

    visit_MatchStar = visit_MatchAs

    def visit_MatchMapping(self, node):
        if node.rest:
            self.bind(node.rest)
        self.generic_visit(node)

    def visit_Import(self, node):
        for alias in node.names:
            name = alias.asname or alias.name.partition(".")[0]
            self.bind(name, "import", alias.name if alias.asname else name)
            if node not in self.direct:
                self.bind(name)

    def visit_ImportFrom(self, node):
        parent = self.src.package[:len(self.src.package) + 1 - node.level] if node.level else ()
        for alias in node.names:
            if alias.name == "*":
                self.star = True
                continue
            name = alias.asname or alias.name
            path = ".".join(p for p in (*parent, node.module, alias.name) if p)
            self.bind(name, "import", path)
            if node not in self.direct or node.level > len(self.src.package):
                self.bind(name)
