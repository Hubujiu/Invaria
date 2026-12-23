"""Independent syntax for local named formal / actual callback candidates."""
import ast
from hashlib import sha256
import json
from pathlib import Path
import sys

def collect(lang, file, text):
    lines = text.encode().split(b"\n")
    def col(line, byte):
        return 1 + len(lines[line - 1][:byte].decode().encode("utf-16-le")) // 2

    defs, calls = [], []
    if lang == "py":
        module = ast.parse(text, filename=file)
        for item in module.body:
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                args = item.args.posonlyargs + item.args.args
                defs.append(dict(file=file, line=item.lineno, end=item.end_lineno,
                                 name=item.name, params=[a.arg for a in args]))
        for node in ast.walk(module):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                calls.append(dict(file=file, line=node.lineno, column=col(node.lineno, node.col_offset),
                                  end=node.end_lineno, endColumn=col(node.end_lineno, node.end_col_offset),
                                  callee=node.func.id, args=[getattr(a, "id", None) for a in node.args]))
        return dict(defs=defs, calls=calls)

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
    stack = [root]
    while stack:
        n = stack.pop()
        stack.extend(reversed(n.named_children))
        if n.type == "function_declaration":
            params = [a.text.decode() for arg in n.child_by_field_name("parameters").named_children
                      for a in arg.children_by_field_name("name")]
            defs.append(dict(file=file, line=1+n.start_point.row, end=1+n.end_point.row,
                             name=n.child_by_field_name("name").text.decode(), params=params))
        if n.type != "call_expression":
            continue
        fn = n.child_by_field_name("function")
        if fn.type != "identifier":
            continue
        args = []
        for arg in n.child_by_field_name("arguments").named_children:
            if arg.type == "comment":
                continue
            if arg.type == "type_instantiation_expression":
                arg = arg.child_by_field_name("type")
            args.append(arg.text.decode() if arg.type in {"identifier","type_identifier"} else None)
        line, end = 1+n.start_point.row, 1+n.end_point.row
        calls.append(dict(file=file, line=line, column=col(line, n.start_point.column),
                          end=end, endColumn=col(end, n.end_point.column), callee=fn.text.decode(), args=args))
    return dict(defs=defs, calls=calls)


if __name__ == "__main__":
    print(json.dumps(collect(**json.load(sys.stdin))))
