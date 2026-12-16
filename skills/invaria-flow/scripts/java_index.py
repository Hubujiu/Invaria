"""Index Java declarations, branches and local concurrency evidence from one syntax tree.

This module never runs Java or inspects a class path. Method guards describe
declarations and lexical boundaries only. Calls do not inherit another method's
transaction, synchronization, or callback effects.
"""
from __future__ import annotations

import re

from syntax_tree import COMMENT, children, field, line, parse_source, unwrap


_TYPES = {"class_declaration": "class", "interface_declaration": "interface", "enum_declaration": "enum",
          "record_declaration": "record", "annotation_type_declaration": "interface"}
_METHODS = {"method_declaration", "constructor_declaration", "compact_constructor_declaration",
            "annotation_type_element_declaration"}
_CONSTRUCTORS = {"constructor_declaration", "compact_constructor_declaration"}
_ANNOTATIONS = {"annotation", "marker_annotation"}
_KNOWN = {
    "Transactional": {"org.springframework.transaction.annotation", "jakarta.transaction", "javax.transaction"},
    "Entity": {"jakarta.persistence", "javax.persistence"},
    "Table": {"jakarta.persistence", "javax.persistence"},
}
_BRANCHES = {"for_statement": "for", "enhanced_for_statement": "for", "while_statement": "while",
             "switch_expression": "switch", "catch_clause": "catch", "do_statement": "do",
             "try_statement": "try", "try_with_resources_statement": "try", "finally_clause": "finally",
             "if_statement": "if", "switch_label": "case", "return_statement": "return",
             "throw_statement": "throw", "yield_statement": "yield", "break_statement": "break",
             "continue_statement": "continue"}
_PROPAGATIONS = {"REQUIRED", "REQUIRES_NEW", "SUPPORTS", "NOT_SUPPORTED", "NEVER", "MANDATORY", "NESTED"}
_ATOMIC = "java.util.concurrent.atomic"
_ATOMIC_NUMBERS = {"AtomicInteger", "AtomicLong", "AtomicIntegerArray", "AtomicLongArray"}
_ATOMIC_TYPES = _ATOMIC_NUMBERS | {"AtomicReference", "AtomicReferenceArray", "AtomicBoolean"}
_ATOMIC_MATH = {"incrementAndGet", "decrementAndGet", "addAndGet", "getAndIncrement", "getAndDecrement", "getAndAdd"}
_ATOMIC_UPDATE = {"updateAndGet", "getAndUpdate", "accumulateAndGet", "getAndAccumulate"}


def _child(node, kind):
    return next((part for part in node.children if part.type == kind), None) if node else None


def _text(node):
    return node.text.decode("utf8") if node else ""


def _render(*nodes):
    """Render syntax nodes with original literals, collapsing gaps and comments."""
    stack = [item for item in reversed(nodes) if item]
    out, end = [], None
    while stack:
        node = stack.pop()
        if node.type in COMMENT:
            continue
        if node.child_count and node.type not in {"string_literal", "character_literal", "text_block"}:
            stack.extend(reversed(node.children))
        else:
            if end is not None and node.start_byte != end:
                out.append(" ")
            out.append(_text(node))
            end = node.end_byte
    return "".join(out)


def _literal(value):
    return value[1:-1] if re.fullmatch(r'"[^"\\\n]*"', value) else ""


def _base(typ):
    if typ.endswith(("[]", "...")):
        return typ
    return typ.partition("<")[0].strip()


def _marked(node):
    """Read only modifier nodes. An annotation in a type argument cannot annotate its method."""
    mods, annotations = [], []
    holder = _child(node, "modifiers")
    for part in holder.children if holder else ():
        if part.type in COMMENT:
            continue
        if part.type not in _ANNOTATIONS:
            mods.append(part.type)
            continue
        args = {}
        for arg in children(field(part, "arguments")):
            if arg.type == "element_value_pair":
                args[_text(field(arg, "key"))] = _render(field(arg, "value"))
            else:
                args["value"] = _render(arg)
        annotations.append((_text(field(part, "name")), args, part))
    return mods, annotations


def _first_error(node):
    while not (node.is_error or node.is_missing):
        child = next((n for n in node.children if n.has_error or n.is_missing), None)
        if child is None:
            break
        node = child
    return node


