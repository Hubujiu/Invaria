"""Parse the expression form of Go 1.26 new with the pinned Go grammar."""
from syntax import diagnostics, field, walk


LITERALS = {'int_literal', 'float_literal', 'imaginary_literal', 'rune_literal',
            'interpreted_string_literal', 'raw_string_literal', 'true', 'false', 'nil', 'iota'}
SUITES = {'block', 'interface_type', 'struct_type'}
ENDS = LITERALS | SUITES | {'break', 'continue', 'fallthrough', 'return', '++', '--', ')', ']', '}'}


def continued(call):
    """Reject expression continuations across Go's implicit semicolons.

    The ordinary argument grammar can accept a missing trailing comma or
    an operator on the next line. A block or type body has its own legal
    statement separators. Its closing brace still ends an expression.
    """
    if call.start_point.row == call.end_point.row:
        return True
    stack, end = [call], None
    while stack:
        n = stack.pop()
        if n.type == 'comment':
            continue
        if n.child_count and n.type not in LITERALS and n.type not in SUITES:
            stack.extend(reversed(n.children))
            continue
        if end is not None and n.start_point.row != end:
            return False
        end = n.end_point.row if n.type in ENDS or n.type.endswith('identifier') else None
    return True


def opens_call(token):
    """The old grammar can recover new(1+2) as a binary expression."""
    parent = token.parent
    if not parent or parent.type == 'function_declaration':
        return False
    while token:
        sibling = token.next_sibling
        if not sibling:
            token = token.parent
        elif sibling.type == 'comment':
            token = sibling
        else:
            while sibling.child_count:
                sibling = sibling.children[0]
            return sibling.text == b'('
    return False


def unresolved(root):
    """Handle an outer call first. Its recovery tree can misclassify inner types."""
    stack = [root]
    while stack:
        node = stack.pop()
        if node.type == 'call_expression':
            callee = field(node, 'function')
            if callee and callee.type == 'identifier' and callee.text == b'new':
                if node.has_error:
                    yield callee.start_byte
                continue
        if node.type == 'identifier' and node.text == b'new' and opens_call(node):
            yield node.start_byte
        stack.extend(node.named_children)


def verified(root, changed):
    # Every edit must belong to an ordinary, single-argument call at that
    # precise original offset. No field, declaration or ellipsis is eligible.
    found = set()
    for node in walk(root):
        if node.type != 'identifier' or node.start_byte not in changed:
            continue
        call = node.parent
        if node.text != b'new' or call.type != 'call_expression' or field(call, 'function') != node:
            return False
        group = field(call, 'arguments')
        args = [c for c in group.named_children if c.type != 'comment']
        if len(args) != 1 or args[0].type == 'variadic_argument' or not continued(call):
            return False
        found.add(node.start_byte)
    return found == changed


def expression_calls(parser, root, data):
    # tree-sitter-go 0.25 reserves new's first argument for a type. Ask
    # the same grammar for the ordinary expression production, keeping
    # byte widths, line breaks and all successfully parsed new(T) intact.
    source = bytearray(data)
    changed = set()
    for _ in range(12):  # A broken outer call can hide an inner callee.
        offsets = set(unresolved(root))
        if not offsets:
            return
        for start in offsets:
            source[start:start+3] = b'n_w'
        changed.update(offsets)
        root = parser.parse(source).root_node
        if diagnostics(parser, 'go', root, source):
            continue
        # Node.text and query predicates read the retained source buffer.
        # Restore the real spelling before binding, hashing or querying.
        source[:] = data
        if verified(root, changed):
            return root
        return
