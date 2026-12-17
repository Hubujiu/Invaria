"""Project syntax into one graph. Binding and execution are separate axes."""

import re
from collections import defaultdict
from importlib.metadata import version
from pathlib import PurePosixPath

from model import LANG, Graph

# isort: split
# model adds the shared, trusted Invaria scanner directory to the module path.
from syntax_tree import children, field, line, parser_for, span, text, walk


FUNCTIONS = {
    "function_definition",
    "function_item",
    "function_declaration",
    "method_declaration",
    "method_definition",
    "constructor_declaration",
    "generator_function_declaration",
}
TYPES = {
    "class_definition",
    "class_declaration",
    "class_specifier",
    "struct_specifier",
    "struct_item",
    "enum_item",
    "enum_specifier",
    "interface_declaration",
    "struct_declaration",
    "type_spec",
}
MEMBERS = {"field_expression", "attribute", "member_expression", "field_access", "selector_expression"}
CALLS = {"call_expression", "call", "method_invocation", "invocation_expression"}
EVENTS = {
    kind: role
    for role, kinds in {
        "condition": "if_statement if_expression match_expression match_arm switch_statement case_statement conditional_expression elif_clause else_clause",
        "loop": "for_statement while_statement while_expression loop_expression for_expression for_range_loop do_statement continue_statement continue_expression",
        "failure": "throw_statement throw_expression raise_statement except_clause catch_clause panic_expression try_expression",
        "result": "return_statement return_expression yield_statement yield break_statement break_expression",
    }.items()
    for kind in kinds.split()
}
ASSIGN = {
    "assignment",
    "assignment_expression",
    "augmented_assignment",
    "compound_assignment_expr",
    "assignment_statement",
    "update_expression",
    "delete_statement",
    "postfix_unary_expression",
}
MAIN = {"main", "wmain", "WinMain", "wWinMain"}
MUTATE = {
    "append",
    "extend",
    "push",
    "push_back",
    "insert",
    "remove",
    "pop",
    "clear",
    "update",
    "erase",
    "write",
    "add",
    "discard",
    "set",
    "store",
}


def parser(lang, versions):
    if lang not in {"c", "cpp"}:
        return parser_for(lang, versions)
    from tree_sitter import Language, Parser

    if lang == "cpp":
        import tree_sitter_cpp as module
    else:
        import tree_sitter_c as module
    for name, pin in [
        ("tree-sitter", "0.25.2"),
        ("tree-sitter-" + lang, {"cpp": "0.23.4", "c": "0.24.1"}[lang]),
    ]:
        versions[name] = version(name)
        if versions[name] != pin:
            raise RuntimeError(f"{name} requires {pin}")
    return Parser(Language(module.language()))


def ancestor(node, types):
    node = node.parent
    while node and node.type not in types:
        node = node.parent
    return node


def leaf(node):
    while node and node.type in {
        "pointer_declarator",
        "reference_declarator",
        "function_declarator",
        "parenthesized_declarator",
        "init_declarator",
        "array_declarator",
    }:
        node = field(node, "declarator") or next(iter(children(node)), None)
    return text(node)


def basename(name):
    return re.split(r"::|->|\.", name)[-1]


def access(node):
    cur = node
    while cur.parent and cur.parent.type in {
        "subscript",
        "subscript_expression",
        "parenthesized_expression",
        "pattern_list",
        "tuple_pattern",
        "expression_list",
        "index_expression",
    }:
        if cur.parent.type.startswith(("subscript", "index")) and cur != children(cur.parent)[0]:
            return ["read"], False
        cur = cur.parent
    p = cur.parent
    if p and p.type in ASSIGN and children(p) and children(p)[0] == cur:
        if p.type in {
            "delete_statement",
            "assignment",
            "assignment_expression",
            "assignment_statement",
        } and not re.search(r"[+\-*/%&|^]=", text(p).split("\n")[0]):
            return ["write"], False
        return ["read", "write"], False
    if p and p.type in MEMBERS and p.parent and p.parent.type in CALLS and basename(text(p)) in MUTATE:
        return ["read", "write"], True
    return ["read"], False


def arguments(fn):
    params = field(fn, "parameters")
    if not params:
        dec = field(fn, "declarator")
        params = next((n for n in walk(dec) if n.type == "parameter_list"), None) if dec else None
    for part in children(params):
        value = field(part, "declarator", "pattern", "name")
        if not value and part.type in {"typed_parameter", "required_parameter", "identifier"}:
            value = next(iter(children(part)), part)
        ident = leaf(value)
        if ident and ident not in {"self", "cls", "this"} and re.fullmatch(r"\w+", ident):
            yield ident, text(field(part, "type")).strip("&* "), line(part)


