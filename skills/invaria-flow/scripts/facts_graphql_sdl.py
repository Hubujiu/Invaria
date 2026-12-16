"""Read root fields from one explicit SDL document without inferring code bindings.

This is a declaration index, not a schema validator. It does not resolve imports,
execute directives, validate type references outside root selection or combine
fragments from other files. Client operations never contribute declarations.
"""
from collections import defaultdict
from dataclasses import dataclass
import json
from pathlib import Path
import re

from source_snapshot import MAX_FILE, safe_name


_DEFAULT = {"query": "Query", "mutation": "Mutation", "subscription": "Subscription"}
_NAME = re.compile(r"[_a-zA-Z][_a-zA-Z0-9]*")
_NUMBER = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[Ee][+-]?[0-9]+)?(?![.0-9A-Za-z_])")
_TOKEN = re.compile(r"[\ufeff\t\n ,]+|#[^\n]*|[_a-zA-Z][_a-zA-Z0-9]*|\.\.\.|[!$&():=@\[\]{}|]")
_SPECIAL = re.compile(r'["\\\x00-\x1f]')
_ESCAPE = re.compile(r'\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})')
_PAIRS = {"(": ")", "{": "}", "[": "]"}
_AMBIGUOUS_GROUP = ("", 0)


@dataclass(frozen=True, slots=True)
class Token:
    value: str
    line: int


def _string_end(text, start, line):
    # Scan runs of plain characters without a backtracking stack per character.
    pos = start + 1
    while (special := _SPECIAL.search(text, pos)):
        if special[0] == '"':
            return special.end()
        if not (escape := _ESCAPE.match(text, special.start())):
            raise ValueError(f"line {line}: invalid string")
        pos = escape.end()
    raise ValueError(f"line {line}: unterminated string")


def _tokens(text):
    # Path.read_text normalizes CRLF and CR. Keep multiline descriptions opaque.
    i, line = 0, 1
    while i < len(text):
        if text.startswith('"""', i):
            end = i + 3
            while True:
                pos = text.find('"""', end)
                if pos == -1:
                    raise ValueError(f"line {line}: unterminated block string")
                end = pos + 3
                if text[pos - 1] != "\\":
                    break
        elif text[i] == '"':
            end = _string_end(text, i, line)
        else:
            token = _NUMBER if text[i] in "-0123456789" else _TOKEN
            m = token.match(text, i)
            if not m:
                raise ValueError(f"line {line}: invalid token")
            end = m.end()
        if text[i] not in "\ufeff\t\n ,#":
            yield Token(text[i:end], line)
        line += text.count("\n", i, end)
        i = end
    yield Token("", line)


