"""Choose calls from source only, independently of Invaria and reviewer labels."""
import ast
import json
import sys


def selected(node, parents):
    if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
        return False
    # Retain only the outermost call of a continuous chain. A call in an
    # argument is a separate site. Exclude factory and subscript receivers.
    parent = parents.get(node)
    outer = parents.get(parent)
    if isinstance(parent, ast.Attribute) and isinstance(outer, ast.Call) and outer.func is parent:
        return False
    receiver = node.func.value
    while isinstance(receiver, ast.Call) and isinstance(receiver.func, ast.Attribute):
        receiver = receiver.func.value
    if not isinstance(receiver, ast.Attribute) or receiver.attr != 'objects':
        return False
    while isinstance(receiver, ast.Attribute):
        receiver = receiver.value
    return isinstance(receiver, ast.Name)


def calls(file, text, prefixes=False):
    tree = ast.parse(text, filename=file)
    parents = {c: p for p in ast.walk(tree) for c in ast.iter_child_nodes(p)}
    lines = text.split('\n')

    def column(line, offset):
        prefix = lines[line - 1].encode()[:offset].decode()
        return len(prefix.encode('utf-16-le')) // 2 + 1

    def position(node):
        # In x.objects.filter(...).filter(...) both calls share their
        # start, end line and method name. Locate the outer member itself.
        member = node.func
        line = member.end_lineno
        start = column(line, member.end_col_offset) - len(member.attr.encode('utf-16-le')) // 2
        return dict(file=file, line=node.lineno, column=column(node.lineno, node.col_offset),
                    end=node.end_lineno, method=member.attr,
                    memberSite=dict(file=file, line=line, column=start, end=line))

    for node in ast.walk(tree):
        if not selected(node, parents):
            continue
        row = position(node)
        if prefixes:
            steps = []
            prefix = node.func.value
            while isinstance(prefix, ast.Call):
                steps.append(position(prefix))
                prefix = prefix.func.value
            row['prefixes'] = steps[::-1]
        yield row


if __name__ == '__main__':
    result = [site for file, text in json.load(sys.stdin).items()
              for site in calls(file, text, '--prefixes' in sys.argv)]
    json.dump(sorted(result, key=lambda r: (r['file'], r['line'], r['column'], r['end'], r['method'])), sys.stdout)
