"""Static Rust use paths, shared by value and macro resolution."""

from syntax import field, text


def ident(node):
    # Raw and plain spellings occupy the same lexical namespace.
    return text(node).removeprefix('r#')


def parts(n):
    if not n:
        return ()
    if n.type in ('scoped_identifier', 'scoped_type_identifier'):
        return parts(field(n, 'path')) + parts(field(n, 'name'))
    return (ident(n),)


def uses(n, prefix=()):
    if n.type == 'scoped_use_list':
        yield from uses(field(n, 'list'), prefix + parts(field(n, 'path')))
    elif n.type == 'use_list':
        for child in n.named_children:
            if 'comment' not in child.type:
                yield from uses(child, prefix)
    elif n.type == 'use_as_clause':
        yield prefix + parts(field(n, 'path')), ident(field(n, 'alias'))
    elif n.type == 'use_wildcard':
        yield prefix + parts(n.named_children[0] if n.named_child_count else None), '*'
    else:
        path = prefix + parts(n)
        yield path, path[-1]
