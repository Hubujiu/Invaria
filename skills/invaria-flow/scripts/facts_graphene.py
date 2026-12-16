"""Source declarations from explicitly constructed Graphene schemas.

Only the selected Python snapshot is read. No code, decorators, imports or
GraphQL schemas from the target are run. An assembly site says nothing about
HTTP mounting. Syntax roles describe definitions, never observed call edges.
"""

import ast
import re
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from facts_python import dotted as ident
from facts_python import module_index, parameters

FN = (ast.FunctionDef, ast.AsyncFunctionDef)
BAD = object()
ROOTS = ("query", "mutation", "subscription")
BUILTINS = {"ObjectType", "Mutation", "Field", "Schema", "Argument", "ConnectionField", "Scalar", "Node"}
SCALARS = {
    "String",
    "ID",
    "Int",
    "Boolean",
    "Float",
    "Date",
    "DateTime",
    "Time",
    "Decimal",
    "UUID",
    "JSONString",
    "List",
    "NonNull",
    "Base64",
    "BigInt",
    "Duration",
}
GRAPHENE_MODULES = {"graphene", "graphene.types", "graphene.relay"}
GRAPHENE_CLASSES = {
    "graphene.types.objecttype.ObjectType": "ObjectType",
    "graphene.types.mutation.Mutation": "Mutation",
    "graphene.types.field.Field": "Field",
    "graphene.types.schema.Schema": "Schema",
    "graphene.types.argument.Argument": "Argument",
    "graphene.relay.connection.ConnectionField": "ConnectionField",
    "graphene.relay.node.Node": "Node",
}
DJANGO_FIELDS = {
    "graphene_django.filter.DjangoFilterConnectionField",
    "graphene_django.filter.fields.DjangoFilterConnectionField",
    "graphene_django.DjangoListField",
    "graphene_django.fields.DjangoListField",
    "graphene_django.DjangoConnectionField",
    "graphene_django.fields.DjangoConnectionField",
}
IDENT = re.compile(r"[_A-Za-z][_0-9A-Za-z]*\Z")


def assigned(node):
    if isinstance(node, ast.AnnAssign):
        return node.target
    if isinstance(node, ast.Assign) and len(node.targets) == 1:
        return node.targets[0]


def argument(call, name, pos=None):
    args = [kw.value for kw in call.keywords if kw.arg == name]
    if pos is not None and len(call.args) > pos:
        args.append(call.args[pos])
    if (
        len(args) > 1
        or any(kw.arg is None for kw in call.keywords)
        or any(isinstance(x, ast.Starred) for x in call.args)
    ):
        return BAD
    return next(iter(args), None)


def direct_symbols(statements):
    """Direct, unique names only. Conditional assignments are opaque."""
    symbols = {}

    def record(name, value):
        if name in symbols:
            symbols[name] = BAD
        elif name:
            symbols[name] = value

    class Writes(ast.NodeVisitor):
        def visit_Name(self, n):
            if isinstance(n.ctx, (ast.Store, ast.Del)):
                record(n.id, BAD)

        def visit_ExceptHandler(self, n):
            if n.name:
                record(n.name, BAD)
            self.generic_visit(n)

        visit_MatchAs = visit_MatchStar = visit_ExceptHandler

        def visit_MatchMapping(self, n):
            if n.rest:
                record(n.rest, BAD)
            self.generic_visit(n)

        def visit_FunctionDef(self, n):
            record(n.name, BAD)

        visit_AsyncFunctionDef = visit_ClassDef = visit_FunctionDef

        def visit_Import(self, n):
            for a in n.names:
                record(a.asname or a.name.partition(".")[0], BAD)

        visit_ImportFrom = visit_Import

        def visit_Lambda(self, n):
            pass

        visit_ListComp = visit_SetComp = visit_DictComp = visit_GeneratorExp = visit_Lambda

    for node in statements:
        if isinstance(node, (*FN, ast.ClassDef)):
            record(node.name, node)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for a in node.names:
                head = a.asname or a.name.partition(".")[0]
                # import p.left and import p.right bind the same package. Choose
                # the matching import at the use site, never a suffix match.
                if isinstance(node, ast.Import) and not a.asname:
                    if isinstance(symbols.get(head), list):
                        symbols[head].append((node, a))
                    else:
                        record(head, [(node, a)])
                else:
                    record(head, (node, a))
        elif isinstance(assigned(node), ast.Name):
            if getattr(node, "value", None) is not None:
                record(assigned(node).id, node)
        elif isinstance(
            node,
            (
                ast.If,
                ast.With,
                ast.Try,
                ast.TryStar,
                ast.For,
                ast.Match,
                ast.AugAssign,
                ast.Assign,
                ast.Delete,
                ast.While,
                ast.Expr,
            ),
        ):
            Writes().visit(node)
    return symbols


