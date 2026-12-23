"""An inline Go traversal callback can observe the root or a visited child.

Keep traversal and each invoked operation open. A lexical component check
cannot establish the runtime identity of a symlink or of a physical file.
"""
from graph import cst_fingerprint
from package_flow import emit, unwrap
from package_go import arguments, builtin
from package_go_channels import candidates
from package_go_literals import string_value
from package_go_readers import api, parts
from syntax import field, text


WALKS = {'path/filepath.Walk': 'FileInfo', 'path/filepath.WalkDir': 'DirEntry'}


def signature(uses, fn, expected):
    params, result = parts(field(fn, 'parameters')), parts(field(fn, 'result'))
    if len(params) != 3 or len(result) != 1 or text(result[0][1]) != 'error' or \
            text(params[0][1]) != 'string' or text(params[2][1]) != 'error' or \
            not all(builtin(uses, name, fn) for name in ('string', 'error')):
        return False
    info = params[1][1]
    if info.type != 'qualified_type' or text(field(info, 'name')) != expected:
        return False
    alias = text(field(info, 'package'))
    return uses.imports.get(alias) in ('os', 'io/fs') and alias not in uses.hidden and not uses.local(alias, fn)


def base(scope, node):
    """Only a literal child may be appended to the lexical root."""
    for _ in range(8):
        n = unwrap(node)
        if not n:
            return
        if n.type != 'call_expression':
            return n
        if api(scope, n) != 'path/filepath.Join':
            return
        args = arguments(n)
        if not args:
            return
        for part in args[1:]:
            part = unwrap(part)
            name = part and part.type in ('interpreted_string_literal', 'raw_string_literal') and string_value(text(part))
            if not name or name in ('.', '..') or any(c in name for c in '/\\:\0'):
                return
        node = args[0]


def direct(scope, arg):
    root = base(scope, arg)
    if not root:
        return
    uses = scope.uses
    if root.type == 'identifier' and not uses.local(text(root), root):
        binding = uses.binding(text(root))
        return binding and binding['target']
    if root.type == 'selector_expression':
        ref = uses.reference(root)
        if ref and ref[1]:
            return ref[0]


def uses_path(scope, arg):
    item = base(scope, arg)
    if not item or item.type != 'identifier':
        return False
    binding = scope.lookup(text(item), item)
    return binding and binding.value == dict(owner=scope.caller, index=0, stable=True)


class Walks:
    def __init__(self):
        self.pending, self.blocked = {}, set()

    def observe(self, uses, node, arg, ref, operation):
        scope = uses.go.branches.scopes.get(uses.caller)
        if not scope:
            return
        origin = ref.value.get('owner')
        if origin in self.pending and ref.value.get('index') == 0 and not uses_path(scope, arg):
            self.blocked.add(origin)
        method = operation['method']
        if method not in WALKS or node.parent.type in ('go_statement', 'defer_statement'):
            return
        root, callback = arguments(node)
        fn = unwrap(callback)
        target = scope.closures.get(fn)
        if not target or not signature(uses, fn, WALKS[method]) or api(scope, node) != method:
            return
        source = direct(scope, root)
        if source and source == ref.value.get('symbol'):
            self.pending[target] = uses, node, source, method

    def seal(self, g):
        if not self.pending:
            return
        # Do not label all consumers of an escaped formal as descendants.
        # A helper can return its parent directory or an unrelated path.
        for row in g.data.get('flow', ()):
            value = row['value']
            owner = value.get('owner')
            if owner in self.pending and value.get('index') == 0 and (
                    row['kind'] in ('result', 'store') or row['kind'] == 'argument' and row.get('to')):
                self.blocked.add(owner)
        for target, (uses, node, source, method) in self.pending.items():
            site = g.loc(uses.file, node.start_byte, node.end_byte)
            proof = dict(candidates=candidates(g, [target]))
            g.problem({**site, 'from': uses.caller, 'expressionHash': cst_fingerprint(node), 'proof': proof},
                      method + ' may invoke this visitor', 'dynamic-dispatch')
            g.depend(target, uses.caller)
            g.depend(uses.caller, target)
            if target not in self.blocked:
                emit(g, site, uses.caller, 'argument', dict(symbol=source, resourceKind='directory'),
                     to=target, index=0, declared=True)
