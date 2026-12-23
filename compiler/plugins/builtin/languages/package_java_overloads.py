"""Open Java call candidates from arity and disjoint argument shapes."""
from typing import NamedTuple

from package_flow import unwrap
from package_go import arguments
from package_java import FILE, ITERABLE, LANG_TYPES
from package_types import JAVA_COLLECTIONS, java_name, type_parameters
from syntax import field, first, text


ITERABLE_TYPES = {name for name, family in JAVA_COLLECTIONS.items() if family != 'map'} | {
    ITERABLE, 'java.nio.file.Path'}
STRING, OBJECT = 'java.lang.String', 'java.lang.Object'
SCALARS = {'java.lang.'+name for name in LANG_TYPES} | {FILE}


class Declarations:
    def __init__(self, functions, types):
        self.functions = functions
        self.members = {fn: target for target, (fn, _, _) in functions.items()}
        self.params = {target: [p for p in field(fn, 'parameters').named_children if 'comment' not in p.type]
                       for fn, target in self.members.items()}
        # Abstract and native methods participate in overload selection but
        # cannot be emitted as executable bodies or silently discarded.
        self.incomplete = {owner + '.' + text(field(fn, 'name'))
                           for owner, declarations in types.items() for _, _, _, body, _ in declarations if body
                           for fn in body.named_children if fn.type == 'method_declaration' and not field(fn, 'body')}


class Shape(NamedTuple):
    kind: str
    element: str | None = None


def parameter_type(p):
    if p.type == 'spread_parameter':
        return next((t for t in p.named_children if t.type not in ('modifiers', 'variable_declarator')
                     and 'comment' not in t.type), None)
    return field(p, 'type')


def element_type(typ):
    group = first(typ, 'type_arguments')
    args = [a for a in group.named_children if 'comment' not in a.type] if group else []
    if len(args) == 1:
        return args[0]


def scalar(typ, imports, hidden):
    if typ:
        name = java_name(typ, imports, hidden)
        if name in SCALARS or typ.type in ('integral_type', 'floating_point_type', 'boolean_type'):
            return name


def argument_shape(scope, expr, depth=0):
    """The declared type controls overload selection, including inside a
    variadic method where the last parameter has array type.
    """
    n = unwrap(expr)
    if not n or depth > 8:
        return
    uses = scope.uses
    imports, hidden = scope.index.type_imports[uses.file], uses.hidden
    if n.type == 'string_literal':
        return Shape(STRING)
    if n.type == 'decimal_integer_literal':
        return Shape('long' if text(n).lower().endswith('l') else 'int')
    if n.type == 'method_invocation':
        obj = unwrap(field(n, 'object'))
        if not obj or uses.bound_root(obj, n):
            return
        owner = java_name(obj, imports, hidden)
        method = text(field(n, 'name'))
        if owner in ('java.util.List', 'java.util.Set') and method in ('of', 'copyOf') or \
                owner == 'java.util.Arrays' and method == 'asList':
            items = arguments(n)
            if len(items) == 1 and not field(n, 'type_arguments'):
                source = argument_shape(scope, items[0], depth+1)
                if source and (method == 'copyOf' and source.kind == 'iterable' or
                               method != 'copyOf' and source.kind == 'array'):
                    return Shape('iterable', source.element)
            return Shape('iterable')
        return
    if n.type in ('object_creation_expression', 'cast_expression', 'array_creation_expression'):
        typ = field(n, 'type')
        if n.type == 'array_creation_expression':
            return Shape('array', scalar(typ, imports, hidden))
    else:
        if n.type == 'identifier' and (row := uses.local(text(n), n)):
            decl = scope.locals.get((None if row.offset else row.block, row.offset, text(n)))
            if not decl or decl.type == 'assignment_expression':
                return
        else:
            owner, decl = scope.member(n)
            if not decl:
                return
            hidden = scope.index.hidden.get(owner, set())
        typ = parameter_type(decl.parent if decl.type == 'variable_declarator' else decl)
        if decl.type == 'spread_parameter' or field(decl, 'dimensions'):
            return Shape('array', scalar(typ, imports, hidden))
        if text(typ) == 'var':
            return argument_shape(scope, field(decl, 'value'), depth+1)
    if not typ:
        return
    if typ.type == 'array_type':
        return Shape('array', scalar(field(typ, 'element'), imports, hidden))
    head = typ.named_children[0] if typ.type == 'generic_type' else typ
    if uses.local(text(head).partition('.')[0], typ):
        return
    if java_name(typ, imports, hidden) in ITERABLE_TYPES:
        return Shape('iterable', scalar(element_type(typ), imports, hidden))
    if name := scalar(typ, imports, hidden):
        return Shape(name)
    # Only direct, visible interface declarations provide this protocol.
    # Read their imports at the declaration, not the instantiation site.
    if name := scope.declared_type(typ):
        file, _, _, body, _ = scope.index.types[name][0]
        interfaces = field(body.parent, 'interfaces') if body else None
        group = interfaces and first(interfaces, 'type_list')
        imports, hidden = scope.index.type_imports[file], scope.index.hidden.get(name, set())
        for base in group.named_children if group else ():
            if java_name(base, imports, hidden) == ITERABLE:
                return Shape('iterable', scalar(element_type(base), imports, hidden))