def _formal_nodes(node):
    if node.type == "compact_constructor_declaration":
        node = node.parent.parent  # implicit component parameters of the enclosing record
    return [p for p in children(field(node, "parameters")) if p.type in {"formal_parameter", "spread_parameter"}]


def _accepts(arity, varargs, count):
    """Arity includes the spread parameter. A damaged header cannot rule out any count."""
    return arity is None or (count >= arity - 1 if varargs else count == arity)


def _patterns(condition, outcome):
    """Pattern variables that must be in scope on one side of a boolean test."""
    node = unwrap(condition, ("parenthesized_expression",))
    if not node:
        return {}
    if node.type == "instanceof_expression" and outcome and field(node, "name"):
        return {_text(field(node, "name")): _render(field(node, "right"))}
    op = _text(field(node, "operator"))
    if node.type == "unary_expression" and op == "!":
        return _patterns(field(node, "operand"), not outcome)
    if node.type == "binary_expression" and op == ("&&" if outcome else "||"):
        return _patterns(field(node, "left"), outcome) | _patterns(field(node, "right"), outcome)
    return {}


def _exits(node):
    while node and node.type == "block":
        statements = children(node)
        node = statements[-1] if statements else None
    return node and node.type in {"break_statement", "continue_statement", "return_statement", "throw_statement"}


