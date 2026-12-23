"""Resolve explicit instantiations only against unshadowed Go declarations.

Go's grammar can represent the same function as a conversion, an indexed
expression or a call with type arguments, depending on its argument list.
"""
from syntax import field, first, text


def formals(decl):
    params = field(decl, 'type_parameters')
    if not params:
        return ()
    names = tuple(text(ident) for p in params.named_children for ident in p.children_by_field_name('name'))
    if names and len(names) == len(set(names)) and '_' not in names:
        return names


def local_type(typ):
    """A local named type with simple, explicit type arguments, in order."""
    if not typ or typ.has_error:
        return
    if typ.type == 'type_identifier':
        return text(typ), ()
    if typ.type != 'generic_type' or field(typ, 'type').type != 'type_identifier':
        return
    arguments = []
    for arg in field(typ, 'type_arguments').named_children:
        if 'comment' in arg.type:
            continue
        actual = [c for c in arg.named_children if 'comment' not in c.type]
        if arg.type != 'type_elem' or len(actual) != 1 or actual[0].type != 'type_identifier':
            return
        arguments.append(text(actual[0]))
    if arguments:
        return text(field(typ, 'type')), tuple(arguments)


def receiver_slots(uses, owner):
    """Go permits receiver type parameters to rename the declared slots."""
    if not owner:
        return {}
    spec = uses.go.specs.get(owner)
    names = formals(spec[0]) if spec and not spec[0].has_error else None
    if names == ():
        return {}
    if not names or owner != uses.owner or uses.fn.type != 'method_declaration':
        return
    receiver = first(field(uses.fn, 'receiver'), 'parameter_declaration')
    typ = field(receiver, 'type')
    if typ.type == 'pointer_type':
        typ = typ.named_children[-1]
    instance = local_type(typ)
    if not instance or instance[0] != owner[-1]:
        return
    args = instance[1]
    if len(args) == len(names) == len(set(args)) and '_' not in args:
        return dict(zip(names, args))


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
