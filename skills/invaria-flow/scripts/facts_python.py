"""Static Python facts for a caller-selected snapshot. No target imports or evaluation."""
from __future__ import annotations

import ast
from collections import defaultdict
from pathlib import Path, PurePosixPath
import sys

from facts_dispatch import python_findings, python_selection
from facts_python_flow import Flow
from facts_python_outcomes import gaps
from facts_python_routes import Routes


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
    return aliases, ambiguous


def dotted(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        head = dotted(node.value)
        if head:
            return head + "." + node.attr
    return ""


def annotation(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        if all(part.isidentifier() for part in node.value.split(".")):
            return node.value
    return dotted(node)


def parameters(node):
    args = node.args
    return [arg for arg in [*args.posonlyargs, *args.args, args.vararg, *args.kwonlyargs, args.kwarg] if arg]


class Source:
    def __init__(self, file, text, modules):
        self.file = file
        path = PurePosixPath(file)
        self.package = path.parts[:-1]
        self.modules = modules
        self.lines = text.encode("utf-8").split(b"\n")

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

    def __init__(self, src, node, parent=None, prefix="", owner=""):
        self.src, self.parent, self.prefix = src, parent, prefix
        self.names = defaultdict(set)
        self.member_writes = set()
        self.definitions = []
        self.parameters = set()
        self.star = False
        self.statements = node.body
        self.direct = set(node.body)
        if isinstance(node, FUNCTIONS):
            positional = [*node.args.posonlyargs, *node.args.args]
            static = any(dotted(dec).split(".")[-1] == "staticmethod" for dec in node.decorator_list)
            for arg in parameters(node):
                self.parameters.add(arg.arg)
                if owner and positional and arg == positional[0] and not static:
                    self.bind(arg.arg, "self", owner)
                elif hint := annotation(arg.annotation):
                    self.bind(arg.arg, "type", hint)
                else:
                    self.bind(arg.arg)
        for stmt in node.body:
            self.visit(stmt)

    def bind(self, name, kind="dynamic", path=""):
        self.names[name].add((kind, path))

    def visit_FunctionDef(self, node):
        symbol = self.prefix + node.name
        self.definitions.append((node, symbol))
        self.bind(node.name, "local", symbol)
        if node not in self.direct:
            self.bind(node.name)

    visit_ClassDef = visit_AsyncFunctionDef = visit_FunctionDef

    def visit_Lambda(self, node):
        pass

    # Iteration variables are local to a comprehension, never to this function.
    visit_ListComp = visit_DictComp = visit_SetComp = visit_GeneratorExp = visit_Lambda

    def visit_Name(self, node):
        if isinstance(node.ctx, (ast.Store, ast.Del)):
            self.bind(node.id)

    def visit_Attribute(self, node):
        if isinstance(node.ctx, (ast.Store, ast.Del)) and (name := dotted(node)):
            self.member_writes.add(name)
        self.generic_visit(node)

    def visit_Assign(self, node):
        name = node.targets[0] if isinstance(node, ast.Assign) and len(node.targets) == 1 else None
        if isinstance(node, ast.AnnAssign):
            name = node.target
        hint = annotation(node.annotation) if isinstance(node, ast.AnnAssign) else ""
        if not hint and isinstance(node.value, ast.Call):
            hint = dotted(node.value.func)
        if hint and isinstance(name, ast.Name):
            self.bind(name.id, "instance", hint)
            if node.value:
                self.visit(node.value)
        else:
            self.generic_visit(node)

    visit_AnnAssign = visit_Assign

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

    def lookup(self, path, allow_type=True):
        head, _, tail = path.partition(".")
        scope = self
        shadow = False
        while scope:
            shadow |= scope.star
            if head in scope.names:
                keys = set()
                bindings = scope.names[head]
                kind = "ambiguous" if shadow or len(bindings) > 1 else next(iter(bindings))[0]
                for origin, key in bindings:
                    if origin in ("local", "self"):
                        key = self.src.file + "::" + key
                    if origin in ("type", "instance"):
                        source = scope.parent if origin == "type" else scope
                        if allow_type and tail and source:
                            keys.update(source.lookup(key + "." + tail, False)[1])
                    elif key:
                        keys.add(key + ("." + tail if tail else ""))
                if kind == "dynamic" and head in scope.parameters:
                    kind = "parameter"
                return kind, sorted(keys)
            scope = scope.parent
        return "unknown", []


class Project:
    def __init__(self, ambiguous=()):
        self.functions, self.diagnostics, self.calls = [], [], []
        self.contracts, self.checks, self.selections = {}, [], []
        self.index, self.methods = defaultdict(list), defaultdict(list)
        self.exports = defaultdict(set)
        self.routes = Routes()
        self.ambiguous = ambiguous

    def extend(self, file):
        # Keep a file isolated until the whole syntax tree has been visited. A malformed
        # or excessively deep tree must not leave partial facts in the project index.
        self.functions.extend(file.functions)
        self.calls.extend(file.calls)
        self.contracts.update(file.contracts)
        self.checks.extend(file.checks)
        self.selections.extend(file.selections)
        self.routes.extend(file.routes)
        for key, ids in file.index.items():
            self.index[key].extend(ids)
        for method, ids in file.methods.items():
            self.methods[method].extend(ids)
        for key, aliases in file.exports.items():
            self.exports[key].update(aliases)

    def collect(self, scope, owner="", nested=False):
        src = scope.src
        self.routes.declarations(scope, src.modules, dotted)
        if not scope.parent and not scope.star:
            for name, bindings in scope.names.items():
                if len(bindings) == 1:
                    kind, imported = next(iter(bindings))
                    if kind == "import":
                        for module in src.modules:
                            self.exports[module + "." + name].add(imported)
        for node, symbol in scope.definitions:
            # Functions defined in a class do not capture the class namespace.
            parent = scope.parent if owner else scope
            if isinstance(node, ast.ClassDef):
                self.collect(Scope(src, node, parent, symbol + "."), symbol, nested)
                continue
            local = src.file + "::" + symbol
            key = local if not self.index[local] else local + "@" + str(node.lineno)
            self.index[local].append(key)
            if owner:
                self.methods[src.package, node.name].append(key)
            if not nested:
                for module in src.modules:
                    self.index[module + "." + symbol].append(key)
            fn = dict(id=key, file=src.file, symbol=symbol, language="python",
                      line=node.lineno, end=node.end_lineno,
                      public=not nested and not any(p.startswith("_") for p in symbol.split(".")),
                      params=[arg.arg for arg in parameters(node)], calls=[], branches=[], returns=[],
                      assertions=[], test=node.name.startswith("test_") or node.name == "test")
            if node.returns:
                fn["returnType"] = src.expr(node.returns)
            if node.decorator_list:
                fn["decorators"] = [src.expr(dec) for dec in node.decorator_list]
                fn["decoratorSites"] = [dict(line=d.lineno, end=d.end_lineno, text=src.expr(d, multiline=True))
                                        for d in node.decorator_list]
                if node in scope.direct:
                    for dec in node.decorator_list:
                        self.routes.site(scope, dec, key, True, dotted)
            self.functions.append(fn)
            body = Scope(src, node, parent, symbol + ".<locals>.", owner)
            flow = Flow(body, fn, self.record)
            contract, checks = flow.analyze(node)
            self.routes.responses(body, fn, flow, dotted)
            self.contracts[key] = contract
            self.checks.extend(checks)
            if selection := python_selection(fn, node, flow):
                self.selections.append(selection)
            self.collect(body, nested=True)

    def record(self, scope, node, row, shadowed):
        expr = node.func
        path = dotted(expr)
        method = expr.attr if isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name) else ""
        if isinstance(expr, ast.Call) and dotted(expr.func) == "getattr" and len(expr.args) == 2:
            if isinstance(expr.args[1], ast.Constant) and isinstance(expr.args[1].value, str):
                method = expr.args[1].value
        if isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Call) and dotted(expr.value.func):
            origin = "type"
            keys = scope.lookup(dotted(expr.value.func) + "." + expr.attr)[1]
        elif not path or path.partition(".")[0] in shadowed:
            origin, keys = "dynamic", []
        else:
            origin, keys = scope.lookup(path)
        indirect = isinstance(expr, (ast.Call, ast.Subscript))
        self.calls.append((scope.src.file, row, origin, keys, method, indirect))

    def conflict(self, name):
        if "::" not in name:
            while name:
                if name in self.ambiguous:
                    return True
                name = name.rpartition(".")[0]
        return False

    def resolve(self, key):
        """Follow explicit re-exports, bounded even in the presence of import cycles."""
        pending, seen, result = [key], set(), set()
        ambiguous = False
        while pending and len(seen) < 32:
            name = pending.pop()
            if name in seen:
                continue
            seen.add(name)
            ambiguous |= self.conflict(name)
            result.update(self.index.get(name, ()))
            if "::" not in name:
                prefix = name
                while "." in prefix:
                    for ref in sorted(self.exports.get(prefix, ())):
                        pending.append(ref + name[len(prefix):])
                    prefix = prefix.rpartition(".")[0]
        return sorted(result), ambiguous or bool(pending)

    def targets(self, key):
        choices, ambiguous = self.resolve(key)
        return [] if ambiguous else choices

    def finish(self):
        for file, row, origin, keys, method, indirect in self.calls:
            bindings = [self.resolve(key) for key in keys]
            choices = sorted({target for targets, _ in bindings for target in targets})
            if choices and any(conflict for _, conflict in bindings):
                origin = "ambiguous"
            if not keys and method and (origin == "parameter" or indirect):
                # Receiver spelling alone is too weak to search every package for
                # commonplace method names such as get, clean, or save.
                package = PurePosixPath(file).parts[:-1]
                choices = sorted(self.methods.get((package, method), ()))
            row.update(target=None, candidates=[], resolution=origin)
            if len(choices) == 1 and origin in ("local", "self", "import"):
                row["target"] = choices[0]
            elif choices:
                row["candidates"] = choices[:24]
                if len(choices) > 24:
                    row["candidateCount"] = len(choices)
                self.diagnostics.append(dict(file=file, line=row["line"],
                    message=f'{row["name"]} 有 {len(choices)} 个静态候选，接收者或名称绑定需核实。'))
            elif indirect:
                self.diagnostics.append(dict(file=file, line=row["line"],
                    message=f'{row["name"]} 为动态调用，无法静态确定目标。'))
        findings = gaps(self.checks, self.contracts, self.diagnostics)
        findings.extend(python_findings(self.selections, self.contracts, self.diagnostics))
        return dict(language="python", engine="python-ast", functions=self.functions,
                    findings=findings, diagnostics=self.diagnostics)


def analyze(root: Path, paths: list[str], *, python_roots=()) -> dict:
    modules, ambiguous = module_index(paths, python_roots)
    project = Project(ambiguous)
    root = root.resolve()
    for file in sorted(set(paths)):
        path = root / file
        if Path(file).is_absolute() or not path.is_relative_to(root) or path.resolve() != path or not path.is_file():
            raise ValueError(f"Python 输入必须是快照中的普通文件：{file}")
        text = ""
        try:
            text = path.read_text(encoding="utf-8-sig")
            tree = ast.parse(text, filename=file)
            unit = Project()
            unit.collect(Scope(Source(file, text, modules[file]), tree))
        except (SyntaxError, ValueError, RecursionError) as exc:
            line = max(1, min(getattr(exc, "lineno", None) or 1, text.count("\n") + 1))
            reason = getattr(exc, "msg", type(exc).__name__)
            project.diagnostics.append(dict(file=file, line=line, message=f"Python 源码未解析（{reason}）。"))
            continue
        project.extend(unit)
    project.routes.attach(project, set(paths), python_roots)
    return project.finish()
