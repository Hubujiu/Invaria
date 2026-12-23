"""A declared Go traversal callback can observe the root or a visited child.

Keep traversal and each invoked operation open. A lexical component check
cannot establish the runtime identity of a symlink or of a physical file.
"""
from collections import defaultdict

from graph import cst_fingerprint
from package_flow import emit, unwrap
from package_go import arguments, builtin
from package_go_branches import site as call_site
from package_go_channels import candidates
from package_go_control import statements
from package_go_literals import string_value
from package_go_readers import Locals, api, parts
from package_types import type_parameters
from syntax import field, text


WALKS = {'path/filepath.Walk': 'FileInfo', 'path/filepath.WalkDir': 'DirEntry'}


def signature(uses, fn, expected):
    params, result = parts(field(fn, 'parameters')), parts(field(fn, 'result'))
    if type_parameters(fn) or len(params) != 3 or len(result) != 1 or text(result[0][1]) != 'error' or \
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


def direct(scope, arg, locals_by_caller, depth=0):
    root = base(scope, arg)
    if not root or depth > 8:
        return
    uses = scope.uses
    if root.type == 'identifier':
        name = text(root)
        row = uses.local(name, root)
        if not row:
            binding = uses.binding(name)
            return binding and dict(symbol=binding['target'])
        if scope.changed is None or name in scope.changed or row.block.start_byte < scope.body.start_byte:
            return
        if not row.offset:
            if row.value and row.value.get('owner') == scope.caller and row.value.get('stable'):
                return row.value
            return
        if scope.caller not in locals_by_caller:
            locals_by_caller[scope.caller] = Locals(scope)
        info = locals_by_caller[scope.caller]
        definition = info.definitions.get(row.offset)
        if not definition or info.opaque or name in info.unsafe:
            return
        # Recheck the initializer syntax. A flattened origin can also
        # represent a parent path or a Join with a computed component.
        if definition.type == 'short_var_declaration' and len(statements(field(definition, 'left'))) == 1:
            return direct(scope, field(definition, 'right'), locals_by_caller, depth+1)
        if definition.type == 'var_spec' and len(definition.children_by_field_name('name')) == 1:
            return direct(scope, field(definition, 'value'), locals_by_caller, depth+1)
    if root.type == 'selector_expression':
        ref = uses.reference(root)
        if ref and ref[1]:
            return dict(symbol=ref[0])


def supplied(source, inputs, missing):
    # The upstream argument graph also contains paths computed by Dir,
    # Join and arbitrary helpers. Keep only unchanged parameter transfers
    # and declared roots. Never use a derived directory as its own child.
    pending = [source]
    budget = 64
    while pending:
        value = pending.pop()
        budget -= 1
        if value.get('resourceKind'):
            return False
        if 'symbol' in value:
            continue
        if not value.get('stable') or 'owner' not in value:
            return False
        key = value['owner'], value['index']
        values = inputs.get(key)
        if key in missing or not values or len(values)+len(pending) > budget:
            return False
        pending.extend(values)
    return True


class Walks:
    def __init__(self, locals_by_caller):
        self.pending, self.blocked, self.locals = [], set(), locals_by_caller

    def observe(self, uses, node, arg, ref, operation):
        scope = uses.go.branches.scopes.get(uses.caller)
        if not scope:
            return
        origin = ref.value.get('owner')
        if origin and ref.value.get('index') == 0 and \
                direct(scope, arg, self.locals) != dict(owner=scope.caller, index=0, stable=True):
            self.blocked.add(origin)
        method = operation['method']
        if method not in WALKS or node.parent.type in ('go_statement', 'defer_statement'):
            return
        root, callback = arguments(node)
        fn = unwrap(callback)
        target = scope.closures.get(fn)
        if fn and fn.type == 'identifier' and not uses.local(text(fn), fn):
            binding = uses.binding(text(fn))
            if binding and binding['static']:
                target = binding['target']
        if not target or api(scope, node) != method:
            return
        source = direct(scope, root, self.locals)
        if source and all(ref.value.get(k) == v for k, v in source.items()):
            self.pending.append((target, uses, node, source, method))

    def seal(self, g):
        if not self.pending:
            return
        # Do not label all consumers of an escaped formal as descendants.
        # A helper can return its parent directory or an unrelated path.
        inputs, sites, calls = defaultdict(list), defaultdict(set), defaultdict(set)
        for row in g.data['calls']:
            calls[row['to']].add(call_site(row))
        for row in g.data.get('flow', ()):
            value = row['value']
            owner = value.get('owner')
            if row['kind'] == 'argument' and row.get('to'):
                inputs[row['to'], row['index']].append(value)
                sites[row['to'], row['index']].add(call_site(row))
            if owner and value.get('index') == 0 and (
                    row['kind'] in ('result', 'store') or row['kind'] == 'argument' and row.get('to')):
                self.blocked.add(owner)
        missing = {key for key in sites if calls[key[0]] - sites[key]}
        for target, uses, node, source, method in self.pending:
            visitor = uses.go.branches.scopes.get(target)
            if not visitor or not signature(visitor.uses, visitor.fn, WALKS[method]):
                continue
            # A separately called visitor must not inherit the directory
            # at a call with no identifiable input (e.g. a path literal).
            known = target not in self.blocked and supplied(source, inputs, missing)
            if calls[target] - sites[target, 0] or not known and visitor.fn.type != 'func_literal':
                continue
            site = g.loc(uses.file, node.start_byte, node.end_byte)
            proof = dict(candidates=candidates(g, [target]))
            fingerprint = cst_fingerprint(node)
            g.problem({**site, 'from': uses.caller, 'expressionHash': fingerprint, 'proof': proof},
                      method + ' may invoke this visitor', 'dynamic-dispatch')
            g.depend(target, uses.caller)
            g.depend(uses.caller, target)
            if known:
                # A unique visitor declaration identifies a conditional
                # input. It does not add a call to the static call graph.
                emit(g, site, uses.caller, 'invoke', dict(symbol=target, declared=True), expressionHash=fingerprint)
                # Walk invokes the visitor for the root as well as for
                # descendants. A particular callback need not be a child.
                emit(g, site, uses.caller, 'argument', {**source, 'resourceKind': 'directory',
                                                       'pathRelation': 'derived'},
                     to=target, index=0, declared=True, expressionHash=fingerprint)