def collect(g):
    parsers, bodies, records = {}, [], {}
    for path, rows in g.files.items():
        lang = LANG.get(PurePosixPath(path).suffix.lower())
        if not lang:
            continue
        if lang not in parsers:
            try:
                parsers[lang] = parser(lang, g.versions)
            except (RuntimeError, ImportError) as e:
                parsers[lang] = None
                g.gap(path, 1, str(e))
        if parsers[lang] is None:
            g.gap(path, 1, "未安装解析器 " + lang)
            continue
        raw = "\n".join(rows).encode()
        tree = parsers[lang].parse(raw)
        for n in walk(tree.root_node):
            if n.is_error or n.is_missing:
                g.gap(path, line(n), "语法未完全解析 · " + text(n)[:50])
            if n.type in TYPES and field(n, "name") and not field(n, "name").has_error:
                name = text(field(n, "name"))
                if n.type in {"struct_specifier", "class_specifier", "enum_specifier"} and not field(
                    n, "body"
                ):
                    continue
                entity = g.node("entity", name, path, **span(n), form="type")
                g.types[name].append(entity)
                records[path, n.id] = entity
            if lang == "cpp" and n.type == "field_declaration" and not n.has_error:
                outer = ancestor(n, {"class_specifier", "struct_specifier"})
                if outer and (path, outer.id) in records:
                    entity = g.nodes[records[path, outer.id]]
                    for member in n.children_by_field_name("declarator"):
                        if member.type == "field_identifier":
                            entity.setdefault("members", {})[text(member)] = g.cite(path, line(member))
            if n.type not in FUNCTIONS or not field(n, "body"):
                continue
            decl = field(n, "name", "declarator")
            full = leaf(decl)
            if not full or len(full) > 180 or (decl and decl.has_error):
                g.gap(path, line(n), "不确定的函数声明")
                continue
            nested = ancestor(n, FUNCTIONS)
            if (
                lang == "python"
                and n.parent.type == "decorated_definition"
                and any(x.type == "decorator" and text(x).endswith("overload") for x in children(n.parent))
            ):
                g.node("declaration", full, path, **span(n), role="overload")
                continue
            klass = ancestor(n, TYPES | {"impl_item"})
            owner = text(field(klass, "name", "type")) if klass else full.rpartition("::")[0]
            name = basename(full)
            qualified = owner + "." + name if owner else name
            if nested:
                qualified = leaf(field(nested, "name", "declarator")) + ".<local>." + name
            params = list(arguments(n))
            ident = g.node(
                "action",
                qualified,
                path,
                **span(n),
                symbol=name,
                owner=owner,
                parameters=[dict(name=k, type=t, ref=g.cite(path, i)) for k, t, i in params],
                language=lang,
                nested=bool(nested),
                partial=n.has_error,
            )
            g.actions[name].append(ident)
            records[path, n.id] = ident
            if nested and (path, nested.id) in records:
                g.edge("owns", records[path, nested.id], ident, path, line(n), "syntax")
            elif klass and (path, klass.id) in records:
                g.edge("owns", records[path, klass.id], ident, path, line(n), "syntax")
            bodies.append((path, ident, n))
    # Out-of-line C++ definitions can name the owner declared in a separate header.
    for path, ident, n in bodies:
        a = g.nodes[ident]
        if a["language"] == "cpp" and a["owner"]:
            candidates = [
                i
                for i in g.types.get(a["owner"], [])
                if g.nodes[i]["scope"] == a["scope"] and g.nodes[i]["file"].endswith((".h", ".hpp", ".hh"))
            ]
            if len(candidates) == 1:
                g.edge("owns", candidates[0], ident, path, line(n), "candidate")
    return bodies


def register(g):
    compiled = defaultdict(list)
    for e in g.edges:
        if e["kind"] == "compiles":
            compiled[e["dst"]].append(e["src"])
    for ids in g.actions.values():
        for ident in ids:
            a = g.nodes[ident]
            path, name = a["file"], a["symbol"]
            pos = g.evidence[a["ref"]]["line"]
            targets = compiled[g.modules[path]]
            if a["nested"]:
                continue
            if name in MAIN:
                for t in targets or [None]:
                    role = g.nodes[t]["role"] if t else "candidate"
                    if a["scope"] == "test":
                        role = "test"
                    entry = g.node(
                        "entry",
                        (g.nodes[t]["name"] + " · " if t else "") + name,
                        path,
                        pos,
                        role=role,
                        target=t,
                    )
                    if t:
                        g.edge("owns", t, entry, path, pos, "build")
                    g.edge("triggers", entry, ident, path, pos)
            elif (
                a["language"] == "rust"
                and pos > 1
                and "no_mangle" in g.files[path][pos - 2]
                and re.search(r'extern\s+"C"\s+fn', g.files[path][pos - 1])
            ):
                entry = g.node("entry", name, path, pos, role="ffi")
                g.edge("triggers", entry, ident, path, pos)
            elif a["language"] == "python" and a["scope"] == "source" and not name.startswith("_"):
                entry = g.node("entry", a["name"], path, pos, role="api")
                g.edge("triggers", entry, ident, path, pos)
    for n in list(g.nodes.values()):
        if n.get("role") == "registration":
            module, _, symbol = n["binding"].partition(":")
            matches = [
                i
                for i in g.actions.get(symbol, [])
                if g.nodes[i]["file"].endswith(module.replace(".", "/") + ".py")
            ]
            g.edge(
                "triggers",
                n["id"],
                matches[0] if len(matches) == 1 else None,
                n["file"],
                g.evidence[n["ref"]]["line"],
                "candidate" if len(matches) == 1 else "unknown",
                symbol=symbol,
            )


