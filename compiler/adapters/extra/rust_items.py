"""A closed subset of items that rust-analyzer can introduce at module scope."""

from rust_names import uses
from syntax import field, first, text, walk


ITEMS = frozenset(
    'function_item impl_item static_item mod_item const_item use_declaration macro_definition '
    'struct_item attribute_item foreign_mod_item trait_item type_item enum_item union_item '
    'inner_attribute_item extern_crate_declaration associated_type'.split()
)


def members(n):
    return [child for child in n.named_children if 'comment' not in child.type]


def signature(n, method):
    if first(n, 'type_parameters', 'function_modifiers', 'where_clause'):
        return
    params = field(n, 'parameters')
    if not params or not field(n, 'name'):
        return
    args = members(params)
    if method:
        if not args or args[0].type != 'self_parameter' or ''.join(text(args[0]).split()) != '&self':
            return
        args = args[1:]
    if any(
        p.type != 'parameter' or not field(p, 'pattern') or field(p, 'pattern').type != 'identifier'
        for p in args
    ):
        return
    return (tuple(text(field(p, 'type')) for p in args), text(field(n, 'return_type')))


def local_types(root):
    """Never take type identity from another expansion, a path guess or a Cargo dependency."""
    structs, traits, seen = set(), {}, set()
    reserved = {'Box', 'std', 'Self'}
    for n in root.named_children:
        if n.type == 'use_declaration' and field(n, 'argument'):
            reserved.update(key.removeprefix('r#') for _, key in uses(field(n, 'argument')))
        if n.type == 'impl_item':
            reserved.add(text(field(n, 'type')).removeprefix('r#'))
        if field(n, 'name'):
            reserved.add(text(field(n, 'name')).removeprefix('r#'))
        if n.type not in ('struct_item', 'trait_item', 'type_item', 'enum_item', 'union_item'):
            continue
        name = text(field(n, 'name'))
        if name in seen:
            structs.discard(name)
            traits.pop(name, None)
            continue
        seen.add(name)
        if first(n, 'type_parameters', 'where_clause', 'trait_bounds', 'unsafe'):
            continue
        if n.type == 'struct_item':
            structs.add(name)
        if n.type == 'trait_item' and field(n, 'body'):
            entries = members(field(n, 'body'))
            if not 1 <= len(entries) <= 64 or any(f.type != 'function_signature_item' for f in entries):
                continue
            contract = {text(field(f, 'name')): signature(f, True) for f in entries}
            if len(contract) == len(entries) and None not in contract.values():
                traits[name] = contract
    return structs, traits, reserved


def generated_items(parser, output, scope):
    """Accept the whole expansion or none of it. Re-parse the combined file afterwards."""
    tree = parser.parse(bytes(output))
    items = members(tree.root_node)
    if tree.root_node.has_error or not 1 <= len(items) <= 64:
        return False
    structs, traits, reserved = scope
    # Unit structs introduce both type and value names. Only accept one
    # plain impl per new receiver in the very same expansion. A tuple,
    # initializer, attribute or preexisting binding needs separate analysis.
    introduced = set()
    free = set()
    for item in items:
        name = text(field(item, 'name')).removeprefix('r#')
        if item.type == 'function_item':
            free.add(name)
        elif item.type == 'struct_item':
            fields = members(item)
            if fields and fields[0].type == 'visibility_modifier' and text(fields[0]) == 'pub':
                fields = fields[1:]
            if len(fields) != 1 or fields[0].type != 'type_identifier' or text(fields[0]) != name:
                return False
            if not name or name in introduced or name in reserved or '*' in reserved:
                return False
            introduced.add(name)
    if introduced & free:
        return False
    implemented = set()
    names = set()
    for item in items:
        owner = ''
        contract = None
        if item.type == 'function_item':
            functions = [item]
        elif item.type == 'struct_item':
            continue
        elif item.type == 'impl_item':
            owner = text(field(item, 'type'))
            body = field(item, 'body')
            if (
                not body
                or (owner not in structs and owner not in introduced)
                or any(c.type in ('unsafe', '!', 'default') for c in item.children)
            ):
                return False
            if owner in introduced:
                if owner in implemented:
                    return False
                implemented.add(owner)
            if first(item, 'type_parameters', 'where_clause'):
                return False
            if trait := field(item, 'trait'):
                contract = traits.get(text(trait))
                if not contract:
                    return False
            functions = members(body)
        else:
            return False
        if not functions or len(functions) + len(names) > 64:
            return False
        actual = {}
        for f in functions:
            name = text(field(f, 'name'))
            if f.type != 'function_item' or not name or (owner, name) in names:
                return False
            sig = signature(f, bool(owner))
            if sig is None or any(k != f and k.type in ITEMS for k in walk(f)):
                return False
            if contract and first(f, 'visibility_modifier'):
                return False
            actual[name] = sig
            names.add((owner, name))
        if contract and actual != contract:
            return False
    if introduced != implemented:
        return False
    return (introduced, free)


def at_module(n, root):
    # An inner expansion in a body has its own edit and does not acquire
    # permission to create items from the valid surrounding impl.
    if n.parent == root:
        return n.type in ('function_item', 'impl_item', 'struct_item')
    parent = n.parent
    return (
        n.type == 'function_item'
        and parent.type == 'declaration_list'
        and parent.parent.type == 'impl_item'
        and parent.parent.parent == root
    )
