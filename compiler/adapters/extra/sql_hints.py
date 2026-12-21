"""Literal arguments to unbound database clients. Only the SQLite linker
can confirm that a table is present. These never authorize an ownership edge.
"""

import json
from pathlib import Path

CHANNELS = {
    name: form
    for form, names in json.loads(Path(__file__).with_name('sql_channels.json').read_text()).items()
    for name in names
}


def hint(name, value):
    name = name.lower()
    if name in CHANNELS and value:
        return dict(form=CHANNELS[name], name=name, value=value)


def children(n):
    return [c for c in n.named_children if 'comment' not in c.type] if n else []


def string_arg(arguments):
    items = children(arguments)
    if not items:
        return
    n = items[0]
    if n.type in ('argument', 'value_argument'):
        nested = children(n)
        if len(nested) != 1:
            return
        n = nested[0]
    if n.type not in ('string', 'encapsed_string', 'string_literal', 'line_string_literal'):
        return
    raw = n.text.decode()
    if len(raw) < 2 or raw[0] not in ("'", '"') or raw[-1] != raw[0]:
        return
    # No decoding by evaluation. Complex escapes, interpolations and raw
    # strings need the matching language frontend for a runtime value.
    if '\\' in raw or '#{' in raw or '$' in raw or raw[0] in raw[1:-1]:
        return
    return raw[1:-1]


def operation(lang, n):
    from syntax import first, field

    args = field(n, 'arguments')
    if lang == 'ruby' and n.type == 'call' and field(n, 'receiver'):
        return field(n, 'method'), args
    if lang == 'php' and n.type in (
        'scoped_call_expression',
        'member_call_expression',
        'nullsafe_member_call_expression',
    ):
        return field(n, 'name'), args
    if lang == 'lua' and n.type == 'function_call':
        name = field(n, 'name')
        if name and name.type in ('method_index_expression', 'dot_index_expression'):
            return field(name, 'method') or field(name, 'field'), args
    if lang == 'csharp' and n.type == 'invocation_expression':
        f = field(n, 'function')
        if f and f.type == 'member_access_expression':
            return field(f, 'name'), args
    if lang == 'scala' and n.type == 'call_expression':
        f = field(n, 'function')
        if f and f.type == 'field_expression':
            return field(f, 'field'), args
    if lang == 'kotlin' and n.type == 'call_expression':
        members = children(first(n, 'navigation_expression'))
        if members:
            return members[-1], first(n, 'value_arguments')
    if lang == 'swift' and n.type == 'call_expression':
        f = first(n, 'navigation_expression')
        suffix = first(n, 'call_suffix')
        if f and suffix and (method := field(f, 'suffix')):
            return field(method, 'suffix'), first(suffix, 'value_arguments')
    if lang == 'dart' and n.type == 'selector' and (part := first(n, 'argument_part')):
        prev = n.prev_named_sibling
        if prev and (member := first(prev, 'unconditional_assignable_selector')):
            return first(member, 'identifier'), first(part, 'arguments')


def inspect_calls(unit):
    from syntax import text, walk

    for n in walk(unit.root):
        if n.type not in (
            'call',
            'scoped_call_expression',
            'member_call_expression',
            'nullsafe_member_call_expression',
            'function_call',
            'invocation_expression',
            'call_expression',
            'selector',
        ):
            continue
        call = operation(unit.lang, n)
        if not call:
            continue
        name, arguments = call
        if not (candidate := hint(text(name), string_arg(arguments))):
            continue
        unit.g.data.setdefault('queries', []).append(
            {**unit.site(n), 'from': unit.file + '#<module>', 'unbound': True, 'hint': candidate}
        )


def rust_argument(call, local):
    """Only the first argument of a method without a proven implementation."""
    from syntax import field, first, text

    method = field(call, 'function')
    if method and method.type == 'generic_function':
        method = field(method, 'function')
    if not method or method.type != 'field_expression':
        return
    name = text(field(method, 'field')).removeprefix('r#')
    if name.lower() not in CHANNELS:
        return
    args = children(field(call, 'arguments'))
    if not args:
        return
    value = args[0]
    for _ in range(16):
        if not value:
            break
        if value.type == 'identifier':
            row = local(text(value), value)
            if row:
                var = row[2]
                stmt = var.parent
                if (
                    stmt
                    and stmt.type == 'let_declaration'
                    and not first(stmt, 'mutable_specifier')
                    and field(stmt, 'pattern') == var
                    and not field(stmt, 'alternative')
                ):
                    value = field(stmt, 'value')
                    continue
        if value.type == 'raw_string_literal' and text(value).startswith('r'):
            # Tree-sitter strips neither the r# delimiter nor the closing #.
            raw = text(value)
            delimiter = raw.find('"')
            if delimiter > 0:
                return hint(name, raw[delimiter + 1 : -delimiter])
        if value.type == 'string_literal' and text(value).startswith('"'):
            try:
                return hint(name, json.loads(text(value)))
            except ValueError:
                return
        break
