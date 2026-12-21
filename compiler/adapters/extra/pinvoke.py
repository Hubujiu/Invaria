"""Restricted Linux P/Invoke for an explicit C ABI domain, without loading an assembly."""
from dataclasses import dataclass
import re
from syntax import field, first, text, walk

NAMESPACE = 'System.Runtime.InteropServices'
TYPES = {'byte':'u8', 'sbyte':'i8', 'short':'i16', 'ushort':'u16', 'int':'i32', 'uint':'u32',
         'long':'i64', 'ulong':'u64', 'float':'f32', 'double':'f64'}
ATTRIBUTES = {'DllImport', 'DllImportAttribute', 'LibraryImport', 'LibraryImportAttribute'}
RESERVED = ATTRIBUTES | {'CallingConvention', 'System'}


def shadowed(roots):
    for root in roots.values():
        for node in walk(root):
            if node.type in ('class_declaration', 'struct_declaration', 'enum_declaration',
                             'using_directive', 'delegate_declaration', 'record_declaration'):
                if text(field(node, 'name')) in RESERVED:
                    return True
    return False


def candidate(node):
    if any(k.type == 'modifier' and text(k) == 'extern' for k in node.named_children):
        return True
    return any(text(field(a, 'name')).split('.')[-1] in ATTRIBUTES
               for group in node.named_children if group.type == 'attribute_list'
               for a in group.named_children if a.type == 'attribute')


def literal(node, shape):
    if node.type == 'string_literal' and re.fullmatch(shape, text(node)[1:-1]):
        return text(node)[1:-1]


@dataclass(frozen=True)
class ForeignMethod:
    library: str
    name: str
    signature: str
    arity: int

    def invoke(self, unit, caller, node):
        # Unqualified and qualified calls share the same checked argument list.
        fn = node
        while fn.parent and fn.parent.type == 'member_access_expression' and field(fn.parent, 'name') == fn:
            fn = fn.parent
        call = fn.parent
        args = field(call, 'arguments') if call and call.type == 'invocation_expression' else None
        values = [a for a in args.named_children if a.type == 'argument'] if args else []
        if (not args or field(call, 'function') != fn or self.arity != len(values)
                or any(c.type in ('ref', 'out', 'in') for v in values for c in v.children)):
            unit.g.problem(unit.site(node), 'Indirect or incompatible P/Invoke call ' + self.name)
            return
        unit.g.ref(unit.site(fn, call), caller, dict(abi='C', name=self.name,
                   signature=self.signature, library=self.library), 'call', resolution='pinvoke')


def declaration(node, shadow):
    """Explicit, unambiguous DllImport only. No custom marshaling or platform defaults."""
    modifiers = {text(k) for k in node.named_children if k.type == 'modifier'}
    if (shadow or not {'static','extern'} <= modifiers or field(node, 'body')
            or first(node, 'type_parameter_list')):
        return
    groups = [k for k in node.named_children if k.type == 'attribute_list']
    if len(groups) != 1 or len(groups[0].named_children) != 1:
        return
    attr = groups[0].named_children[0]
    if attr.type != 'attribute':
        return
    imports = False
    scope = node
    while scope:
        if any(k.type == 'using_directive' and not field(k, 'name') and k.named_children
               and text(k.named_children[-1]) == NAMESPACE for k in scope.named_children):
            imports = True
        scope = scope.parent

    def qualified(value, name):
        return ((imports and value == name) or value in
                (NAMESPACE + '.' + name, 'global::' + NAMESPACE + '.' + name))

    label = text(field(attr, 'name')).removesuffix('Attribute')
    args = first(attr,'attribute_argument_list')
    if not qualified(label, 'DllImport') or not args:
        return
    items = [v for v in args.named_children if v.type == 'attribute_argument']
    if not items or field(items[0], 'name') or len(items[0].named_children) != 1:
        return
    library = literal(items[0].named_children[0], r'(?:\./)?[\w-]+\.so(?:\.\d+)*')
    if not library:
        return
    options = {}
    for opt in items[1:]:
        name = text(field(opt, 'name'))
        if name in options or name not in ('ExactSpelling', 'EntryPoint', 'CallingConvention'):
            return
        if not any(k.type == '=' for k in opt.children):
            return
        options[name] = opt.named_children[-1]
    if (text(options.get('ExactSpelling')) != 'true' or
            not qualified(text(options.get('CallingConvention')), 'CallingConvention.Cdecl')):
        return
    name = text(field(node,'name'))
    if 'EntryPoint' in options:
        name = literal(options['EntryPoint'], r'[A-Za-z_]\w*')
    params = field(node, 'parameters')
    result = {**TYPES, 'void':'void'}.get(text(field(node,'returns')))
    if not result or not params or not name or not name.isidentifier():
        return
    types = []
    for parameter in params.named_children:
        if parameter.type == 'comment':
            continue
        shape = TYPES.get(text(field(parameter, 'type')))
        if (not shape or parameter.type != 'parameter' or
                any(c.type not in ('predefined_type', 'identifier', 'comment') for c in parameter.named_children)):
            return
        types.append(shape)
    return ForeignMethod(library.removeprefix('./'), name, result+'('+','.join(types)+')', len(types))