class _Index:
    def __init__(self, root, path):
        self.root, self.raw = root, root.text
        self.ascii = self.raw.isascii()
        self.result = {"path": path, "language": "java", "classes": [], "methods": [],
                       "warnings": [], "package": "", "imports": [],
                       "limitations": ["仅提取源码声明和词法作用域，未验证代理、事务资源、运行时分派或锁的实际竞争。"]}
        self.diagnostics, self.ambiguous = [], set()
        self.bodies, self.by_span, self.methods, self.fields = [], {}, {}, {}
        self.local_types, self.bad, self.incomplete = {}, set(), {}

    def warn(self, number, message):
        self.diagnostics.append({"file": self.result["path"], "line": number, "message": message})
        self.result["warnings"].append(f"L{number} {message}")

    def column(self, point, pos):
        if self.ascii:
            return point.column
        return len(self.raw[pos-point.column:pos].decode("utf8"))

    def span(self, first, last=None):
        last = last or first
        return {"line": line(first), "column": self.column(first.start_point, first.start_byte)+1,
                "end": last.end_point.row+1, "endColumn": self.column(last.end_point, last.end_byte)}

    def record_type(self, node, name):
        if name not in _KNOWN and name not in _ATOMIC_TYPES:
            return
        scope = node.parent
        if node.type == "type_parameter":
            scope = scope.parent
        start = node if scope.type in {"block", "constructor_body"} else scope
        span = self.span(start, scope)
        limits = (span["line"], span["column"]), (span["end"], span["endColumn"])
        self.local_types.setdefault(name, []).append(limits)

    def shadowed(self, name, declaration):
        position = (declaration["line"], declaration["column"])
        return any(start <= position <= end for start, end in self.local_types.get(name, ()))

    def inspect(self):
        # javac processes ASCII Unicode escapes before comments. The grammar
        # sees the original bytes, so accepting such a file could hide code.
        if match := re.search(rb"\\u+00[0-7][A-Fa-f0-9]", self.raw):
            self.warn(self.raw.count(b"\n", 0, match.start())+1, "Java Unicode escape 可能改变词法边界，已跳过该文件。")
            return False
        stack = [self.root]
        while stack:
            node = stack.pop()
            if node.type in _METHODS and node.has_error:
                body = field(node, "body")
                if body and all((brace := _child(body, token)) and not brace.is_missing for token in ("{", "}")):
                    self.bad.add(node.id)
                    self.warn(line(_first_error(node)), "Java 方法语法不完整，已跳过该方法。")
                    continue
            if node.is_error or node.is_missing:
                self.warn(line(node), "Java 语法错误影响声明边界，已跳过该文件。")
                return False
            if node.type in _TYPES:
                self.record_type(node, _text(field(node, "name")))
            if node.type == "type_parameter":
                self.record_type(node, _text(_child(node, "type_identifier")))
            stack.extend(c for c in reversed(node.children) if c.is_named or c.has_error or c.is_missing)
        return True

    def prefix(self, node):
        mods, ann = _marked(node)
        return mods, [{"name": name.rsplit(".", 1)[-1], "qualified": name,
                       "arguments": args, **self.span(part)} for name, args, part in ann]

    def known(self, annotation):
        name = annotation["name"]
        packages = _KNOWN.get(name)
        if not packages:
            return False
        whole = annotation["qualified"]
        if "." in whole:
            ok = whole.rsplit(".", 1)[0] in packages
        else:
            imported = [i for i in self.result["imports"] if i.endswith("."+name)]
            ok = not self.shadowed(name, annotation) and all(i.rsplit(".", 1)[0] in packages for i in imported)
        marker = (annotation["line"], annotation["column"])
        if not ok and marker not in self.ambiguous:
            self.ambiguous.add(marker)
            self.warn(annotation["line"], f"{whole} 同名注解来源不同或有歧义，仅记录声明。")
        return ok

    def variables(self, node):
        mods, ann = self.prefix(node)
        typ = _render(field(node, "type"))
        names = node.children_by_field_name("declarator") or [node]
        if node.type == "spread_parameter":
            names = [_child(node, "variable_declarator")]
            typ = _render(next(c for c in children(node) if c.type != "modifiers")) + "..."
        result = []
        for declarator in names:
            name = field(declarator, "name")
            if name:
                result.append({"name": _text(name), "type": typ+_render(field(declarator, "dimensions")),
                               **self.span(name), "modifiers": mods, "annotations": [x["name"] for x in ann],
                               "annotationDetails": ann})
        return result

    def parameters(self, node):
        return [p for child in _formal_nodes(node) for p in self.variables(child)]

    def class_info(self, node, owner):
        name = _text(field(node, "name"))
        qualified = f"{owner}.{name}" if owner else name
        keyword = _child(node, "@interface" if node.type == "annotation_type_declaration" else _TYPES[node.type])
        mods, ann = self.prefix(node)
        attrs = {a["name"]: a["arguments"] for a in ann if self.known(a)}
        table = attrs.get("Table", {})
        if "name" in table and not _literal(table["name"]):
            self.warn(line(field(node, "name")), f"{qualified} 的表名不是可直接读取的字符串常量。")
        parents = children(field(node, "superclass")) or children(_child(_child(node, "extends_interfaces"), "type_list"))
        impl = children(_child(field(node, "interfaces"), "type_list"))
        fields = self.parameters(node)
        info = {"name": name, "owner": owner, "qualified": qualified, "kind": _TYPES[node.type],
                **self.span(keyword, node), "startLine": line(node), "modifiers": mods,
                "extends": _render(parents[0]) if parents else "", "parents": [_render(p) for p in parents],
                "implements": [_render(p) for p in impl], "annotations": [a["name"] for a in ann],
                "annotationDetails": ann, "entity": "Entity" in attrs,
                "entityName": _literal(attrs.get("Entity", {}).get("name", "")),
                "table": _literal(table.get("name", "")), "schema": _literal(table.get("schema", "")),
                "fields": fields}
        self.fields[qualified] = fields
        self.result["classes"].append(info)
        return info

    def transaction(self, ann, owner_ann, method):
        own = next((a for a in ann if a["name"] == "Transactional" and self.known(a)), None)
        inherited = next((a for a in owner_ann if a["name"] == "Transactional" and self.known(a)), None)
        attr = own or inherited
        if not attr or method["constructor"] or not method["bodyLine"]:
            return
        args = attr["arguments"]
        raw = args.get("propagation", "")
        # Spring's positional value selects the manager. JTA's selects TxType.
        if not raw and ("TxType." in args.get("value", "") or args.get("value") in _PROPAGATIONS):
            raw = args["value"]
        propagation = raw.rsplit(".", 1)[-1].strip() if raw else "REQUIRED"
        if propagation not in _PROPAGATIONS:
            propagation = "UNKNOWN"
        effect = {"REQUIRED": "join-or-start", "REQUIRES_NEW": "new",
                  "SUPPORTS": "optional", "NOT_SUPPORTED": "suspend",
                  "NEVER": "forbid", "NESTED": "nested-if-supported",
                  "MANDATORY": "existing-only"}.get(propagation, "unknown")
        if effect in ("optional", "suspend", "forbid", "unknown"):
            self.warn(attr["line"], f"{method['qualified']} 的 {propagation} 不能保证在事务中执行。")
        method["guards"].append({
            "id": "g1", "kind": "transaction", "scope": "method",
            "declaredOn": "method" if own else "class", "sourceLine": attr["line"],
            "line": method["line"], "end": method["end"], "annotation": attr["qualified"],
            "arguments": args, "propagation": propagation, "defaulted": not raw,
            "effect": effect, "evidence": "declaration", "requiresVerification": True,
        })
        if {"static", "private", "final"} & set(method["modifiers"]):
            self.warn(method["line"], f"{method['qualified']} 带有代理受限修饰符，须核实事务是否生效。")

    def incomplete_method(self, node, parent):
        """A skipped overload is negative evidence against uniqueness, never a call target.

        arity counts all formal parameters including the final varargs slot.
        A malformed header leaves arity, varargs and static unknown (None).
        An unreadable name shadows any method of the same kind in this owner.
        """
        name = field(node, "name")
        owner = parent["qualified"] if parent else ""
        body = field(node, "body")
        lost = dict(line=line(name or node), arity=None, static=None, varargs=None)
        if all(c == body or not (c.has_error or c.is_missing) for c in node.children):
            params = _formal_nodes(node)
            lost.update(arity=len(params), static=bool(_child(_child(node, "modifiers"), "static")),
                        varargs=any(p.type == "spread_parameter" for p in params))
        self.incomplete.setdefault((owner, _text(name), node.type in _CONSTRUCTORS), []).append(lost)

    def method(self, node, parent):
        name_node = field(node, "name")
        name = _text(name_node)
        owner = parent["qualified"] if parent else ""
        body = field(node, "body")
        mods, ann = self.prefix(node)
        formals = _formal_nodes(node)
        params = [p for decl in formals for p in self.variables(decl)]
        method = {"name": name, "owner": owner, "qualified": f"{owner}.{name}" if owner else name,
                  **self.span(name_node, node), "startLine": line(node), "bodyLine": line(body) if body else None,
                  "returnType": _render(field(node, "type"))+_render(field(node, "dimensions")),
                  "constructor": node.type in _CONSTRUCTORS,
                  "parameters": params, "modifiers": mods, "annotations": [a["name"] for a in ann],
                  "annotationDetails": ann, "throws": [_render(x) for x in children(_child(node, "throws"))],
                  "guards": [], "branches": [], "calls": []}
        if any(p.type == "spread_parameter" for p in formals):
            method["varargs"] = True
        self.result["methods"].append(method)
        self.methods.setdefault((owner, name), []).append(method)
        self.by_span[node.start_byte, node.end_byte] = method
        if body is None:
            return
        self.transaction(ann, parent["annotationDetails"] if parent else [], method)
        guards = method["guards"]
        if "synchronized" in mods:
            keyword = _child(_child(node, "modifiers"), "synchronized")
            static = "static" in mods
            guards.append({"id": f"g{len(guards)+1}", "kind": "synchronized",
                           "scope": "method", "declaredOn": "method", "static": static,
                           "monitor": (owner+".class" if owner else "<class>") if static else "this",
                           "sourceLine": line(keyword), **self.span(keyword, body)})
        self.bodies.append((method, body))

    def members(self, body, parent=None):
        for node in children(body):
            if node.id in self.bad:
                self.incomplete_method(node, parent)
                continue
            if node.type == "package_declaration":
                self.result["package"] = _text(children(node)[-1])
            elif node.type == "import_declaration":
                self.result["imports"].append(_render(*node.children[1:-1]))
            elif node.type in _TYPES:
                info = self.class_info(node, parent["qualified"] if parent else "")
                self.members(field(node, "body"), info)
            elif node.type == "enum_body_declarations":
                self.members(node, parent)
            elif node.type in _METHODS:
                self.method(node, parent)
            elif parent and node.type in {"field_declaration", "constant_declaration"}:
                parent["fields"].extend(self.variables(node))

    def branch(self, node, ids, method, *, otherwise=None):
        kind = "else" if otherwise else _BRANCHES[node.type]
        condition = value = exception = ""
        last, extra = node, {}
        body = field(node, "body", "consequence")
        cond = field(node, "condition")
        if otherwise:
            last = field(otherwise, "alternative")
            condition = "!(" + _render(*children(field(otherwise, "condition"))) + ")"
        elif kind in {"if", "while", "switch", "do", "for", "catch"}:
            if kind == "for":
                condition = _render(*(n for n in node.children if n.end_byte <= body.start_byte
                                      and n.type not in {"for", "(", ")"}))
            elif kind == "catch":
                param = _child(node, "catch_formal_parameter")
                condition = _render(param)
                exception = _render(_child(param, "catch_type"))
                extra["variable"] = _text(field(param, "name"))
            else:
                condition = _render(*children(cond))
            if kind != "do":
                last, extra["bodyLine"] = body, line(body)
            if kind == "if" and (alt := _child(node, "else")):
                extra["elseLine"] = line(alt)
        elif kind == "try":
            last = body
            resources = field(node, "resources")
            if resources:
                condition = _render(*resources.children[1:-1])
        elif kind == "case":
            if _child(node, "default"):
                kind = condition = "default"
            else:
                condition = _render(*node.children[1:])
            last = _child(node.parent, "->") or _child(node.parent, ":") or node
        elif kind in {"return", "throw", "break", "continue", "yield"}:
            expr = next(iter(children(node)), None)
            value = _render(expr)
            expr = unwrap(expr, ("parenthesized_expression",))
            if kind == "throw" and expr:
                if expr.type == "object_creation_expression":
                    exception = _render(field(expr, "type"))
                elif expr.type == "method_invocation":
                    exception = _render(*expr.children[:-1])
                else:
                    exception = _render(expr)
            if kind in {"return", "yield"} and expr and expr.type == "ternary_expression":
                test = _render(field(expr, "condition"))
                extra["alternatives"] = [
                    {"condition": when, "value": _render(part), **self.span(part)}
                    for when, part in ((test, field(expr, "consequence")), (f"!({test})", field(expr, "alternative")))]
        method["branches"].append({"kind": kind, **self.span(node, last), "condition": condition, "value": value,
                                   "exception": exception, "label": kind if kind == "default" else (kind+" "+(value or condition)).strip(),
                                   "guards": list(ids), **extra})

    def call(self, node, method, bindings, fields, ids):
        constructor = node.type == "object_creation_expression"
        obj, args = field(node, "object"), field(node, "arguments")
        name_node = field(node, "name")
        receiver = _render(obj)
        if constructor:
            typ = field(node, "type")
            if typ.type == "generic_type":
                typ = children(typ)[0]
            name_node = children(typ)[-1] if typ.type == "scoped_type_identifier" else typ
            if typ.type == "scoped_type_identifier":
                receiver = _render(children(typ)[0])
        elif obj and _child(node, "super") and obj.type != "super":
            receiver += ".super"
        name = _text(name_node)
        owner = method["owner"]
        binding = bindings.get(receiver)
        if obj and obj.type == "field_access" and field(obj, "object").type == "this":
            binding = fields.get(_text(field(obj, "field")))
        if constructor:
            typename = name
        elif receiver == "this" or (not receiver and (owner, name) in self.methods):
            typename = owner
        elif binding is not None:
            typename = _base(binding["type"] if isinstance(binding, dict) else binding)
        else:
            typename = receiver if receiver in self.fields else ""
        arguments = [_render(p) for p in children(args)]
        targets = []
        incomplete = False
        if not constructor and receiver in ("", "this"):
            static = "static" in method["modifiers"]
            for candidate in self.methods.get((owner, name), []):
                if candidate["constructor"] or static and (receiver or "static" not in candidate["modifiers"]):
                    continue
                if _accepts(len(candidate["parameters"]), candidate.get("varargs"), len(arguments)):
                    targets.append(candidate)
                    incomplete |= any((not static or lost["static"] is not False)
                                      and _accepts(lost["arity"], lost["varargs"], len(arguments))
                                      for lost in candidate.get("incompleteOverloads", ()))
        local = len(targets) == 1 and not incomplete
        if incomplete:
            self.warn(line(name_node), f"{method['qualified']} → {name} 有未完整解析的重载，无法确认唯一目标。")
        transaction = local and any(g["kind"] == "transaction" for g in targets[0]["guards"])
        if transaction:
            self.warn(line(name_node), f"{method['qualified']} → {name} 属于同类调用 "
                      "(self-invocation)，不能据此推断目标事务注解已被代理拦截。")
        call = {"name": name, **self.span(name_node, args), "kind": "constructor" if constructor else "method",
                "receiver": receiver, "receiverType": typename,
                "expression": _render(*(c for c in node.children if c.end_byte <= args.end_byte)),
                "arguments": arguments, "arity": len(arguments), "guards": list(ids),
                "selfInvocation": local, "transactionProxyRisk": transaction}
        if not constructor and binding is not None:
            self.atomic_call(call, method["guards"], binding if isinstance(binding, dict) else call)
        method["calls"].append(call)

    def atomic_call(self, call, guards, declaration):
        qualified = call["receiverType"]
        typ = qualified.removeprefix(_ATOMIC+".")
        if typ not in _ATOMIC_TYPES:
            return
        if qualified == typ:
            imports = self.result["imports"]
            exact = {i for i in imports if i.endswith("."+typ)}
            wildcards = {i for i in imports if i.endswith(".*") and not i.startswith("static ")}
            imported = exact == {_ATOMIC+"."+typ} if exact else wildcards == {_ATOMIC+".*"}
            if not imported or self.shadowed(typ, declaration):
                return
        op = call["name"]
        if not (op in ("compareAndSet", "getAndSet") or typ in _ATOMIC_NUMBERS and op in _ATOMIC_MATH or
                typ != "AtomicBoolean" and op in _ATOMIC_UPDATE):
            return
        count = 2 if op in {"compareAndSet", "accumulateAndGet", "getAndAccumulate"} else (
            1 if op in {"getAndSet", "addAndGet", "getAndAdd", "getAndUpdate", "updateAndGet"} else 0)
        if call["arity"] != count + int(typ.endswith("Array")):
            return
        ident = f"g{len(guards)+1}"
        guards.append({"id": ident, "kind": "atomic", "scope": "call", "declaredOn": "call",
                       "sourceLine": call["line"], "line": call["line"], "end": call["end"],
                       "column": call["column"], "endColumn": call["endColumn"],
                       "receiver": call["receiver"], "receiverType": _ATOMIC+"."+typ, "operation": op,
                       "parents": list(call["guards"])})
        call["guards"].append(ident)

    def body(self, method, body):
        fields = {item["name"]: item for item in self.fields.get(method["owner"], ())}
        initial = {**fields, **{p["name"]: p for p in method["parameters"]}}

        def visit(node, scope, ids):
            if not node or not node.child_count:
                return
            typ = node.type
            if typ in _TYPES or typ in {"class_body", "lambda_expression"}:
                origin = _child(node, "->") or node
                self.warn(line(origin), "已隔离局部类、匿名类或 lambda，未把其内部逻辑并入外层调用。")
                return
            if typ in _ANNOTATIONS or typ in {"modifiers", "type_arguments"}:
                return
            if typ in _BRANCHES:
                self.branch(node, ids, method)
            if typ in {"block", "constructor_body", "switch_block", "for_statement", "switch_rule"}:
                scope = scope.copy()
            if typ == "synchronized_statement":
                block = field(node, "body")
                monitor = _child(node, "parenthesized_expression")
                guards = method["guards"]
                ident = f"g{len(guards)+1}"
                guards.append({"id": ident, "kind": "synchronized", "scope": "block",
                               "declaredOn": "block", "sourceLine": line(node), **self.span(node),
                               "bodyLine": line(block), "monitor": _render(*children(monitor)), "parents": list(ids)})
                visit(monitor, scope, ids)
                visit(block, scope, [*ids, ident])
                return
            if typ in {"method_invocation", "object_creation_expression"}:
                args = field(node, "arguments")
                if typ == "method_invocation":
                    visit(field(node, "object"), scope, ids)
                else:
                    for child in children(node):
                        if child.end_byte <= field(node, "type").start_byte:
                            visit(child, scope, ids)
                self.call(node, method, scope, fields, ids)
                # Arguments and callbacks never inherit an atomic operation's scope.
                visit(args, scope, ids)
                visit(_child(node, "class_body"), scope, ids)
                return
            if typ == "binary_expression" and (op := _text(field(node, "operator"))) in {"&&", "||"}:
                left = field(node, "left")
                visit(left, scope, ids)
                visit(field(node, "right"), scope | _patterns(left, op == "&&"), ids)
                return
            if typ in {"if_statement", "ternary_expression"}:
                cond, yes, no = field(node, "condition"), field(node, "consequence"), field(node, "alternative")
                positive, negative = _patterns(cond, True), _patterns(cond, False)
                visit(cond, scope, ids)
                visit(yes, scope | positive, ids)
                if (other := _child(node, "else")):
                    self.branch(other, ids, method, otherwise=node)
                visit(no, scope | negative, ids)
                if _exits(yes):
                    scope.update(negative)
                elif _exits(no):
                    scope.update(positive)
                return
            if typ == "enhanced_for_statement":
                visit(field(node, "value"), scope, ids)
                local = {p["name"]: p for p in self.variables(node)}
                visit(field(node, "body"), {**scope, **local}, ids)
                return
            if typ == "local_variable_declaration":
                for decl, item in zip(node.children_by_field_name("declarator"), self.variables(node)):
                    scope[item["name"]] = item
                    visit(field(decl, "value"), scope, ids)
                return
            if typ == "try_with_resources_statement":
                nested = scope.copy()
                for resource in children(field(node, "resources")):
                    visit(field(resource, "value"), nested, ids)
                    for item in self.variables(resource):
                        nested[item["name"]] = item
                visit(field(node, "body"), nested, ids)
                for child in children(node):
                    if child.type in {"catch_clause", "finally_clause"}:
                        visit(child, scope, ids)
                return
            if typ == "catch_clause":
                param = _child(node, "catch_formal_parameter")
                scope = {**scope, _text(field(param, "name")): _render(_child(param, "catch_type"))}
            if typ == "type_pattern":
                scope[_text(_child(node, "identifier"))] = _render(children(node)[0])
            for child in children(node):
                if typ in {"for_statement", "while_statement"} and child == field(node, "body"):
                    visit(child, scope | _patterns(field(node, "condition"), True), ids)
                else:
                    visit(child, scope, ids)

        visit(body, initial, [g["id"] for g in method["guards"]])

    def scan(self):
        if not self.inspect():
            return self.result
        self.members(self.root)
        for method in self.result["methods"]:
            lost = [item for name in (method["name"], "")
                    for item in self.incomplete.get((method["owner"], name, method["constructor"]), ())]
            if lost:
                method["incompleteOverloads"] = sorted(lost, key=lambda item: item["line"])
        for method, body in self.bodies:
            self.body(method, body)
        return self.result


def method_signature(method):
    """Declared overload key, without parameter names, erasure or inferred types."""
    if not isinstance(method, dict):
        return None
    qualified, constructor, params = (method.get(key) for key in ("qualified", "constructor", "parameters"))
    if (not isinstance(qualified, str) or not qualified or "…" in qualified or
            type(constructor) is not bool or not isinstance(params, list)):
        return None
    types = []
    for param in params:
        typ = param.get("type") if isinstance(param, dict) else None
        if not isinstance(typ, str) or typ.strip() in {"", "?", "...", "var", "void"} or "…" in typ:
            return None
        types.append(typ)
    return {"qualified": qualified, "constructor": constructor, "types": types}


def index_java_tree(root, path: str):
    """Reuse a parsed Java root. Keys are half-open byte intervals of method declarations."""
    index = _Index(root, path)
    index.scan()
    return index.by_span, index.diagnostics


def scan_java(text: str, path: str) -> dict:
    """Return JSON-compatible evidence with one-based, inclusive source ranges."""
    raw = text.replace("\r\n", "\n").replace("\r", "\n").encode("utf8")
    return _Index(parse_source("java", raw).root_node, path).scan()
