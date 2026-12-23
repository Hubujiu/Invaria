"""Lexical witnesses for Python's implicit protocols. Never import the source."""
import ast
from collections import defaultdict
from .facts_python import FUNCTIONS


def binding(scope, name):
    """Find the owner before following an initializer, including in closures."""
    while scope:
        if name in scope.masked or name in scope.flow.outer_writes or scope.scope.star:
            return
        if name in scope.scope.names:
            if len(scope.scope.names[name]) == 1:
                return scope
            return
        scope = scope.parent


def origin(scope, node):
    """A chain of earlier simple copies. Evaluate each RHS in its own scope."""
    for _ in range(12):
        if not isinstance(node, ast.Name):
            break
        owner = binding(scope, node.id)
        if not owner:
            return scope, node
        if node.id in owner.context_bindings:
            # The target of "with" receives __enter__'s result, not a copy.
            return owner, node
        initial = owner.initializers.get(node.id)
        if initial is None:
            return owner, node
        if owner is scope and (initial.lineno, initial.col_offset) >= (node.lineno, node.col_offset):
            break
        scope, node = owner, initial
    return scope, node


def qualified(scope, node):
    """Recognize a builtin or an imported external name, never a suffix.

    The normal resolver rejects local module collisions, stars and rebindings.
    A call or index in the middle of a chain cannot designate a module here.
    """
    if not isinstance(node, (ast.Name, ast.Attribute)):
        return
    tail = []
    for _ in range(12):
        scope, node = origin(scope, node)
        if isinstance(node, ast.Attribute):
            tail.append(node.attr)
            node = node.value
            continue
        if not isinstance(node, ast.Name):
            return
        ref = scope.resolve(node.id, 0)
        if ref.get('module') and not ref.get('targetFile') and not ref.get('chain') and not ref.get('alias'):
            root = ref['module']
            member = ref['imported']
            if member != root:
                root += '.' + member
            return '.'.join([root, *reversed(tail)])
        if not tail and ref == dict(root=node.id, chain=[]):
            return 'builtins.' + node.id
        return


def standard(scope, node):
    path = qualified(scope, node)
    if path and unchanged(scope, path):
        return path


def unchanged(scope, path):
    """Check an imported API or the method of a witnessed standard type."""
    while scope:
        # During module indexing later aliases have not necessarily been
        # recorded yet. A later alias can witness a rewrite of this API.
        if getattr(scope,'protocol_initializers',None) != len(scope.initializers):
            scope.protocol_initializers = len(scope.initializers)
            changed = scope.protocol_changes = set()
            for target in scope.scope.member_changes:
                base, member = member_change(scope, target)
                change = qualified(scope, base)
                if change:
                    changed.add(change + '.' + member if member else change)
        if any(path == key or path.startswith(key + '.') for key in scope.protocol_changes):
            return False
        scope = scope.parent
    return True


def member_change(scope, target):
    if isinstance(target,ast.Attribute):
        return target.value, target.attr
    if qualified(scope,target.func) in ('builtins.setattr','builtins.delattr'):
        base, key = target.args[:2]
        return base, key.value if isinstance(key,ast.Constant) and isinstance(key.value,str) else None
    return None, None


def implementations(scope):
    """Keep the final implementation behind typing.overload as an open hint.

    This must not affect ordinary lexical resolution, exports or call edges.
    Another assignment, signature provider or implementation invalidates it.
    """
    groups = defaultdict(list)
    for node in scope.defs:
        if isinstance(node, FUNCTIONS):
            groups[node.name].append(node)
    result = {}
    for name, group in groups.items():
        if len(scope.scope.names[name]) != len(group):
            continue
        *stubs, last = group
        if stubs:
            if last.decorator_list or not all(
                    len(f.decorator_list) == 1 and standard(scope, f.decorator_list[0]) == 'typing.overload'
                    for f in stubs):
                continue
        elif any(standard(scope, d) == 'typing.overload' for d in last.decorator_list):
            continue
        result[name] = last
    return result
