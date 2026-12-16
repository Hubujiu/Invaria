"""Evidence-first Java source indexing without importing the project.

The public entry point is scan_java(text, path). It returns only JSON values and
has no global mutable state, so separate files can be mapped by a process pool.
This is a lexical index, not a compiler or a transaction manager. In particular,
a monitor is local to its body, @Transactional is a declaration, and neither is
propagated to a caller. No generated code, virtual dispatch, proxy activation,
inherited annotations or callback execution order is inferred.
"""
from __future__ import annotations

import re
from typing import NamedTuple


class _Token(NamedTuple):
    value: str
    start: int
    stop: int
    line: int
    column: int
    word: bool


_LEX = re.compile(
    r'(?P<skip>\s+|//[^\n]*)|(?P<quoted>"""|["\'])|(?P<comment>/\*)'
    r'|(?P<name>(?:[^\W\d]|\$)[\w$]*)|\d[\w.]*|\.\.\.|->|::|==|!=|&&|\|\||.'
)
_MODIFIERS = frozenset((
    "public", "protected", "private", "abstract", "static", "final", "synchronized",
    "native", "strictfp", "transient", "volatile", "default", "sealed",
))
_TYPES = frozenset(("class", "interface", "enum", "record"))
_CONTROL = frozenset((
    "if", "else", "while", "for", "switch", "do", "case", "default", "try", "catch",
    "finally", "return", "throw", "yield", "break", "continue", "synchronized",
))
_NO_CALL = _CONTROL | {"new", "assert", "instanceof", "this", "super"}
_PROPAGATIONS = frozenset((
    "REQUIRED", "REQUIRES_NEW", "SUPPORTS", "NOT_SUPPORTED", "NEVER", "MANDATORY", "NESTED",
))
_ATOMIC_NUMBERS = frozenset(("AtomicInteger", "AtomicLong", "AtomicIntegerArray", "AtomicLongArray"))
_ATOMIC_TYPES = _ATOMIC_NUMBERS | {"AtomicReference", "AtomicReferenceArray", "AtomicBoolean"}
_ATOMIC_MATH = frozenset((
    "incrementAndGet", "decrementAndGet", "addAndGet", "getAndIncrement", "getAndDecrement", "getAndAdd",
))
_ATOMIC_UPDATE = frozenset(("updateAndGet", "getAndUpdate", "accumulateAndGet", "getAndAccumulate"))


def _lex(text, warnings):
    """Keep source positions while treating each literal as one opaque token."""
    tokens, stack, mate = [], [], {}
    pos, line, bol = 0, 1, 0
    # The Java compiler translates Unicode escapes *before* comment handling.
    # Skip escapes capable of changing token boundaries instead of guessing.
    for escape in re.finditer(r"\\u+([a-fA-F0-9]{4})", text):
        code = int(escape[1], 16)
        if code <= 127:
            warnings.append("Java Unicode escape 可能改变词法边界，已跳过该文件。")
            return [], {}
    while pos < len(text):
        match = _LEX.match(text, pos)
        end = match.end()
        value, kind = match[0], match.lastgroup
        if kind == "comment":
            end = text.find("*/", end)
            if end < 0:
                warnings.append(f"L{line} 注释没有闭合，已跳过该文件。")
                return [], {}
            end += 2
        elif kind == "quoted":
            while end < len(text) and not text.startswith(value, end):
                if text[end] == "\n" and len(value) == 1:
                    break
                end += 2 if text[end] == "\\" else 1
            if not text.startswith(value, end):
                warnings.append(f"L{line} 字符串或字符没有闭合，已跳过该文件。")
                return [], {}
            end += len(value)
            value = text[pos:end]
        if kind not in {"comment", "skip"}:
            index = len(tokens)
            if value in ("(", "[", "{"):
                stack.append(index)
            elif value in (")", "]", "}"):
                if not stack or tokens[stack[-1]].value != {")": "(", "]": "[", "}": "{"}[value]:
                    warnings.append(f"L{line} 括号不匹配，已跳过该文件。")
                    return [], {}
                start = stack.pop()
                mate[start] = index
                mate[index] = start
            tokens.append(_Token(value, pos, end, line, pos-bol+1, kind == "name"))
        count = text.count("\n", pos, end)
        if count:
            line += count
            bol = text.rfind("\n", pos, end) + 1
        pos = end
    if stack:
        warnings.append(f"L{tokens[stack[-1]].line} 括号没有闭合，已跳过该文件。")
        return [], {}
    return tokens, mate