def call(g, ident, node, path):
    a = g.nodes[ident]
    expr = field(node, "function", "name")
    if not expr or expr.has_error:
        g.edge("calls", ident, None, path, line(node), "unknown", symbol=text(node)[:72])
        return
    raw = text(expr)
    symbol = basename(raw)
    choices = [
        i
        for i in g.actions.get(symbol, [])
        if not g.nodes[i]["nested"] and (a["scope"] == "test" or g.nodes[i]["scope"] != "test")
    ]
    obj = field(node, "object") or field(expr, "object", "argument", "value", "operand")
    receiver = text(obj)
    if "::" in raw:
        choices = [i for i in choices if g.nodes[i]["owner"] and raw == g.nodes[i]["owner"] + "::" + symbol]
    if receiver in {"this", "self", "cls"} and a["owner"]:
        choices = [i for i in choices if g.nodes[i]["owner"] == a["owner"] and g.nodes[i]["file"] == path]
    elif receiver:
        typename = a.get("locals", {}).get(receiver)
        choices = [i for i in choices if typename and g.nodes[i]["owner"] == typename]
    elif "." in raw or "->" in raw or not re.fullmatch(r"[\w:]+", raw):
        choices = []
    else:
        choices = [
            i
            for i in choices
            if not g.nodes[i]["owner"]
            or g.nodes[i]["owner"] == a["owner"]
            or raw.startswith(g.nodes[i]["owner"] + "::")
        ]
        same = [i for i in choices if g.nodes[i]["file"] == path]
        if same:
            choices = same
        elif a["language"] == "python":
            choices = []
    dest = choices[0] if len(choices) == 1 else None
    ffi = False
    if dest and a["language"] != g.nodes[dest]["language"]:
        target = g.nodes[dest]
        target_line = g.evidence[target["ref"]]["line"]
        exported = g.files[target["file"]][target_line - 1]
        declared = None
        if (
            a["language"] in {"cpp", "c"}
            and target["language"] == "rust"
            and target_line > 1
            and ("no_mangle" in g.files[target["file"]][target_line - 2] and 'extern "C"' in exported)
        ):
            declared = next(
                (
                    i
                    for i, row in enumerate(g.files[path], 1)
                    if 'extern "C"' in row
                    and re.search(r"\b" + re.escape(symbol) + r"\s*\(", row)
                    and ";" in row
                ),
                None,
            )
        if a["language"] == "rust" and target["language"] in {"cpp", "c"} and 'extern "C"' in exported:
            block = False
            for i, row in enumerate(g.files[path], 1):
                if re.match(r'^\s*(unsafe\s+)?extern "C"\s*\{', row):
                    block = True
                elif row.strip() == "}":
                    block = False
                elif block and re.match(r"\s*fn\s+" + re.escape(symbol) + r"\s*\(", row):
                    declared = i
                    break
        ffi = bool(declared)
        if not ffi:
            dest = None
    g.edge(
        "calls",
        ident,
        dest,
        path,
        line(node),
        "candidate" if dest else "unknown",
        symbol=raw[:100],
        **({"declaration": g.cite(path, declared)} if ffi else {}),
        binding="ffi" if ffi else "static" if dest else "unresolved",
    )


def implicit_cpp(g, action, fn, params):
    """Resolve bare C++ fields only against a unique owner and no local shadow.

    A translation unit is not preprocessed. Even a syntactically direct assignment
    is a candidate here, and receiver method names never establish a write.
    """
    if action["language"] != "cpp" or not action["owner"]:
        return None, {}
    candidates = [
        i
        for i in g.types.get(action["owner"], [])
        if g.nodes[i]["scope"] == action["scope"]
        and LANG.get(PurePosixPath(g.nodes[i]["file"]).suffix.lower()) == "cpp"
    ]
    if len(candidates) != 1:
        return None, {}
    parent = candidates[0]
    members = g.nodes[parent].get("members", {})
    if not members:
        return parent, {}
    shadow = set(params)
    for local in walk(field(fn, "body"), FUNCTIONS):
        if local.type in {"declaration", "parameter_declaration", "for_range_loop", "init_declarator"}:
            for decl in local.children_by_field_name("declarator"):
                shadow.add(leaf(decl))
    return parent, {k: v for k, v in members.items() if k not in shadow}


