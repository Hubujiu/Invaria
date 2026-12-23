"""Independent invocation census. Read JSON source text only."""
import ast
from hashlib import sha256
import json
from pathlib import Path
import sys


def invocations(lang, file, text, routes=False):
    lines = text.encode("utf-8").split(b"\n")

    def column(line, offset):
        return 1 + len(lines[line - 1][:offset].decode().encode("utf-16-le")) // 2

    def site(line, start, end, stop, mark, token, callee):
        return dict(file=file, line=line, column=column(line, start), end=end,
                    endColumn=column(end, stop), calleeLine=mark,
                    calleeColumn=column(mark, token), callee=callee)

    if lang == "py":
        module = ast.parse(text, filename=file)
        decorators = {dec:fn for fn in ast.walk(module)
                      if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef))
                      for dec in fn.decorator_list} if routes else {}
        for call in ast.walk(module):
            if not isinstance(call, ast.Call):
                continue
            fn = call.func
            line, token = fn.lineno, fn.col_offset
            if isinstance(fn, ast.Attribute):
                line = fn.end_lineno
                token = fn.end_col_offset - len(fn.attr.encode("utf-8"))
            row = site(call.lineno, call.col_offset, call.end_lineno, call.end_col_offset,
                       line, token, ast.get_source_segment(text, fn))
            if routes:
                if call not in decorators or not isinstance(fn, ast.Attribute) or fn.attr.lower() != "route":
                    continue
                if not call.args or not isinstance(call.args[0], ast.Constant) or not isinstance(call.args[0].value, str):
                    continue
                row.update(path=call.args[0].value, callback=decorators[call].name)
            yield row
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
    stack = [root]
    while stack:
        node = stack.pop()
        stack.extend(reversed(node.named_children))
        # The grammar parses f[i](x) as a generic type conversion. Keep both
        # forms and disambiguate against the surrounding declaration later.
        if node.type == "call_expression":
            fn = node.child_by_field_name("function")
        elif not routes and node.type == "type_conversion_expression":
            fn = node.child_by_field_name("type")
        else:
            continue
        mark = fn.child_by_field_name("field") or fn
        row = site(1 + node.start_point.row, node.start_point.column, 1 + node.end_point.row,
                   node.end_point.column, 1 + mark.start_point.row, mark.start_point.column, fn.text.decode())
        if routes:
            if fn.type != "selector_expression" or mark.text.lower() not in {b"get", b"post", b"put", b"patch", b"delete", b"all"}:
                continue
            args = [a for a in node.child_by_field_name("arguments").named_children if a.type != "comment"]
            if len(args) != 2 or args[0].type != "interpreted_string_literal":
                continue
            base = args[1]
            while base.type == "selector_expression":
                base = base.child_by_field_name("operand")
            if base.type != "identifier":
                continue
            row.update(path=json.loads(args[0].text), callback=args[1].text.decode())
        yield row


if __name__ == "__main__":
    print(json.dumps(list(invocations(**json.load(sys.stdin)))))
