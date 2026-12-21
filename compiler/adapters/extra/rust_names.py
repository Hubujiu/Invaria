"""Static Rust use paths, shared by value and macro resolution."""

from syntax import field, text


def parts(n):
    if not n:
        return ()
    if n.type in ('scoped_identifier', 'scoped_type_identifier'):
        return parts(field(n, 'path')) + parts(field(n, 'name'))
    return (text(n).removeprefix('r#'),)


def uses(n, prefix=()):
    if n.type == 'scoped_use_list':
        yield from uses(field(n, 'list'), prefix + parts(field(n, 'path')))
    elif n.type == 'use_list':
        for child in n.named_children:
            if 'comment' not in child.type:
                yield from uses(child, prefix)
    elif n.type == 'use_as_clause':
        yield prefix + parts(field(n, 'path')), text(field(n, 'alias'))
    elif n.type == 'use_wildcard':
        yield prefix + parts(n.named_children[0] if n.named_child_count else None), '*'
    else:
        path = prefix + parts(n)
        yield path, path[-1]


def external_names(root, crate):
    """File-scope explicit crate imports. Never identify a library by its short type name."""
    from syntax import walk
    aliases, blocked = {crate: ()}, set()
    items = []
    for node in walk(root):
        if node.type in ('struct_item', 'type_item', 'mod_item', 'enum_item', 'trait_item', 'type_parameter'):
            blocked.add(text(field(node, 'name')))
        elif node.type == 'extern_crate_declaration':
            name = text(field(node, 'name'))
            key = text(field(node, 'alias')) or name
            if name == crate and node.parent == root:
                aliases[key] = ()
            else:
                blocked.add(key)
        elif node.type == 'use_declaration' and field(node, 'argument'):
            for path, key in uses(field(node, 'argument')):
                if key == '*':
                    return {}
                if node.parent != root or not path:
                    blocked.add(key)
                else:
                    items.append((path, key))
    # A top-level module or import named like the crate wins over guessing
    # at an external dependency. Scoped imports are reviewed by rust.py.
    for path, key in items:
        if path[0] not in aliases or path[0] in blocked:
            blocked.add(key)
            continue
        target = aliases[path[0]] + path[1:]
        if aliases.get(key, target) != target:
            blocked.add(key)
        aliases[key] = target
    if crate in blocked:
        return {}
    return {k: v for k, v in aliases.items() if k not in blocked}


def param_macros(aliases):
    keys = {}
    for key, suffix in aliases.items():
        if not suffix:
            for name in ('params', 'named_params'):
                keys[key + '::' + name] = name
        elif suffix in (('params',), ('named_params',)):
            keys[key] = suffix[0]
    return keys


def driver_imports(roots):
    from syntax import walk
    files = {file: root for file, root in roots.items() if b'rusqlite' in root.text}
    if any(n.type == 'mod_item' and text(field(n, 'name')) == 'rusqlite'
           for root in files.values() for n in walk(root)):
        return {}
    return {f: external_names(root, 'rusqlite') for f, root in files.items()}