def _literal(value):
    # Dynamic expressions and JPA naming strategies cannot prove a physical name.
    return value[1:-1] if re.fullmatch(r'"[^"\\\n]*"', value) else ""


def _base(type_name):
    return re.split(r"[<\[]", type_name, maxsplit=1)[0].strip().removesuffix("...")


class _Index:
    def __init__(self, text, path):
        self.result = {"path": path, "language": "java", "classes": [], "methods": [],
                       "warnings": [], "package": "", "imports": [],
                       "limitations": ["仅提取源码声明和词法作用域，未验证代理、事务资源、运行时分派或锁的实际竞争。"]}
        self.warnings = self.result["warnings"]
        self.t, self.mate = _lex(text.replace("\r\n", "\n").replace("\r", "\n"), self.warnings)
        self.v = [t.value for t in self.t] + ["", "", ""]
        self.bodies = []
        self.fields = {}
        self.methods = {}

    def show(self, start, stop):
        """Render [start, stop) without comments or extraneous source whitespace."""
        parts = []
        for i in range(start, stop):
            if i > start and self.t[i].start != self.t[i-1].stop:
                parts.append(" ")
            parts.append(self.v[i])
        return "".join(parts)

    def span(self, start, last):
        a, b = self.t[start], self.t[last]
        return {"line": a.line, "column": a.column, "end": b.line + b.value.count("\n"),
                "endColumn": b.column + len(b.value)-1 if "\n" not in b.value else len(b.value.split("\n")[-1])}

    def direct(self, start, stop):
        """Iterate direct tokens, bypassing nested (), [] and {}."""
        while start < stop:
            yield start
            start = self.mate[start]+1 if self.v[start] in ("(", "[", "{") else start+1

    def pieces(self, start, stop, generics=False):
        depth, first = 0, start
        for i in self.direct(start, stop):
            if generics and self.v[i] == "<":
                depth += 1
            elif generics and self.v[i] == ">" and depth:
                depth -= 1
            elif not depth and self.v[i] == ",":
                if first < i:
                    yield first, i
                first = i+1
        if first < stop:
            yield first, stop

    def prefix(self, i, stop):
        modifiers, annotations = [], []
        while i < stop:
            if self.v[i] in _MODIFIERS:
                modifiers.append(self.v[i])
                i += 1
            elif self.v[i:i+3] == ["non", "-", "sealed"]:
                modifiers.append("non-sealed")
                i += 3
            elif self.v[i] == "@" and self.v[i+1] != "interface":
                if i+1 >= stop or not self.t[i+1].word:
                    self.warnings.append(f"L{self.t[i].line} 残缺的 Java 注解，未解析其修饰对象。")
                    return stop, modifiers, annotations
                begin = i
                i += 2
                while i < stop and self.v[i] == "." and i+1 < stop:
                    i += 2
                name = "".join(self.v[begin+1:i])
                args = {}
                if i < stop and self.v[i] == "(":
                    close = self.mate[i]
                    for a, b in self.pieces(i+1, close):
                        if a+1 < b and self.v[a+1] == "=":
                            args[self.v[a]] = self.show(a+2, b)
                        else:
                            args["value"] = self.show(a, b)
                    i = close+1
                annotations.append({"name": name.split(".")[-1], "qualified": name,
                                    "arguments": args, **self.span(begin, i-1)})
            else:
                break
        return i, modifiers, annotations

    def declarations(self, start, stop):
        """Typed parameters or a single declaration with comma-separated names."""
        i, mods, anns = self.prefix(start, stop)
        if i >= stop or self.v[i] in _NO_CALL or self.v[i] == "enum":
            return []
        fields, typename = [], ""
        for a, b in self.pieces(i, stop, generics=True):
            last = next((p for p in self.direct(a, b) if self.v[p] == "="), b)
            while last > a and self.v[last-1] == "]":
                last = self.mate[last-1]
            name = last-1
            if name < a or not self.t[name].word:
                continue
            if a == i:
                if name == i or self.v[name-1] == ".":
                    return []
                typename = self.show(i, name)
                if any(x in typename for x in ("=", "(", ")", ";", "{", "}", "->")):
                    return []
            fields.append({"name": self.v[name], "type": typename, **self.span(name, name),
                           "modifiers": mods, "annotations": [x["name"] for x in anns],
                           "annotationDetails": anns})
        return fields

    def parameters(self, begin):
        return [field for a, b in self.pieces(begin+1, self.mate[begin], True)
                for field in self.declarations(a, b)]

    def class_info(self, i, first, block, owner, mods, ann):
        pos = i+1
        name = self.v[pos]
        qualified = f"{owner}.{name}" if owner else name
        supers = {"extends": [], "implements": [], "permits": []}
        depth, marker, section = 0, None, ""
        for j in self.direct(pos+1, block):
            if self.v[j] == "<":
                depth += 1
            elif self.v[j] == ">":
                depth -= 1
            elif not depth and self.v[j] in supers:
                if marker is not None:
                    supers[section] = [self.show(a, b) for a, b in self.pieces(marker, j, True)]
                marker, section = j+1, self.v[j]
        if marker is not None:
            supers[section] = [self.show(a, b) for a, b in self.pieces(marker, block, True)]
        attrs = {a["name"]: a["arguments"] for a in ann}
        table = attrs.get("Table", {})
        if "name" in table and not _literal(table["name"]):
            self.warnings.append(f"L{self.t[pos].line} {qualified} 的表名不是可直接读取的字符串常量。")
        fields = self.parameters(pos+1) if self.v[i] == "record" and self.v[pos+1] == "(" else []
        info = {"name": name, "owner": owner, "qualified": qualified,
                "kind": self.v[i], **self.span(i, self.mate[block]), "startLine": self.t[first].line,
                "extends": next(iter(supers["extends"]), ""), "parents": supers["extends"],
                "implements": supers["implements"], "modifiers": mods,
                "annotations": list(attrs), "annotationDetails": ann,
                "entity": "Entity" in attrs, "entityName": _literal(attrs.get("Entity", {}).get("name", "")),
                "table": _literal(table.get("name", "")), "schema": _literal(table.get("schema", "")),
                "fields": fields}
        self.fields[qualified] = fields
        self.result["classes"].append(info)
        return info

    def transaction(self, ann, owner_ann, method):
        own = next((a for a in ann if a["name"] == "Transactional"), None)
        inherited = next((a for a in owner_ann if a["name"] == "Transactional"), None)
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
            self.warnings.append(f"L{attr['line']} {method['qualified']} 的 {propagation} 不能保证在事务中执行。")
        method["guards"].append({
            "id": "g1", "kind": "transaction", "scope": "method",
            "declaredOn": "method" if own else "class", "sourceLine": attr["line"],
            "line": method["line"], "end": method["end"], "annotation": attr["qualified"],
            "arguments": args, "propagation": propagation, "defaulted": not raw,
            "effect": effect, "evidence": "declaration", "requiresVerification": True,
        })
        if {"static", "private", "final"} & set(method["modifiers"]):
            self.warnings.append(f"L{method['line']} {method['qualified']} 带有代理受限修饰符，须核实事务是否生效。")

    def member(self, first, i, boundary, parent, mods, ann):
        owner = parent["qualified"] if parent else ""
        has_body = self.v[boundary] == "{"
        end = self.mate[boundary] if has_body else boundary
        opening = next((j for j in self.direct(i, boundary) if self.v[j] in ("=", "(")), None)
        if opening is None or self.v[opening] == "=":
            if parent and not has_body:
                parent["fields"].extend(self.declarations(first, boundary))
            return
        name_pos = opening-1
        if name_pos < i or not self.t[name_pos].word or self.v[name_pos] in _NO_CALL:
            return
        name = self.v[name_pos]
        constructor = bool(parent and name == parent["name"] and i == name_pos)
        if not constructor and (name_pos <= i or self.v[name_pos-1] == "."):
            return
        if self.v[i] == "<":
            depth = 0
            while i < name_pos:
                depth += (self.v[i] == "<")-(self.v[i] == ">")
                i += 1
                if not depth:
                    break
        after = self.mate[opening]+1
        throws = next((k for k in range(after, boundary) if self.v[k] == "throws"), None)
        method = {"name": name, "owner": owner, "qualified": f"{owner}.{name}" if owner else name,
                  **self.span(name_pos, end), "startLine": self.t[first].line,
                  "bodyLine": self.t[boundary].line if has_body else None,
                  "returnType": self.show(i, name_pos), "constructor": constructor,
                  "parameters": self.parameters(opening), "modifiers": mods,
                  "annotations": [a["name"] for a in ann], "annotationDetails": ann,
                  "throws": [] if throws is None else [self.show(a, b) for a, b in self.pieces(throws+1, boundary, True)],
                  "guards": [], "branches": [], "calls": []}
        self.result["methods"].append(method)
        self.methods.setdefault((owner, name), []).append(method)
        if not has_body:
            return
        self.transaction(ann, parent["annotationDetails"] if parent else [], method)
        guards = method["guards"]
        if "synchronized" in mods:
            keyword = self.v.index("synchronized", first, name_pos)
            static = "static" in mods
            guards.append({"id": f"g{len(guards)+1}", "kind": "synchronized",
                           "scope": "method", "declaredOn": "method", "static": static,
                           "monitor": (owner+".class" if owner else "<class>") if static else "this",
                           "sourceLine": self.t[keyword].line, **self.span(keyword, end)})
        self.bodies.append((method, boundary, end))

    def members(self, start, stop, parent=None):
        owner = parent["qualified"] if parent else ""
        first = start
        while first < stop:
            if self.v[first] == ";":
                first += 1
                continue
            i, mods, ann = self.prefix(first, stop)
            if i >= stop:
                break
            if self.v[i] == "@" and self.v[i+1] == "interface":
                i += 1
            assignment = False
            for j in self.direct(i, stop):
                if self.v[j] == "=":
                    assignment = True
                if self.v[j] == ";" or (self.v[j] == "{" and not assignment):
                    break
            else:
                break
            if self.v[i] in ("package", "import"):
                value = self.show(i+1, j)
                if self.v[i] == "package":
                    self.result["package"] = value
                else:
                    self.result["imports"].append(value)
            elif self.v[i] in _TYPES and i+1 < j and self.v[j] == "{":
                info = self.class_info(i, first, j, owner, mods, ann)
                self.members(j+1, self.mate[j], info)
            elif j > i:
                self.member(first, i, j, parent, mods, ann)
            first = self.mate[j]+1 if self.v[j] == "{" else j+1

    def statement(self, start, stop, depth=0):
        """Last token of one statement, including a single unbraced body."""
        if start >= stop:
            return stop-1
        if self.v[start] == "{":
            return self.mate[start]
        if depth < 48 and self.v[start] in {"if", "for", "while", "synchronized", "switch"} and self.v[start+1] == "(":
            end = self.statement(self.mate[start+1]+1, stop, depth+1)
            if self.v[start] == "if" and self.v[end+1] == "else":
                end = self.statement(end+2, stop, depth+1)
            return end
        return next((j for j in self.direct(start, stop) if self.v[j] == ";"), start)

    def choices(self, start, stop):
        """Expose a top-level conditional return as two annotated outcomes."""
        while start < stop and self.v[start] == "(" and self.mate[start] == stop-1:
            start += 1
            stop -= 1
        opening, depth = None, 0
        for i in self.direct(start, stop):
            if self.v[i] == "?" and self.v[i+1] not in ("extends", "super", ",", ">"):
                if opening is None:
                    opening = i
                depth += 1
            elif self.v[i] == ":" and depth:
                depth -= 1
                if not depth and start < opening < i-1 and i+1 < stop:
                    condition = self.show(start, opening)
                    return [
                        {"condition": condition, "value": self.show(opening+1, i),
                         **self.span(opening+1, i-1)},
                        {"condition": f"!({condition})", "value": self.show(i+1, stop),
                         **self.span(i+1, stop-1)},
                    ]
        return []

    def branch(self, i, stop, guards, else_of, do_while):
        kind, condition, value, exception = self.v[i], "", "", ""
        last, extra = i, {}
        if kind in {"if", "for", "while", "switch", "catch"} and self.v[i+1] == "(":
            close = self.mate[i+1]
            condition = self.show(i+2, close)
            last = self.statement(close+1, stop)
            extra["bodyLine"] = self.t[close+1].line
            if kind == "if" and self.v[last+1] == "else":
                else_of[last+1] = condition
                extra["elseLine"] = self.t[last+1].line
            if kind == "catch":
                first, _, _ = self.prefix(i+2, close)
                exception = self.show(first, close-1)
                extra["variable"] = self.v[close-1]
        elif kind in {"return", "yield", "throw", "break", "continue"}:
            last = self.statement(i, stop)
            value = self.show(i+1, last)
            if kind in ("return", "yield"):
                alternatives = self.choices(i+1, last)
                if alternatives:
                    extra["alternatives"] = alternatives
            if kind == "throw":
                a = i+2 if self.v[i+1] == "new" else i+1
                b = next((k for k in self.direct(a, last) if self.v[k] == "("), last)
                exception = self.show(a, b)
        elif kind in {"else", "do", "try", "finally"}:
            body = i+1
            if kind == "try" and self.v[body] == "(":
                condition = self.show(body+1, self.mate[body])
                body = self.mate[body]+1
            last = self.statement(body, stop)
            if kind == "else" and i in else_of:
                condition = f"!({else_of[i]})"
            if kind == "do" and self.v[last+1:last+3] == ["while", "("]:
                do_while.add(last+1)
                close = self.mate[last+2]
                condition = self.show(last+3, close)
                last = close+1 if self.v[close+1] == ";" else close
        elif kind in {"case", "default"}:
            last = next((k for k in self.direct(i+1, stop) if self.v[k] in (":", "->")), i)
            condition = self.show(i+1, last) if kind == "case" else "default"
        else:
            return None
        return {"kind": kind, **self.span(i, last), "condition": condition, "value": value,
                "exception": exception, "label": kind if kind == "default" else (kind+" "+(value or condition)).strip(),
                "guards": list(guards), **extra}

    def receiver(self, start, name):
        """Return a receiver expression without treating a chain as a single variable."""
        if self.v[name-1] != ".":
            return name, ""
        i = name-2
        while i >= start:
            if self.v[i] in (")", "]"):
                i = self.mate[i]
                if i > start and self.t[i-1].word and self.v[i-1] not in _NO_CALL:
                    i -= 1
            if i <= start or self.v[i-1] != ".":
                break
            i -= 2
        return max(i, start), self.show(max(i, start), name-1)

    def call(self, i, start, method, bindings, fields, guards):
        name = self.v[i]
        owner = method["owner"]
        first, receiver = self.receiver(start, i)
        constructor = first > start and self.v[first-1] == "new"
        if constructor:
            first -= 1
        simple = receiver.removeprefix("this.")
        resolved = fields if receiver.startswith("this.") else bindings
        if constructor:
            typename = name
        elif receiver == "this" or (not receiver and (owner, name) in self.methods):
            typename = owner
        elif simple in resolved:
            typename = _base(resolved[simple])
        elif receiver in self.fields:
            typename = receiver
        else:
            typename = ""
        close = self.mate[i+1]
        args = [self.show(a, b) for a, b in self.pieces(i+2, close)]
        targets = [candidate for candidate in self.methods.get((owner, name), [])
                   if len(candidate["parameters"]) == len(args) or
                   any(p["type"].endswith("...") for p in candidate["parameters"])]
        local = not constructor and receiver in ("", "this") and bool(targets)
        transaction = local and any(any(g["kind"] == "transaction" for g in candidate["guards"])
                                    for candidate in targets)
        if transaction:
            self.warnings.append(f"L{self.t[i].line} {method['qualified']} → {name} 属于同类调用 "
                                 "(self-invocation)，不能据此推断目标事务注解已被代理拦截。")
        return {"name": name, **self.span(i, close), "kind": "constructor" if constructor else "method",
                "receiver": receiver, "receiverType": typename, "expression": self.show(first, close+1),
                "arguments": args, "arity": len(args), "guards": list(guards),
                "selfInvocation": local, "transactionProxyRisk": transaction}

    def atomic_call(self, call, guards):
        """Only explicit JDK atomic types and known read-modify-write operations."""
        qualified = call["receiverType"]
        prefix = "java.util.concurrent.atomic."
        typ = qualified.removeprefix(prefix)
        if typ not in _ATOMIC_TYPES:
            return
        if qualified == typ:
            imports = self.result["imports"]
            if typ in self.fields or (prefix+typ not in imports and prefix+"*" not in imports):
                return
        op = call["name"]
        if not (op in ("compareAndSet", "getAndSet") or
                typ in _ATOMIC_NUMBERS and op in _ATOMIC_MATH or
                typ != "AtomicBoolean" and op in _ATOMIC_UPDATE):
            return
        # Arguments are evaluated before the atomic operation. Do not include
        # their own nested calls or subsequent statements in this guard.
        ident = f"g{len(guards)+1}"
        guards.append({"id": ident, "kind": "atomic", "scope": "call", "declaredOn": "call",
                       "sourceLine": call["line"], "line": call["line"], "end": call["end"],
                       "column": call["column"], "endColumn": call["endColumn"],
                       "receiver": call["receiver"], "receiverType": prefix+typ, "operation": op,
                       "parents": list(call["guards"])})
        call["guards"].append(ident)

    def skip_callback(self, i, stop, switch_arrows):
        token = self.v[i]
        if token in _TYPES and self.v[i-1] != "." and self.t[i+1].word:
            block = next((k for k in self.direct(i+2, stop) if self.v[k] in ("{", ";")), None)
            if block is not None and self.v[block] == "{":
                return self.mate[block]+1
        if token == "{" and self.v[i-1] == ")":
            # A new anonymous class contains separate methods, not caller code.
            pos = self.mate[i-1]-1
            while pos >= 0 and (self.t[pos].word or self.v[pos] in (".", ">", "<", ",")):
                if self.v[pos] == "new":
                    return self.mate[i]+1
                pos -= 1
        if token == "->" and i not in switch_arrows:
            if self.v[i+1] == "{":
                return self.mate[i+1]+1
            return next((k for k in self.direct(i+1, stop) if self.v[k] in (";", ",", ")", "]", "}")), stop)
        return i

    def body(self, method, begin, end):
        fields = {field["name"]: field["type"] for field in self.fields.get(method["owner"], [])}
        scope = {**fields, **{p["name"]: p["type"] for p in method["parameters"]}}
        scopes = []
        # An enhanced-for variable shadows a field only within the loop body,
        # including a single unbraced statement. The iterable expression is outside.
        loop_bindings = []
        active = [(begin, end, guard["id"]) for guard in method["guards"]]
        else_of, do_while, switch_arrows = {}, set(), set()
        i = begin+1
        while i < end:
            token = self.v[i]
            while active and active[-1][1] <= i:
                active.pop()
            ids = [guard for start, _, guard in active if start < i]
            if token in _TYPES or token in {"{", "->"}:
                after = self.skip_callback(i, end, switch_arrows)
                if after != i:
                    self.warnings.append(f"L{self.t[i].line} 已隔离局部类、匿名类或 lambda，未把其内部逻辑并入外层调用。")
                    i = after
                    continue
            if token == "{":
                scopes.append(scope)
                scope = scope.copy()
            elif token == "}" and scopes:
                scope = scopes.pop()
            elif token == "@":
                i, _, _ = self.prefix(i, end)
                continue
            elif token == "synchronized" and self.v[i+1] == "(":
                block = self.mate[i+1]+1
                if self.v[block] == "{":
                    guards = method["guards"]
                    ident = f"g{len(guards)+1}"
                    guards.append({"id": ident, "kind": "synchronized", "scope": "block",
                                   "declaredOn": "block", "sourceLine": self.t[i].line,
                                   **self.span(i, self.mate[block]), "bodyLine": self.t[block].line,
                                   "monitor": self.show(i+2, block-1), "parents": ids})
                    # Evaluating the monitor expression happens before acquisition.
                    active.append((block, self.mate[block], ident))
            elif token in _CONTROL and i not in do_while:
                if token == "for" and self.v[i+1] == "(":
                    close = self.mate[i+1]
                    marker = next((k for k in self.direct(i+2, close) if self.v[k] in (":", ";")), None)
                    if marker is not None and self.v[marker] == ":":
                        decl = self.declarations(i+2, marker)
                        if len(decl) == 1:
                            item = decl[0]
                            loop_bindings.append((close, self.statement(close+1, end), item["name"], item["type"]))
                branch = self.branch(i, end, ids, else_of, do_while)
                if branch:
                    method["branches"].append(branch)
                    if token in {"case", "default"}:
                        marker = next((k for k in self.direct(i+1, end) if self.v[k] in (":", "->")), None)
                        if marker is not None and self.v[marker] == "->":
                            switch_arrows.add(marker)
            elif self.t[i].word:
                if self.v[i-1] in (";", "{", "}") and token not in _NO_CALL:
                    boundary = next((j for j in self.direct(i, end) if self.v[j] in (";", "=", "(", "{", "}")), i)
                    if self.v[boundary] in ("=", ";"):
                        for decl in self.declarations(i, boundary):
                            scope[decl["name"]] = decl["type"]
                if self.v[i+1] == "(" and token not in _NO_CALL:
                    loop_bindings = [b for b in loop_bindings if b[1] >= i]
                    extra = {name: typ for start, _, name, typ in loop_bindings if start < i}
                    call = self.call(i, begin+1, method, {**scope, **extra} if extra else scope, fields, ids)
                    self.atomic_call(call, method["guards"])
                    method["calls"].append(call)
            i += 1

    def scan(self):
        if not self.t:
            return self.result
        self.members(0, len(self.t))
        for method, begin, end in self.bodies:
            self.body(method, begin, end)
        return self.result


def scan_java(text: str, path: str) -> dict:
    """Extract Java source evidence with one-based, inclusive source ranges."""
    return _Index(text, path).scan()