@dataclass(eq=False)
class Module:
    file: str
    package: tuple
    symbols: dict
    assignments: list
    writes: list

    def step(self, node, kind):
        line = node if isinstance(node, int) else node.lineno
        return {"file": self.file, "line": line, "kind": kind}


@dataclass(eq=False)
class Symbol:
    key: str
    module: Module
    node: ast.AST


def framework(name):
    if name in DJANGO_FIELDS:
        return name
    if name in GRAPHENE_CLASSES:
        return "graphene." + GRAPHENE_CLASSES[name]
    head, _, tail = name.rpartition(".")
    if head in GRAPHENE_MODULES and tail in BUILTINS | SCALARS:
        return "graphene." + tail
    if name in ("graphql.GraphQLField", "graphql.type.GraphQLField", "graphql.type.definition.GraphQLField"):
        return "graphql.GraphQLField"
    return ""


def is_test(file):
    p = PurePosixPath(file)
    return (
        any(name in {"tests", "test", "__tests__"} for name in p.parts[:-1])
        or p.name.startswith("test_")
        or p.stem.endswith("_test")
        or p.stem in ("tests", "conftest")
    )


def single_return(node):
    """A factory with early/conditional returns or yields cannot prove a binding."""
    if not isinstance(node, ast.FunctionDef) or node.decorator_list:
        return None
    if not node.body or not isinstance(node.body[-1], ast.Return):
        return None

    def opaque(n):
        if isinstance(n, (*FN, ast.ClassDef, ast.Lambda)):
            return False
        if isinstance(n, (ast.Return, ast.Yield, ast.YieldFrom)):
            return True
        return any(opaque(child) for child in ast.iter_child_nodes(n))

    if any(opaque(n) for n in node.body[:-1]):
        return None
    return node.body[-1]


def local_names(fn):
    return set(direct_symbols(fn.body)).union(p.arg for p in parameters(fn))


def writes(statements):
    """Explicit member replacement, including conditional and aliased assignments."""

    def visit(node):
        if isinstance(node, (*FN, ast.ClassDef, ast.Lambda)):
            return
        if isinstance(node, ast.Attribute) and isinstance(node.ctx, (ast.Store, ast.Del)):
            yield (ident(node.value), node.attr, node)
        if isinstance(node, ast.Call) and ident(node.func) in {"setattr", "delattr"} and len(node.args) >= 2:
            key = getattr(node.args[1], "value", None)
            yield (ident(node.args[0]), key if isinstance(key, str) else "*", node)
        for child in ast.iter_child_nodes(node):
            yield from visit(child)

    for stmt in statements:
        yield from visit(stmt)


