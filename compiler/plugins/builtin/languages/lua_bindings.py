"""Lua require() returns a shared, mutable module object.

The local name can be replaced without changing that object. Assignments
to a member, or an object passed to code we cannot inspect, have wider
scope and must invalidate lookups through other names and other files.
"""

from collections import Counter, defaultdict
from syntax import field, first, text, walk


def single(n):
    items = [k for k in n.named_children if 'comment' not in k.type] if n else []
    if len(items) == 1:
        return items[0]


def require_binding(call):
    values = call.parent
    assign = values.parent
    if not assign or assign.type != 'assignment_statement' or single(values) != call:
        return
    local = assign.parent
    if local.type != 'variable_declaration' or local.parent.type != 'chunk':
        return
    name = single(first(assign, 'variable_list'))
    arg = single(field(call, 'arguments'))
    if not name or name.type != 'identifier' or not arg or arg.type != 'string':
        return
    value = text(field(arg, 'content'))
    if (
        value
        and text(arg) in ('"' + value + '"', "'" + value + "'")
        and all(p.isidentifier() for p in value.split('.'))
    ):
        return name, value


def check(units, defs):
    changed = defaultdict(set)
    for u in units:
        initial = set()
        for n in walk(u.root):
            if n.type == 'function_call' and text(field(n, 'name')) == 'require':
                if pair := require_binding(n):
                    initial.add(pair[0])
            if n.type == 'variable_declaration' and n.parent.type == 'chunk':
                assign = single(n)
                if assign and assign.type == 'assignment_statement':
                    name = single(first(assign, 'variable_list'))
                    value = single(first(assign, 'expression_list'))
                    if name and text(name) == u.table and value and value.type == 'table_constructor':
                        initial.add(name)
        counts = Counter(map(text, initial))
        for name in u.imports:
            if counts[name] != 1:
                u.g.problem(u.site(u.root), 'Ambiguous Lua module binding ' + name)
                u.unstable.add((name,))
        for n in walk(u.root):
            if n.type != 'identifier' or n in initial:
                continue
            name = text(n)
            if name not in u.imports:
                continue
            dest = u.imports[name]
            parent = n.parent
            if parent.type in ('dot_index_expression', 'bracket_index_expression', 'method_index_expression'):
                if field(parent, 'table') != n:
                    continue
                if parent.parent.type == 'function_declaration' and name == u.table:
                    continue
                if parent.parent.type not in ('variable_list', 'function_declaration'):
                    continue
                key = text(field(parent, 'field')) if parent.type == 'dot_index_expression' else ''
                dest += (key,) if key else ()
                if key and dest in defs and u.g.ids[defs[dest]]['kind'] == 'state':
                    continue
            elif parent.type == 'variable_list' or parent.type == 'parameters':
                u.unstable.add((name,))
                u.g.problem(u.site(n), 'Rebound Lua module ' + name)
                continue
            elif (
                name == u.table
                and parent.type == 'expression_list'
                and single(parent) == n
                and parent.parent.type == 'return_statement'
                and parent.parent.parent.type == 'chunk'
            ):
                continue
            changed[dest[:1]].add(dest[1:])
            u.g.problem(u.site(n), 'Escaped or modified Lua module ' + name)
    for u in units:
        for name, path in u.imports.items():
            for member in changed[path]:
                u.unstable.add((name,) + member)