def analyze(repo, rev):
    g = Graph(repo, rev)
    g.build()
    bodies = collect(g)
    register(g)
    state, unresolved = {}, []
    for path, ident, fn in bodies:
        action = g.nodes[ident]
        owner = action["owner"]
        params = {p["name"]: p for p in action["parameters"]}
        containing, implicit = implicit_cpp(g, action, fn, params)
        for p in params.values():
            refs = g.types.get(basename(p["type"]), [])
            if len(refs) == 1:
                g.edge(
                    "accepts",
                    ident,
                    refs[0],
                    path,
                    g.evidence[p["ref"]]["line"],
                    "candidate",
                    symbol=p["name"],
                )
        for n in walk(field(fn, "body"), FUNCTIONS):
            if n.type == "declaration" and action["language"] == "cpp":
                typ = text(field(n, "type"))
                var = leaf(field(n, "declarator"))
                if typ in g.types and var.isidentifier():
                    action.setdefault("locals", {})[var] = typ
            if n.type in EVENTS:
                role = EVENTS[n.type]
                label = text(field(n, "condition") or n).strip().split("\n")[0][:135]
                if role == "result" and re.search(r"\b(false|False|Err|nullptr|None|error)\b", label):
                    role = "negative"
                guard = ancestor(
                    n, {"if_statement", "if_expression", "while_statement", "case_statement", "match_arm"}
                )
                guardline = (
                    line(guard) if guard and line(guard) >= line(fn) and line(guard) < line(n) else None
                )
                event = g.node(
                    "event",
                    label or n.type,
                    path,
                    line(n),
                    role=role,
                    action=ident,
                    guard=g.cite(path, guardline) if guardline else None,
                )
                g.edge("triggers", ident, event, path, line(n), "syntax")
            if n.type in CALLS:
                call(g, ident, n, path)
            if (
                n.type == "identifier"
                and implicit
                and text(n) in implicit
                and n.parent.type
                not in {
                    "qualified_identifier",
                    "init_declarator",
                    "field_initializer",
                    "lambda_capture_specifier",
                }
            ):
                typename, attr, receiver, parent = owner, text(n), "implicit", containing
            elif n.type in MEMBERS and not n.has_error:
                receiver = text(field(n, "object", "argument", "value", "operand"))
                attr = text(field(n, "attribute", "field", "property", "name"))
                if not attr or not receiver or (n.parent.type in CALLS and field(n.parent, "function") == n):
                    continue
                parent = None
                if receiver in {"this", "self", "cls"} and owner:
                    typename = owner
                    parent = containing or next(
                        (t for t in g.types[owner] if g.nodes[t]["file"] == path), None
                    )
                elif receiver in params and params[receiver]["type"]:
                    typename = basename(params[receiver]["type"])
                    refs = g.types.get(typename, [])
                    if len(refs) == 1:
                        parent = refs[0]
            else:
                continue
            ops, mutation = access(n)
            if not parent:
                if len(receiver) < 60:
                    unresolved.append((ident, path, line(n), attr, receiver, ops))
                continue
            k = parent, attr
            if k not in state:
                member = g.nodes[parent].get("members", {}).get(attr)
                site = g.evidence[member] if member else {"file": path, "line": line(n)}
                state[k] = g.node(
                    "entity",
                    typename + "." + attr,
                    site["file"],
                    site["line"],
                    form="field",
                    parent=parent,
                    value=attr if member else receiver + "." + attr,
                )
                g.edge(
                    "owns", parent, state[k], site["file"], site["line"], "syntax" if member else "candidate"
                )
            for op in ops:
                tentative = mutation and op == "write"
                g.edge(
                    op,
                    ident,
                    state[k],
                    path,
                    line(n),
                    "unknown" if tentative else "syntax" if receiver in {"this", "self"} else "candidate",
                    symbol=text(n)[:80],
                )
    # Same spelling never establishes identity. Keep possible aliases out of the confirmed inverse index.
    fields = defaultdict(list)
    for (_, attr), eid in state.items():
        fields[attr].append(eid)
    for ident, path, pos, attr, receiver, ops in unresolved:
        for op in ops:
            g.edge(
                op, ident, None, path, pos, "unknown", symbol=receiver + "." + attr, possible=fields[attr][:6]
            )
    return g.export()