class _Parser:
    def __init__(self, text):
        self.tokens = _tokens(text)
        self.current = next(self.tokens)
        self.schema = False
        self.roots = {}
        self.types = {}
        self.extensions = {}
        self.fields = []
        self.field_names = defaultdict(set)

    @property
    def value(self):
        return self.current.value

    def take(self, expected=None):
        token = self.current
        if not token.value or (expected and token.value != expected):
            raise ValueError(f"line {token.line}: expected {expected or 'a token'}")
        self.current = next(self.tokens)
        return token

    def accept(self, expected):
        if self.value == expected:
            return self.take()

    def name(self):
        token = self.take()
        if not _NAME.fullmatch(token.value):
            raise ValueError(f"line {token.line}: expected a name")
        return token

    def description(self):
        if self.value.startswith('"'):
            self.take()

    def skip_group(self):
        # Only used inside executable operations. SDL fields and arguments use
        # their own grammar so a truncated type cannot become a partial index.
        stack = [_PAIRS[self.take().value]]
        while stack:
            token = self.take()
            if token.value in _PAIRS:
                stack.append(_PAIRS[token.value])
            elif token.value in ")]}" and stack.pop() != token.value:
                raise ValueError(f"line {token.line}: unbalanced operation")

    def operation(self, keyword):
        if keyword == "fragment":
            self.name()
            self.take("on")
            self.name()
        else:
            if _NAME.fullmatch(self.value):
                self.name()
            if self.value == "(":
                self.skip_group()
        while self.accept("@"):
            self.name()
            if self.value == "(":
                self.skip_group()
        if self.value != "{":
            raise ValueError(f"line {self.current.line}: missing selection set")
        self.skip_group()

    def constant(self):
        if self.accept("["):
            while not self.accept("]"):
                self.constant()
        elif self.accept("{"):
            while not self.accept("}"):
                self.name()
                self.take(":")
                self.constant()
        elif self.value.startswith('"') or _NUMBER.fullmatch(self.value):
            return self.take()
        else:
            self.name()

    def directives(self):
        # Only a literal, unambiguous @doc(category: "...") supplies a label.
        categories = []
        while self.accept("@"):
            directive = self.name()
            if not self.accept("("):
                continue
            seen = set()
            while True:
                arg = self.name()
                if arg.value in seen:
                    raise ValueError(f"line {arg.line}: duplicate directive argument")
                seen.add(arg.value)
                self.take(":")
                token = self.constant()
                if directive.value == "doc" and arg.value == "category":
                    label = _AMBIGUOUS_GROUP
                    if token and token.value.startswith('"') and not token.value.startswith('"""'):
                        category = json.loads(token.value)
                        category.encode("utf8")  # Reject unpaired surrogates before JSON output.
                        if category.strip():
                            label = (category, directive.line)
                    categories.append(label)
                if self.accept(")"):
                    break
        if categories:
            return categories[0] if len(categories) == 1 else _AMBIGUOUS_GROUP

    def type_ref(self):
        depth = 0
        while self.accept("["):
            depth += 1
        self.name()
        self.accept("!")
        for _ in range(depth):
            self.take("]")
            self.accept("!")

    def arguments(self, close=")"):
        seen = set()
        while True:
            self.description()
            arg = self.name()
            if arg.value in seen:
                raise ValueError(f"line {arg.line}: duplicate input name {arg.value}")
            seen.add(arg.value)
            self.take(":")
            self.type_ref()
            if self.accept("="):
                self.constant()
            self.directives()
            if self.accept(close):
                break

    def names(self, separator):
        self.accept(separator)
        self.name()
        while self.accept(separator):
            self.name()

    def schema_definition(self, extend):
        if not extend:
            if self.schema:
                raise ValueError(f"line {self.current.line}: duplicate schema")
            self.schema = True
        has_directive = self.value == "@"
        self.directives()
        if extend and has_directive and self.value != "{":
            return
        self.take("{")
        while True:
            kind = self.name()
            if kind.value not in _DEFAULT or kind.value in self.roots:
                raise ValueError(f"line {kind.line}: invalid or duplicate root {kind.value}")
            self.take(":")
            self.roots[kind.value] = (self.name().value, kind.line)
            if self.accept("}"):
                break

    def definition(self, keyword, extend):
        typename = self.name()
        key = typename.value
        implements = keyword in ("type", "interface") and self.accept("implements")
        if implements:
            self.names("&")
        has_directive = self.value == "@"
        group = self.directives()
        if extend:
            if self.extensions.setdefault(key, keyword) != keyword:
                raise ValueError(f"line {typename.line}: conflicting extensions of {key}")
        elif key in self.types:
            raise ValueError(f"line {typename.line}: duplicate type {key}")
        else:
            self.types[key] = (keyword, typename.line, group)
        if keyword == "scalar":
            return
        if keyword == "union":
            if self.accept("="):
                self.names("|")
            return
        if extend and (implements or has_directive) and self.value != "{":
            return
        self.take("{")
        if keyword == "input":
            self.arguments("}")
            return
        while True:
            self.description()
            field = self.name()
            if field.value in self.field_names[key]:
                raise ValueError(f"line {field.line}: duplicate field {key}.{field.value}")
            self.field_names[key].add(field.value)
            if keyword != "enum":
                if self.accept("("):
                    self.arguments()
                self.take(":")
                self.type_ref()
            tag = self.directives()
            if keyword == "type":
                self.fields.append((typename, field, tag or group))
            if self.accept("}"):
                break

    def parse(self):
        while self.value:
            if self.value == "{":
                self.skip_group()
                continue
            self.description()
            extend = bool(self.accept("extend"))
            keyword = self.name()
            word = keyword.value
            if word == "schema":
                self.schema_definition(extend)
            elif word in ("type", "interface", "scalar", "union", "enum", "input"):
                self.definition(word, extend)
            elif not extend and word == "directive":
                self.take("@")
                self.name()
                if self.accept("("):
                    self.arguments()
                self.accept("repeatable")
                self.take("on")
                self.names("|")
            elif not extend and (word in _DEFAULT or word == "fragment"):
                self.operation(word)
            else:
                raise ValueError(f"line {keyword.line}: unsupported definition {word}")

    def rows(self, file):
        self.parse()
        for name, keyword in self.extensions.items():
            if name not in self.types or self.types[name][0] != keyword:
                raise ValueError(f"missing or incompatible base definition for {name}")
        roots = dict(self.roots)
        if not self.schema:
            for kind, name in _DEFAULT.items():
                if name in self.types and self.types[name][0] == "type":
                    if kind in roots:
                        raise ValueError(f"extension redeclares implicit {kind} root")
                    roots[kind] = (name, self.types[name][1])
        by_name = {}
        for kind, (name, line) in roots.items():
            if name in by_name or name not in self.types or self.types[name][0] != "type":
                raise ValueError(f"line {line}: missing or ambiguous root object {name}")
            by_name[name] = (kind, line)
        rows = []
        for owner, field, tag in self.fields:
            if owner.value not in by_name:
                continue
            kind, line = by_name[owner.value]
            schema = {"file": file, "line": line}
            evidence = [{"kind": "schema", **schema}] if kind in self.roots else []
            evidence.append({"kind": "type", "file": file, "line": self.types[owner.value][1]})
            if owner.line != self.types[owner.value][1]:
                evidence.append({"kind": "extension", "file": file, "line": owner.line})
            evidence.append({"kind": "field", "file": file, "line": field.line})
            row = {"kind": kind, "name": field.value, "file": file, "line": field.line,
                   "origin": "sdl", "target": "", "role": "unresolved", "schema": schema, "evidence": evidence}
            category = tag or self.types[owner.value][2]
            if category and category != _AMBIGUOUS_GROUP:
                row["group"] = category[0]
                evidence.append({"kind": "group", "file": file, "line": category[1]})
            rows.append(row)
        return rows


def analyze(root: Path, path: str) -> list[dict]:
    """Read exactly one local contract from the snapshot, with no code lookup."""
    if not safe_name(path) or Path(path).suffix.lower() not in (".graphql", ".graphqls", ".gql"):
        raise ValueError("Expected a repository-relative GraphQL SDL file")
    source = root.resolve() / path
    if source.resolve() != source or not source.is_file() or source.stat().st_size > MAX_FILE:
        raise ValueError(f"Invalid GraphQL SDL file {path}")
    try:
        return _Parser(source.read_text(encoding="utf-8-sig")).rows(path)
    except (ValueError, RecursionError) as error:
        raise ValueError(f"Invalid GraphQL SDL {path}: {error}") from error