class Graph:
    def __init__(self, root, paths, roots):
        self.modules = {}
        self.names = defaultdict(set)
        self.members = {}
        self.symbols = {}
        self._bases, self._mro = {}, {}
        self.overrides = defaultdict(dict)
        self.replacements = set()
        self.decorators = {}
        aliases, self.ambiguous = module_index(paths, roots)
        for path, names in aliases.items():
            for name in names:
                self.names[name].add(path)
        self.framework_local = {name.partition(".")[0] for name in self.names}
        for path in paths:
            try:
                body = ast.parse((root / path).read_text(encoding="utf-8-sig"), filename=path).body
                assignments = [n for n in body if assigned(n) is not None and isinstance(n.value, ast.Call)]
                mod = Module(
                    path, PurePosixPath(path).parts[:-1], direct_symbols(body), assignments, list(writes(body))
                )
                members = {
                    name: direct_symbols(n.body)
                    for name, n in mod.symbols.items()
                    if isinstance(n, ast.ClassDef)
                }
            except (SyntaxError, UnicodeError, RecursionError, ValueError):
                continue
            self.modules[path] = mod
            for name, item in mod.symbols.items():
                if not isinstance(item, (*FN, ast.ClassDef)):
                    continue
                key = path + "::" + name
                self.symbols[key] = Symbol(key, mod, item)
                self.record_decorators(mod, item, {})
                if isinstance(item, ast.ClassDef):
                    self.members[key] = members[name]
                    item.body = []
                    for local, method in members[name].items():
                        if isinstance(method, FN):
                            target = key + "." + local
                            self.symbols[target] = Symbol(target, mod, method)
                            self.record_decorators(mod, method, members[name])
                            # Only dispatch and custom resolver wrappers require method bodies.
                            if local not in ("mutate", "wrap_resolve", "get_resolver"):
                                method.body = [n for n in method.body if isinstance(n, ast.Raise)]
                elif not any(
                    isinstance(n, ast.Return) and isinstance(n.value, (ast.Call, ast.Name)) for n in item.body
                ):
                    item.body = []
        for mod in self.modules.values():
            for owner, name, node in mod.writes:
                key = self.resolve(mod, owner, [])
                if key in self.members or key.startswith("graphene."):
                    self.overrides[key][name] = mod.step(node, "replacement")
                elif owner and name != "*":
                    replaced = self.resolve(mod, owner + "." + name, [])
                    if replaced:
                        self.replacements.add(replaced)

    def record_decorators(self, mod, node, scope):
        """Only plain built-in descriptors have known semantics here."""
        for decorator in node.decorator_list:
            name = ident(decorator)
            if (
                name in {"staticmethod", "classmethod"}
                and name not in mod.symbols
                and name not in scope
                and isinstance(node, FN)
            ):
                continue
            self.decorators.setdefault((mod.file, node.lineno), []).append(mod.step(decorator, "decorator"))

    def mark_wrapped(self, row):
        trace = []
        for item in row["evidence"]:
            if item["kind"] in {
                "class",
                "root",
                "mutation-type",
                "field-type",
                "resolver",
                "resolver-convention",
                "explicit-resolver",
                "mutate",
                "hook",
                "field-wrapper",
            }:
                trace.extend(self.decorators.get((item["file"], item["line"]), ()))
            trace.append(item)
        row["evidence"] = list({(r["file"], r["line"], r["kind"]): r for r in trace}.values())
        if any(step["kind"] in ("decorator", "field-wrapper") for step in trace):
            row["wrapped"] = True
            row["limits"].append("声明经过装饰器或字段包装，实际调度未确认。")

    def resolve(self, mod, name, record, seen=()):
        if not name or len(seen) > 24 or (mod.file, name) in seen or "*" in mod.symbols:
            return ""
        head, _, rest = name.partition(".")
        binding = mod.symbols.get(head)
        if isinstance(binding, list):
            imports = [item for item in binding if name == item[1].name or name.startswith(item[1].name + ".")]
            binding = max(imports, key=lambda i: len(i[1].name), default=None)
        if binding is BAD or binding is None:
            return ""
        seen = (*seen, (mod.file, name))
        if isinstance(binding, tuple):
            node, alias = binding
            record.append(mod.step(alias, "import"))
            if isinstance(node, ast.ImportFrom):
                if node.level > len(mod.package):
                    return ""
                prefix = mod.package[: len(mod.package) + 1 - node.level] if node.level else ()
                name = ".".join(part for part in (*prefix, node.module, alias.name, rest) if part)
            else:
                name = ".".join(part for part in (alias.name if alias.asname else head, rest) if part)
            if name.partition(".")[0] not in self.framework_local and (key := framework(name)):
                return "" if key in self.replacements else key
            parts = name.split(".")
            if any(".".join(parts[:i]) in self.ambiguous for i in range(1, len(parts))):
                return ""
            for n in range(len(parts) - 1, 0, -1):
                files = self.names.get(".".join(parts[:n]))
                if files:
                    if len(files) != 1:
                        return ""
                    src = self.modules.get(next(iter(files)))
                    if src is None:
                        return ""
                    return self.resolve(src, ".".join(parts[n:]), record, seen)
            return ""
        if isinstance(binding, (ast.Assign, ast.AnnAssign)) and (target := ident(binding.value)):
            record.append(mod.step(binding, "alias"))
            return self.resolve(mod, target + ("." + rest if rest else ""), record, seen)
        key = mod.file + "::" + name
        return key if key in self.symbols and key not in self.replacements else ""

    def bases(self, key):
        if key not in self._bases:
            self._bases[key] = self._direct_bases(key)
        return self._bases[key]

    def _direct_bases(self, key):
        if key == "graphene.Mutation":
            return (("graphene.ObjectType", ()),)
        if key == "graphene.ConnectionField":
            return (("graphene.Field", ()),)
        if key not in self.members:
            return ()
        symbol = self.symbols[key]
        result = []
        for expr in symbol.node.bases:
            steps = [symbol.module.step(expr, "base")]
            base = self.resolve(symbol.module, ident(expr), steps)
            if not base:
                if ident(expr) == "object":
                    continue
                base = "?" + symbol.module.file + "#" + str(expr.lineno) + "." + str(expr.col_offset)
            result.append((base, steps))
        return tuple(result)

    def mro(self, key, stack=()):
        """Static C3. Do not pick a resolver when an unknown earlier base can mask it."""
        if key in self._mro:
            return self._mro[key]
        if key in stack or len(stack) > 48:
            raise ValueError("inheritance cycle")
        bases = [base for base, _ in self.bases(key)]
        parts = [list(self.mro(b, stack + (key,))) for b in bases] + [bases]
        order = [key]
        while any(parts):
            parts = [v for v in parts if v]
            found = next((a[0] for a in parts if not any(a[0] in b[1:] for b in parts)), None)
            if not found:
                raise ValueError("inconsistent inheritance")
            order.append(found)
            for seq in parts:
                if seq[0] == found:
                    seq.pop(0)
        self._mro[key] = tuple(order)
        return self._mro[key]

    def lineage(self, origin, target):
        if origin == target:
            return []
        for base, steps in self.bases(origin):
            if target in self.mro(base):
                found = self.symbols.get(base)
                return [
                    *steps,
                    *([found.module.step(found.node, "class")] if found else []),
                    *self.lineage(base, target),
                ]
        return []

    def method(self, key, name, trace=None):
        for current in self.mro(key):
            if current.startswith("?"):
                return ""
            replacement = self.overrides[current].get(name) or self.overrides[current].get("*")
            if replacement:
                if trace is not None:
                    trace.append(replacement)
                return ""
            members = self.members.get(current, {})
            if name in members:
                member = members[name]
                return current + "." + name if isinstance(member, FN) else ""
        return ""

    def anchor(self, target, kind):
        sym = self.symbols[target]
        return sym.module.step(sym.node, kind)

    def assemblers(self):
        """Module-level schema construction, including one explicit pass-through factory."""
        for mod in self.modules.values():
            for stmt in mod.assignments:
                if not isinstance(assigned(stmt), ast.Name) or mod.symbols.get(assigned(stmt).id) is not stmt:
                    continue
                call = stmt.value
                steps = [mod.step(call, "schema-site")]
                key = self.resolve(mod, ident(call.func), steps)
                if key == "graphene.Schema" and isinstance(assigned(stmt), ast.Name):
                    yield mod, call, mod, call, None, steps, assigned(stmt).id, None
                    continue
                if not key or key not in self.symbols:
                    continue
                sym = self.symbols[key]
                f = sym.node
                exit_node = single_return(f)
                if not exit_node:
                    continue
                returned = exit_node.value
                variable = returned.id if isinstance(returned, ast.Name) else None
                if variable:
                    binding = direct_symbols(f.body).get(variable)
                    if not isinstance(binding, (ast.Assign, ast.AnnAssign)):
                        continue
                    returned = binding.value
                if not isinstance(returned, ast.Call):
                    continue
                if ident(returned.func).partition(".")[0] in local_names(f):
                    continue
                trace = [*steps, sym.module.step(f, "schema-factory"), sym.module.step(returned, "schema")]
                if self.resolve(sym.module, ident(returned.func), trace) != "graphene.Schema":
                    continue
                yield mod, call, sym.module, returned, f, trace, variable, exit_node.lineno

    def roots_for(self, mod, call, builder, schema, wrapper, steps):
        def actual(expr):
            if wrapper is None:
                return builder, expr
            if ident(expr).partition(".")[0] in direct_symbols(wrapper.body):
                return None, BAD
            if not isinstance(expr, ast.Name):
                if ident(expr).partition(".")[0] in local_names(wrapper):
                    return None, BAD
                return builder, expr
            args = wrapper.args
            pos = [*args.posonlyargs, *args.args]
            params = pos + args.kwonlyargs
            names = [p.arg for p in params]
            if expr.id not in names:
                return builder, expr
            if expr.id in direct_symbols(wrapper.body):
                return None, BAD
            index = names.index(expr.id)
            passed = argument(call, expr.id, index if index < len(pos) else None)
            if passed is not None:
                return mod, passed
            defaults = [None] * (len(pos) - len(args.defaults)) + args.defaults + args.kw_defaults
            return builder, defaults[index]

        _, camel = actual(argument(schema, "auto_camelcase", 5))
        if camel is None:
            camel = True
        elif isinstance(camel, ast.Constant) and type(camel.value) is bool:
            camel = camel.value
        else:
            camel = None
        for pos, kind in enumerate(ROOTS):
            expr = argument(schema, kind, pos)
            scope, arg = actual(expr)
            if not ident(arg):
                continue
            trace = [*steps, builder.step(expr, "schema-" + kind)]
            if arg is not expr:
                trace.append(scope.step(arg, "argument"))
            key = self.resolve(scope, ident(arg), trace)
            if key not in self.members:
                continue
            if "graphene.ObjectType" not in self.mro(key):
                continue
            trace.append(self.anchor(key, "root"))
            yield kind, key, camel, trace

    def hook(self, key, mutate):
        """Only explicit class-bound calls feeding the successful result qualify."""
        method = self.symbols[mutate]
        node = method.node
        positional = node.args.posonlyargs + node.args.args
        if not positional or not any(ident(d) == "classmethod" for d in node.decorator_list):
            return None
        receiver = positional[0].arg
        if receiver in direct_symbols(node.body):
            return None
        if "classmethod" in method.module.symbols or "classmethod" in self.members[mutate.rsplit(".", 1)[0]]:
            return None
        candidates = []

        def scan(body):
            for index, s in enumerate(body):
                if isinstance(s, (ast.Try, ast.TryStar)):
                    scan(s.body)
                if isinstance(s, (ast.Return, ast.Assign, ast.AnnAssign)) and isinstance(s.value, ast.Call):
                    callee = s.value.func
                    if not isinstance(callee, ast.Attribute) or ident(callee.value) != receiver:
                        if isinstance(s, ast.Return):
                            break
                        continue
                    target = self.method(key, callee.attr)
                    if not target or target == mutate:
                        if isinstance(s, ast.Return):
                            break
                        continue
                    if isinstance(s, ast.Return):
                        candidates.append((target, s.value))
                    else:
                        saved = (
                            {
                                n.id
                                for n in ast.walk(assigned(s))
                                if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)
                            }
                            if assigned(s)
                            else set()
                        )
                        for later in body[index + 1 :]:
                            if isinstance(later, ast.Return):
                                if later.value and any(
                                    isinstance(v, ast.Name) and v.id in saved for v in ast.walk(later.value)
                                ):
                                    candidates.append((target, s.value))
                                break
                            if isinstance(later, ast.Raise):
                                break
                            saved.difference_update(direct_symbols([later]))
                if isinstance(s, (ast.Return, ast.Raise)):
                    break

        scan(node.body)
        if len(candidates) != 1:
            return None
        target, call = candidates[0]
        selected = self.symbols[target].node
        if (
            "classmethod" in self.symbols[target].module.symbols
            or "classmethod" in self.members[target.rsplit(".", 1)[0]]
        ):
            return None
        if not any(ident(d) == "classmethod" for d in selected.decorator_list):
            return None
        if any(
            isinstance(s, ast.Raise) and ident(getattr(s.exc, "func", s.exc)) == "NotImplementedError"
            for s in selected.body
        ):
            return None
        return target, method.module.step(call, "class-bound-call")

    def mutation(self, producer, trace, limits):
        cls = self.symbols[producer]
        for owner in self.mro(producer):
            if (
                "Field" in self.members.get(owner, {})
                or "Field" in self.overrides[owner]
                or "*" in self.overrides[owner]
            ):
                limits.append("自定义 Field 的绑定未确认。")
                return "", "candidate"
        meta = self.members[producer].get("Meta")
        if isinstance(meta, ast.ClassDef):
            value = direct_symbols(meta.body).get("resolver")
            if isinstance(value, (ast.Assign, ast.AnnAssign)):
                trace.append(cls.module.step(value, "explicit-resolver"))
                return self.resolver(cls.module, value.value, trace)
            if value:
                return "", "unresolved"
        mutate = self.method(producer, "mutate", trace)
        if not mutate:
            return "", "unresolved"
        carrier = mutate.rsplit(".", 1)[0]
        trace.extend(self.lineage(producer, carrier))
        trace.append(self.anchor(mutate, "mutate"))
        if producer != carrier and (hook := self.hook(producer, mutate)):
            target, call = hook
            trace.append(call)
            owner = target.rsplit(".", 1)[0]
            if owner not in (producer, carrier):
                trace.extend(self.lineage(producer, owner))
            trace.append(self.anchor(target, "hook"))
            limits.append("继承的 mutate 通过类方法取得返回值，调用受框架与分支条件约束。")
            return target, "hook"
        return mutate, "mutate"

    def resolver(self, mod, node, trace):
        target = self.resolve(mod, ident(node), trace)
        if target in self.symbols and isinstance(self.symbols[target].node, FN):
            trace.append(self.anchor(target, "explicit-resolver"))
            return target, "resolver"
        return "", "unresolved"

    def extra_fields(self, kind, root, path, mod, schema, wrapper, variable, last):
        """Track a literal field installation on the exact schema instance and root type."""
        if not variable:
            return
        cls = self.symbols[root]
        typename = cls.node.name
        meta = self.members[root].get("Meta")
        if isinstance(meta, ast.ClassDef) and (opt := direct_symbols(meta.body).get("name")):
            if not isinstance(getattr(opt, "value", None), ast.Constant):
                return
            typename = opt.value.value
        scoped = direct_symbols(wrapper.body) if wrapper else mod.symbols
        local = local_names(wrapper) if wrapper else set()
        if scoped.get(variable) is BAD:
            return
        slots = {}
        for stmt in wrapper.body if wrapper else mod.assignments:
            if stmt.lineno <= schema.lineno or (last and stmt.lineno >= last):
                continue
            target = assigned(stmt)
            value = getattr(stmt, "value", None)
            if not isinstance(value, ast.Call):
                continue
            if (
                isinstance(target, ast.Name)
                and scoped.get(target.id) is stmt
                and ident(value.func) == variable + ".get_type"
                and len(value.args) == 1
                and isinstance(value.args[0], ast.Constant)
                and value.args[0].value == typename
            ):
                slots[target.id] = stmt
                continue
            if not (
                isinstance(target, ast.Subscript)
                and isinstance(target.value, ast.Attribute)
                and target.value.attr == "fields"
                and isinstance(target.slice, ast.Constant)
                and isinstance(target.slice.value, str)
                and IDENT.fullmatch(target.slice.value)
            ):
                continue
            slot = slots.get(ident(target.value.value))
            if not slot:
                continue
            trace = [*path, mod.step(slot, "root-lookup"), mod.step(stmt, "field")]
            if ident(value.func).partition(".")[0] in local:
                continue
            if self.resolve(mod, ident(value.func), trace) != "graphql.GraphQLField":
                continue
            reference = argument(value, "resolver")
            if isinstance(reference, ast.expr) and reference.lineno != stmt.lineno:
                trace.append(mod.step(reference, "resolver-argument"))
            if reference is None:
                reference = argument(value, "resolve")
            if (
                ident(reference.func if isinstance(reference, ast.Call) else reference).partition(".")[0]
                in local
            ):
                reference = BAD
            if isinstance(reference, ast.Call):
                key = self.resolve(mod, ident(reference.func), trace)
                sym = self.symbols.get(key)
                handler, role = "", "unresolved"
                if sym and (returned := single_return(sym.node)) and isinstance(returned.value, ast.Name):
                    name = returned.value.id
                    nested = direct_symbols(sym.node.body).get(name)
                    if isinstance(nested, FN) and nested.lineno < returned.lineno:
                        self.record_decorators(sym.module, nested, local_names(sym.node))
                        trace.extend(
                            [
                                sym.module.step(sym.node, "resolver-factory"),
                                sym.module.step(returned, "factory-return"),
                                sym.module.step(nested, "resolver"),
                            ]
                        )
                        handler = key + ".<locals>." + name
                        role = "resolver"
            else:
                handler, role = self.resolver(mod, reference, trace)
            name = target.slice.value
            yield {
                "kind": kind,
                "name": name,
                "file": mod.file,
                "line": stmt.lineno,
                "target": handler,
                "role": role,
                "evidence": trace,
                "limits": ["字段显式写入根类型的 fields 字典。"],
            }

    def field(self, root, owner, name, stmt, kind, camel, steps):
        mod = self.symbols[owner].module
        c = stmt.value
        if not isinstance(c, ast.Call):
            return None
        trace = [*steps, *self.lineage(root, owner), mod.step(stmt, "field")]
        limits = []
        method = c.func

        # Class bodies execute in their own namespace. A class-local binding
        # does not refer to a module import with the same spelling.
        def shadowed(expr):
            local = self.members[owner].get(ident(expr).partition(".")[0])
            return local is not None and local is not stmt and getattr(local, "lineno", 0) <= stmt.lineno

        if shadowed(method):
            return None
        mounted = isinstance(method, ast.Attribute) and method.attr == "Field"
        producer = self.resolve(mod, ident(method.value), trace) if mounted else ""
        mutation = producer in self.members and "graphene.Mutation" in self.mro(producer)
        custom = ""
        node_field = producer == "graphene.Node"
        if mutation:
            trace.append(self.anchor(producer, "mutation-type"))
            trace.extend(self.lineage(producer, "graphene.Mutation"))
        elif not node_field:
            custom = self.resolve(mod, ident(method), trace)
            if custom in self.members and "graphene.Field" in self.mro(custom):
                trace.append(self.anchor(custom, "field-type"))
                trace.extend(self.lineage(custom, "graphene.Field"))
            elif custom not in {
                "graphene.Field",
                "graphene.ConnectionField",
                *DJANGO_FIELDS,
                *("graphene." + n for n in SCALARS),
            }:
                return None
        mounted_field = custom in self.members or custom == "graphene.Field"
        override = argument(c, "name", 0 if mutation else 5 if mounted_field else None)
        if isinstance(override, ast.Call) and self.resolve(mod, ident(override.func), []) in {
            "graphene.Argument",
            *("graphene." + x for x in SCALARS),
        }:
            override = None
        if isinstance(override, ast.Constant) and isinstance(override.value, str) and override.value:
            public = override.value
            trace.append(mod.step(override, "public-name"))
        elif override is None or isinstance(override, ast.Constant) and override.value is None:
            if camel is None and "_" in name:
                return None
            head, *parts = name.split("_")
            public = head + "".join(part.capitalize() if part else "_" for part in parts) if camel else name
        else:
            return None
        if not IDENT.fullmatch(public) or public.startswith("__"):
            return None
        if node_field:
            target, role = "", "unresolved"
            limits.append("Relay Node 字段未证明项目内处理函数。")
        elif mutation:
            target, role = self.mutation(producer, trace, limits)
        else:
            field_resolver = argument(c, "resolver", 2 if mounted_field else None)
            source = argument(c, "source", 3 if mounted_field else None)
            if source is not None:
                target, role = "", "unresolved"
                limits.append("字段指定了数据来源，未按命名约定定位处理函数。")
            elif field_resolver is not None:
                if isinstance(field_resolver, ast.expr) and field_resolver.lineno != stmt.lineno:
                    trace.append(mod.step(field_resolver, "resolver-argument"))
                target, role = (
                    ("", "unresolved")
                    if shadowed(field_resolver)
                    else self.resolver(mod, field_resolver, trace)
                )
            else:
                target = self.method(root, "resolve_" + name, trace)
                if not target and kind == "subscription":
                    target = self.method(root, "subscribe_" + name, trace)
                if target:
                    declaring = target.rsplit(".", 1)[0]
                    if declaring != owner:
                        trace.extend(self.lineage(root, declaring))
                    trace.append(self.anchor(target, "resolver-convention"))
                    role = "resolver"
                else:
                    role = "unresolved"
            if custom in self.members:
                for base in self.mro(custom):
                    for method in ("get_resolver", "wrap_resolve"):
                        fn = self.members.get(base, {}).get(method)
                        if isinstance(fn, FN):
                            trace.append(self.symbols[base].module.step(fn, "field-wrapper"))
                            args = fn.args.posonlyargs + fn.args.args
                            if len(args) < 2 or not any(
                                isinstance(x, ast.Name) and x.id == args[1].arg for x in ast.walk(fn)
                            ):
                                target, role = "", "candidate"
        return {
            "kind": kind,
            "name": public,
            "file": mod.file,
            "line": stmt.lineno,
            "target": target,
            "role": role,
            "evidence": trace,
            "limits": list(dict.fromkeys(limits)),
        }

    def declared(self, kind, root, camel, path):
        claimed = set()
        unknown = False
        for base in self.mro(root):
            unknown |= base.startswith("?")
            for name, node in self.members.get(base, {}).items():
                if name in claimed:
                    continue
                claimed.add(name)
                if not isinstance(node, (ast.Assign, ast.AnnAssign)):
                    continue
                try:
                    result = self.field(root, base, name, node, kind, camel, path)
                except (ValueError, RecursionError):
                    continue
                if result:
                    if unknown:
                        result.update(target="", role="unresolved")
                        result["limits"].append("较早的父类未解析，字段或处理函数可能被遮蔽。")
                    yield result

    def scan(self):
        rows = {}
        for mod, call, builder, schema, wrapper, steps, var, last in self.assemblers():
            try:
                for kind, root, camel, path in self.roots_for(mod, call, builder, schema, wrapper, steps):
                    installed = self.extra_fields(kind, root, path, builder, schema, wrapper, var, last)
                    for row in (*installed, *self.declared(kind, root, camel, path)):
                        row.update(origin="graphene", schema={"file": mod.file, "line": call.lineno})
                        self.mark_wrapped(row)
                        key = (mod.file, call.lineno, kind, row["name"])
                        if previous := rows.get(key):
                            previous.update(target="", role="unresolved")
                            previous["limits"] = ["同一装配位置存在重名字段，未选择处理函数。"]
                            previous["evidence"].append(
                                {"file": row["file"], "line": row["line"], "kind": "conflicting-field"}
                            )
                            continue
                        if not row["limits"]:
                            del row["limits"]
                        rows[key] = row
            except (ValueError, RecursionError):
                continue
        return [rows[key] for key in sorted(rows)]


def analyze(root, paths, *, python_roots=()):
    """Use existing snapshot-relative source paths and explicit import roots only."""
    root = Path(root).resolve(strict=True)
    files = []
    possible = False
    for path in sorted(set(paths)):
        if not path.endswith(".py") or is_test(path):
            continue
        file = root / path
        if file.resolve() != file or not file.is_relative_to(root) or not file.is_file():
            raise ValueError("Input outside snapshot: " + path)
        files.append(path)
        # No Graphene import is possible without this spelling somewhere in the snapshot.
        if not possible and b"graphene" in file.read_bytes():
            possible = True
    return Graph(root, files, python_roots).scan() if possible else []
