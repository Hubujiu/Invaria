"""Read source text as data. Enumerate public members without inferring effects."""
import ast
from hashlib import sha256
import json
from pathlib import Path
import sys


def entries(lang, file, text, subjects):
    lines = text.encode().split(b"\n")

    def column(line, byte):
        return 1 + len(lines[line - 1][:byte].decode().encode("utf-16-le")) // 2

    def entry(owner, name, role, line, start, end, stop):
        return dict(file=file, owner=owner, name=name, role=role,
                    line=line, column=column(line, start), end=end, endColumn=column(end, stop))

    if lang == "py":
        for cls in ast.parse(text, filename=file).body:
            if not isinstance(cls, ast.ClassDef) or cls.name not in subjects:
                continue
            for member in cls.body:
                if not isinstance(member, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    continue
                name = member.name
                if name.startswith("_") and not (name.startswith("__") and name.endswith("__")):
                    continue
                role = "constructor" if name == "__init__" else "method"
                if any(isinstance(d, ast.Name) and d.id == "property" for d in member.decorator_list):
                    role = "getter"
                yield entry(cls.name, name, role, member.lineno, member.col_offset,
                            member.end_lineno, member.end_col_offset)
        return

    assert lang == "go"
    lock = "compiler/plugins/builtin/languages/analysis.lock"
    repo = next(parent for parent in Path(__file__).resolve().parents if (parent / lock).is_file())
    key = sha256((repo / lock).read_bytes()).hexdigest()[:16]
    lib = repo / "node_modules" / (".analysis-" + sys.implementation.cache_tag + "-" + key)
    sys.path.insert(0, str(lib.resolve()))
    from tree_sitter import Language, Parser
    import tree_sitter_go

    root = Parser(Language(tree_sitter_go.language())).parse(text.encode()).root_node
    assert not root.has_error, file
    for node in root.named_children:
        if node.type not in ("method_declaration", "function_declaration"):
            continue
        name = node.child_by_field_name("name").text.decode()
        if not name[0].isupper():
            continue
        receiver = node.child_by_field_name("receiver")
        if receiver:
            param = next(child for child in receiver.named_children if child.type == "parameter_declaration")
            owner = param.child_by_field_name("type")
        else:
            owner = node.child_by_field_name("result")
        if owner is None:
            continue
        owner = owner.text.decode().removeprefix("*")
        if owner not in subjects:
            continue
        yield entry(owner, name, "method" if receiver else "factory",
                    1 + node.start_point.row, node.start_point.column,
                    1 + node.end_point.row, node.end_point.column)


if __name__ == "__main__":
    print(json.dumps(list(entries(**json.load(sys.stdin)))))
