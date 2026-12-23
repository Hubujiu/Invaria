"""Enumerate pinned Go, Java and C# declarations, without evaluating their bodies."""
from hashlib import sha256
from importlib import import_module
import json
from pathlib import Path
import sys


def parse(lang, file, data):
    lock = "compiler/plugins/builtin/languages/analysis.lock"
    repo = next(parent for parent in Path(__file__).resolve().parents if (parent / lock).is_file())
    key = sha256((repo / lock).read_bytes()).hexdigest()[:16]
    lib = repo / "node_modules" / (".analysis-" + sys.implementation.cache_tag + "-" + key)
    sys.path.insert(0, str(lib.resolve()))
    from tree_sitter import Language, Parser

    grammar = {"go": "go", "java": "java", "cs": "c_sharp"}[lang]
    module = import_module("tree_sitter_" + grammar)
    root = Parser(Language(module.language())).parse(data).root_node
    assert not root.has_error, file
    return root


def name_of(node):
    return node.child_by_field_name("name").text.decode()


def go_members(root, subjects):
    # Same receiver / single direct result rule as ../resources/enumerate.py,
    # with structural unwrapping for instantiated receiver and factory types.
    for node in root.named_children:
        if node.type not in ("method_declaration", "function_declaration"):
            continue
        name = name_of(node)
        if not name[0].isupper():
            continue
        receiver = node.child_by_field_name("receiver")
        if receiver:
            param = next(c for c in receiver.named_children if c.type == "parameter_declaration")
            owner = param.child_by_field_name("type")
        else:
            owner = node.child_by_field_name("result")
        if owner is None:
            continue
        if owner.type == "pointer_type":
            owner = next(c for c in owner.named_children if c.type != "comment")
        if owner.type == "generic_type":
            owner = owner.child_by_field_name("type")
        if owner.type == "type_identifier" and owner.text.decode() in subjects:
            yield node, owner.text.decode(), name, "method" if receiver else "factory"


def class_members(root, subjects):
    # Restrict recursion to namespace/class scopes. Local and anonymous types
    # inside a method body cannot introduce an entry for an enclosing class.
    def classes(body):
        for node in body.named_children:
            if node.type == "class_declaration":
                yield node
            if node.type in ("namespace_declaration", "class_declaration"):
                yield from classes(node.child_by_field_name("body"))

    seen = set()
    for cls in classes(root):
        owner = name_of(cls)
        if owner not in subjects:
            continue
        assert owner not in seen, owner
        seen.add(owner)
        for member in cls.child_by_field_name("body").named_children:
            if member.type not in ("method_declaration", "constructor_declaration", "property_declaration"):
                continue
            public = any(
                (c.type == "modifier" and c.text == b"public") or
                (c.type == "modifiers" and any(t.type == "public" for t in c.children))
                for c in member.named_children
            )
            if not public:
                continue
            name = name_of(member)
            if member.type == "property_declaration":
                accessors = member.child_by_field_name("accessors")
                assert accessors is not None, name
                for accessor in accessors.named_children:
                    if accessor.type != "accessor_declaration":
                        continue
                    if any(c.type == "modifier" for c in accessor.named_children):
                        continue  # C# only permits a more restrictive modifier here.
                    role = {"get": "getter", "set": "setter", "init": "setter"}[name_of(accessor)]
                    yield accessor, owner, name, role
            else:
                role = "constructor" if member.type == "constructor_declaration" else "method"
                yield member, owner, name, role


def entries(lang, file, text, subjects):
    data = text.encode()
    lines = data.split(b"\n")

    def column(point):
        chars = lines[point.row][:point.column].decode()
        return 1 + len(chars.encode("utf-16-le")) // 2

    root = parse(lang, file, data)
    members = go_members if lang == "go" else class_members
    for node, owner, name, role in sorted(members(root, subjects), key=lambda item: item[0].start_byte):
        yield dict(file=file, owner=owner, name=name, role=role,
                   line=node.start_point.row + 1, column=column(node.start_point),
                   end=node.end_point.row + 1, endColumn=column(node.end_point))


if __name__ == "__main__":
    print(json.dumps(list(entries(**json.load(sys.stdin)))))
