"""Filesystem operands and lexical path evidence for the native frontends."""
from package_go_literals import string_value as go_string
from syntax import text


def operand(obj, action='node', role=None):
    result = {'object': obj, 'action': action}
    if role:
        result['role'] = role
    return result


def entry_transfer(operations):
    """Link only the two observed path endpoints of a verified move."""
    if len(operations) != 2:
        return
    for op, role in zip(operations, ('source', 'destination')):
        if op.get('operand') != operand('path', 'node', role):
            return
    for op in operations:
        op['transfersEntry'] = True


def project(value, domain, relation=None):
    """Keep the path's carrier separate from the object at the call site."""
    if not value or not domain or value.get('literal'):
        return value
    kind = 'directory' if value.get('resourceKind') == 'directory' else domain
    projected = {**value, 'resourceKind': kind}
    if relation:
        prior = value.get('pathRelation')
        if prior and prior != relation:
            # A child of a parent can name a sibling. A parent of a child
            # need not reach the original root. The depth isn't known here.
            pair = (prior, relation)
            relation = 'reset' if 'reset' in pair else 'outside' if 'outside' in pair else 'derived'
        projected['pathRelation'] = relation
    return projected


def literal(node):
    while node and node.type == 'parenthesized_expression':
        node = next((c for c in node.named_children if 'comment' not in c.type), None)
    if not node or node.has_error:
        return
    raw = text(node)
    if node.type == 'interpreted_string_literal' or node.type == 'raw_string_literal' and raw.startswith('`'):
        return go_string(raw)
    if node.type == 'string_literal' and raw.startswith('"') and raw.endswith('"') and not raw.startswith('"""'):
        return raw[1:-1]
    if node.type == 'verbatim_string_literal' and raw.startswith('@"') and raw.endswith('"'):
        return raw[2:-1]


def joined(parts, *, resets=False):
    """Prove only lexical relations. No pathname or filesystem is resolved.

    Only APIs such as Path.Combine and Path.resolve replace their base
    with a rooted component. A slash does not do that in filepath.Join.
    """
    depth = 0
    uncertain = climbed = outside = False
    for part in parts:
        name = literal(part)
        if name is not None and resets and name.startswith('/'):
            return 'reset'
        if name is None or '\\' in name or ':' in name or '\x00' in name:
            uncertain = True
            continue
        if name.startswith('/'):
            # Some joins retain the earlier prefix, but this also depends
            # on the provider, platform and whether the prefix is empty.
            uncertain = True
        for component in name.split('/'):
            if component in ('', '.'):
                continue
            if component == '..':
                depth -= 1
                climbed = True
                outside |= depth < 0 and not uncertain
            else:
                depth += 1
    if outside:
        return 'outside'
    if uncertain or climbed:
        return 'derived'
    return 'child' if depth else None
