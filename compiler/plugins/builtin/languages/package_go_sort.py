"""Open Go sorting effects. A custom sort.Interface need not reorder its input."""
from graph import cst_fingerprint, structural_digest
from package_flow import method_owner, unwrap
from syntax import field, first, text, walk


SLICES = {
    'sort.Slice': 2, 'sort.SliceStable': 2, 'sort.Ints': 1, 'sort.Float64s': 1, 'sort.Strings': 1,
    'slices.Sort': 1, 'slices.SortFunc': 2, 'slices.SortStableFunc': 2
}


def items(n):
    return [c for c in n.named_children if 'comment' not in c.type] if n else []


def signature(fn, method):
    receiver = first(field(fn, 'receiver'), 'parameter_declaration')
    if not receiver or field(receiver, 'type').type != 'type_identifier':
        return
    params = items(field(fn, 'parameters'))
    if any(p.type != 'parameter_declaration' or text(field(p, 'type')) != 'int' for p in params):
        return
    names = [text(name) for p in params for name in p.children_by_field_name('name')]
    result = text(field(fn, 'result'))
    body = items(first(field(fn, 'body'), 'statement_list'))
    ident = text(field(receiver, 'name'))
    if not ident or ident == '_':
        return
    if method == 'Len':
        if params or result != 'int' or len(body) != 1 or body[0].type != 'return_statement':
            return
        call = unwrap(first(body[0], 'expression_list'))
        return call and call.type == 'call_expression' and text(field(call, 'function')) == 'len' and \
            [text(v) for v in items(field(call, 'arguments'))] == [ident]
    if len(names) != 2 or len(set(names)) != 2 or '_' in names:
        return
    if method == 'Less':
        reads = set()
        for n in walk(field(fn, 'body')):
            if n.type == 'func_literal':
                return
            if n.type == 'index_expression' and text(field(n, 'operand')) == ident:
                reads.add(text(field(n, 'index')))
        return result == 'bool' and set(names) <= reads
    # Only accept an explicit parallel exchange on the named slice itself.
    if result or len(body) != 1 or body[0].type != 'assignment_statement' or text(field(body[0], 'operator')) != '=':
        return

    def indexes(side):
        indices = []
        for part in items(field(body[0], side)):
            item = unwrap(part)
            if not item or item.type != 'index_expression' or text(field(item, 'operand')) != ident:
                return []
            indices.append(text(field(item, 'index')))
        return indices

    left, right = indexes('left'), indexes('right')
    return sorted(left) == sorted(names) and right == left[::-1]


class Sorting:
    def __init__(self):
        self.methods = set()

    def declare(self, go, g, target, fn, package):
        method = text(field(fn, 'name'))
        if method not in ('Len', 'Less', 'Swap') or fn.type != 'method_declaration':
            return
        owner = method_owner(fn)[1]
        spec = go.specs.get((*package, owner))
        if not spec or field(spec[0], 'type').type != 'slice_type' or not signature(fn, method):
            return
        self.methods.add(target)
        scopes = g.data['scopes'][g.ids[target]['file']]
        scopes[target] = structural_digest([scopes[target].encode(), cst_fingerprint(spec[0]).encode()])

    def converted_slice(self, uses, arg):
        # A conversion to a named slice can share its backing array. An
        # arbitrary adapter function might return a copy or a different list.
        call = unwrap(arg)
        if not call or call.type != 'call_expression' or field(call, 'type_arguments'):
            return
        name = text(field(call, 'function'))
        args = items(field(call, 'arguments'))
        if len(args) != 1 or name in uses.hidden or name in uses.imports or uses.local(name, call) or \
                uses.binding(name) or uses.binding('len'):
            return
        owner = (*uses.package, name)
        spec = uses.go.specs.get(owner)
        if not spec:
            return
        methods = []
        for member in ('Len', 'Less', 'Swap'):
            method = uses.go.resolve(owner, member)
            if not method or method.target not in self.methods:
                return
            methods.append(method.target)
        ref = uses.operand(args[0])
        if not ref or ref.category != 'slice' or ref.shape != uses.go.describe(field(spec[0], 'type'), uses.package, spec[1], ()):
            return
        for target in methods:
            uses.g.depend(uses.caller, target)
        return ref

    def observe(self, uses, call, obj, method):
        name = text(obj)
        module = uses.imports.get(name)
        if module not in ('sort', 'slices') or name in uses.hidden or uses.local(name, call):
            return
        api = module + '.' + method
        args = items(field(call, 'arguments'))
        if api in ('sort.Sort', 'sort.Stable') and len(args) == 1:
            ref = self.converted_slice(uses, args[0])
        elif api in SLICES and len(args) == SLICES[api]:
            ref = uses.operand(args[0])
        else:
            return
        if ref and ref.category == 'slice':
            for effect in ('read', 'write'):
                uses.send(call, ref, effect, api, False, argument=args[0])
            return True
