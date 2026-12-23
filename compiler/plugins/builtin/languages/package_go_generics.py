"""Resolve explicit instantiations only against unshadowed Go declarations.

Go's grammar can represent the same function as a conversion, an indexed
expression or a call with type arguments, depending on its argument list.
"""
from syntax import field, text


def declaration(fn):
    types = field(fn, 'type_parameters')
    if not types or fn.type != 'function_declaration':
        return
    count = sum(len(p.children_by_field_name('name')) for p in types.named_children)
    minimum, spread = 0, False
    for p in field(fn, 'parameters').named_children:
        if p.type == 'variadic_parameter_declaration':
            spread = True
        elif p.type == 'parameter_declaration':
            minimum += max(1, len(p.children_by_field_name('name')))
    return count, minimum, spread


def parts(n):
    if n.type == 'type_conversion_expression':
        form = field(n, 'type')
        while form and form.type == 'parenthesized_type':
            form = form.named_children[0]
        if not form or form.type != 'generic_type':
            return
        base, types = field(form, 'type'), field(form, 'type_arguments')
    else:
        form = field(n, 'function') if n.type == 'call_expression' else n
        while form and form.type == 'parenthesized_expression':
            form = form.named_children[0]
        if not form:
            return
        if types := field(n, 'type_arguments'):
            base = form
        elif form.type == 'index_expression':
            return field(form, 'operand'), [field(form, 'index')]
        elif form.type == 'type_instantiation_expression':
            base = field(form, 'type')
            return base, [a for a in form.named_children if a != base and 'comment' not in a.type]
        else:
            return
    if types:
        return base, [a for a in types.named_children if a.type == 'type_elem']


def actuals(n):
    if n.type == 'type_conversion_expression':
        return [field(n, 'operand')]
    return [a for a in field(n, 'arguments').named_children if 'comment' not in a.type]


def target(uses, n):
    if not uses.go.generics or not (selected := parts(n)):
        return
    base, types = selected
    if not base or not types:
        return
    if base.type in ('selector_expression', 'qualified_type'):
        root = text(field(base, 'package') or field(base, 'operand'))
        if root not in uses.imports:
            return
        name = root + '.' + text(field(base, 'name') or field(base, 'field'))
    elif base.type in ('identifier', 'type_identifier'):
        name = root = text(base)
        if root in uses.imports or (*uses.package, root) in uses.go.specs:
            return
    else:
        return
    if root in uses.hidden or uses.local(root, n):
        return
    raw = uses.binding(name)
    if not raw or not raw.get('static') or raw['target'] not in uses.go.generics:
        return
    count, minimum, variadic = uses.go.generics[raw['target']]
    if len(types) > count:
        return
    for arg in types:
        # A single subscript may still be a value, including a local index
        # variable shadowing a type. Reject such ambiguous applications.
        if not arg:
            return
        typ = arg.named_children[0] if arg.type == 'type_elem' and arg.named_child_count else arg
        if typ.type in ('identifier', 'type_identifier'):
            if uses.local(text(typ), n) or uses.binding(text(typ)):
                return
        elif typ.type == 'selector_expression':
            pkg = text(field(typ, 'operand'))
            if pkg not in uses.imports or uses.local(pkg, n):
                return
        elif arg.type != 'type_elem' and not typ.type.endswith('_type'):
            return
    if n.type in ('type_conversion_expression', 'call_expression'):
        args = actuals(n)
        if len(args) < minimum or not variadic and len(args) != minimum or \
                args and args[-1].type == 'variadic_argument' and (not variadic or len(args) != minimum + 1):
            return
    return raw['target']