def unbounded(fn, typ):
    params = field(fn, 'type_parameters')
    return bool(params and typ and typ.type == 'type_identifier' and any(
        p.type == 'type_parameter' and text(first(p, 'type_identifier')) == text(typ) and not first(p, 'type_bound')
        for p in params.named_children))


def accepts_iterable(fn, typ, imports, hidden, shape):
    """Return None for a constraint that would require type inference."""
    if not first(typ, 'type_arguments'):
        return True
    arg = element_type(typ)
    if not arg:
        return
    if arg.type == 'wildcard':
        if not arg.named_child_count:
            return True
        if not any(c.type == 'extends' for c in arg.children) or arg.named_child_count != 1:
            return
        arg = arg.named_children[0]
        if not unbounded(fn, arg):
            return
    if unbounded(fn, arg):
        return True
    if shape.element and (expected := scalar(arg, imports, hidden)):
        return shape.element == expected


def context(scope, target):
    fn, (_, owner), _ = scope.index.declarations.functions[target]
    imports = scope.index.type_imports[scope.uses.g.ids[target]['file']]
    return fn, imports, scope.index.hidden.get(owner, set()) | type_parameters(fn)


def accepts_spread(scope, target, params, args):
    # An unbounded formal accepts either an existing array or a freshly
    # packed tail. Rule out clearly incompatible elements of a concrete tail.
    fn, imports, hidden = context(scope, target)
    typ = parameter_type(params[-1])
    expected = scalar(typ, imports, hidden)
    if expected == OBJECT or unbounded(fn, typ):
        return True
    if not expected:
        return None
    for arg in args[len(params)-1:]:
        shape = argument_shape(scope, arg)
        if not shape:
            return None
        actual = shape.element if shape.kind == 'array' and len(args) == len(params) else shape.kind
        if actual != expected:
            if expected == STRING and actual:
                return False
            return None
    return True


def select(scope, n, members):
    """Return one source declaration, never an overload ranking or static link."""
    if not members or n.has_error:
        return
    declarations = scope.index.declarations
    args = arguments(n)
    fixed, variable = [], []
    for target in members:
        if target not in declarations.functions:
            return
        fn = declarations.functions[target][0]
        params = declarations.params[target]
        if fn.has_error or any(p.type not in ('formal_parameter', 'spread_parameter') for p in params):
            return
        if params and params[-1].type == 'spread_parameter':
            if len(args) >= len(params)-1:
                variable.append((target, params))
        elif len(args) == len(params):
            fixed.append((target, params))
    if not variable and len(fixed) == 1:
        return fixed[0][0]
    if len(variable) != 1 or len(fixed) > 1:
        return
    spread, tail = variable[0]
    compatible = accepts_spread(scope, spread, tail, args)
    if not fixed:
        return spread if compatible is not False else None
    target, params = fixed[0]
    fn, imports, hidden = context(scope, target)
    if len(args) != len(tail):
        # The varargs declaration cannot accept a pre-existing array here.
        # A fixed signature with exact argument types precedes packing.
        for arg, param in zip(args, params):
            shape = argument_shape(scope, arg)
            if field(param, 'dimensions') or not shape or scalar(parameter_type(param), imports, hidden) != shape.kind:
                return
        return target
    # Distinguish an Iterable from a variadic array in the fixed-arity
    # phase. Leave numeric conversions, null and unknown shapes open.
    if len(args) != 1:
        return
    typ = parameter_type(params[0])
    if not typ or field(params[0], 'dimensions') or java_name(typ, imports, hidden) != ITERABLE:
        return
    shape = argument_shape(scope, args[0])
    if not shape:
        return
    if shape.kind == 'iterable':
        match = accepts_iterable(fn, typ, imports, hidden, shape)
        if match is not False:
            return target if match else None
    if compatible:
        return spread
