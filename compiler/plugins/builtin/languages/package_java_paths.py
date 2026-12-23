"""Keep Java path references distinct from the storage reached through them."""
from collections import defaultdict, deque

from package_go import arguments
from package_java import FILE, handle
from package_types import Origin, modifiers
from syntax import field, text


def path_field(shape):
    return shape in (('file',), ('stream', FILE))


def read_reference(uses, n, ref, expression):
    target = ref.value['symbol']
    symbol = uses.g.ids[target]
    slot = symbol.get('slot')
    if not slot:
        return
    if slot['kind'] == 'file':
        # NIO Path's original slot already identifies the possible file.
        # Project a non-exported value at that declaration only when read.
        # File fields already have a value slot and need no projection.
        _, var = uses.java_scope.member(n)
        if not var and (passed := uses.java_scope.parameter_field(n)):
            _, var = passed
        if not var:
            return
        site = uses.g.loc(symbol['file'], var.start_byte, var.parent.end_byte)
        identity = uses.g.symbol(site, symbol['name']+'.<reference>', 'state', False, node=var.parent,
                                 slot={**slot, 'kind': 'value'})
        if not identity:
            return
        uses.g.depend(identity, target)
        ref = Origin(dict(symbol=identity, declared=True), ('value',), ref.direct)
    uses.send(n, ref, 'read', '.', ref.direct, expression)


def observes_value(expression, shape):
    parent = expression.parent
    if parent.type == 'method_invocation' and field(parent, 'object') == expression:
        method = text(field(parent, 'name'))
        if shape == ('file',):
            names = ('toFile', 'getFileName', 'getParent', 'toString', 'normalize', 'toAbsolutePath', 'resolve')
        else:
            names = ('toPath', 'getPath', 'getName', 'getParent', 'getParentFile', 'toString',
                     'getAbsolutePath', 'getAbsoluteFile')
        return method in names and len(arguments(parent)) == int(method == 'resolve')
    if parent.type == 'variable_declarator':
        return field(parent, 'value') == expression
    if parent.type == 'assignment_expression':
        return field(parent, 'right') == expression
    if parent.type == 'lambda_expression':
        return field(parent, 'body') == expression
    return parent.type in ('return_statement', 'binary_expression', 'ternary_expression', 'cast_expression',
                           'instanceof_expression', 'array_initializer', 'yield_statement', 'switch_rule')


class ReferenceReads:
    """Locate the field evaluation, including parameters used as values by static helpers."""
    def __init__(self):
        self.observed = set()
        self.arguments = {}

    def observe(self, uses, n, ref, expression):
        # Reading a local copy is not another access to the supplying field.
        # A parameter must still refer to the original incoming value.
        value = ref.value
        parameter = None
        if value.get('owner') == uses.caller and value.get('stable') and not ref.alternatives:
            parameter = uses.caller, value['index']
        elif not value.get('symbol') or uses.member(n) != value['symbol']:
            return
        parent = expression.parent
        if parent.type == 'argument_list' and parent.parent.type == 'object_creation_expression':
            # File(File, String) composes a child name without touching the
            # directory. Reuse the constructor binding and shadow checks.
            call = parent.parent
            args = arguments(call)
            if len(args) != 2 or args[0] != expression or handle(uses.operand(call)) != FILE:
                return
        elif parent.type == 'argument_list' and parent.parent.type == 'method_invocation':
            call = parent.parent
            # In f(a).g(b) both invocations can have exactly the same source
            # coordinates. Require the input's own lexical declaration too.
            obj, name = field(call, 'object'), text(field(call, 'name'))
            binding = uses.binding((text(obj)+'.' if obj else '') + name)
            if not binding or not binding.get('static'):
                return
            at = uses.g.loc(uses.file, call.start_byte, call.end_byte)
            site = uses.caller, at['line'], at['column'], at['end']
            index = arguments(call).index(expression)
            self.arguments[site, binding['target'], index] = parameter, (uses, n, ref, expression)
            return
        elif not observes_value(expression, ref.shape):
            return
        if parameter:
            self.observed.add(parameter)
        else:
            read_reference(uses, n, ref, expression)

    def seal(self, g):
        # An I/O operand alone has no independent value-use proof. Follow
        # only a uniquely linked static call into a comparison, return, etc.
        # Never infer a callee or merge the paths of its different callers.
        if not self.observed or not self.arguments:
            return
        calls = defaultdict(list)
        for row in g.data['calls']:
            calls[row['from'], row['line'], row['column'], row['end']].append(row['to'])
        inputs = defaultdict(list)
        for (site, target, index), item in self.arguments.items():
            matches = calls.get(site, ())
            if len(matches) == 1 and matches[0] == target:
                inputs[target, index].append(item)
        pending = deque(sorted(self.observed))
        while pending:
            for parameter, source in inputs.get(pending.popleft(), ()):
                if not parameter:
                    read_reference(*source)
                elif parameter not in self.observed:
                    self.observed.add(parameter)
                    pending.append(parameter)


def final_fields(index):
    for owner, declarations in index.types.items():
        if len(declarations) != 1:
            continue
        body = declarations[0][3]
        if not body:
            continue
        for decl in body.named_children:
            if decl.type != 'field_declaration' or 'final' not in modifiers(decl):
                continue
            for var in decl.children_by_field_name('declarator'):
                target = index.members[owner].get(text(field(var, 'name')))
                if target:
                    yield target


def path_value(g, target, root, allocation):
    # A computed sibling has no declared field. Its path is a lexical
    # value at this allocation, not a reference to the parent directory.
    # Only a later I/O operation may project a resource from that value.
    site = g.loc(g.ids[target]['file'], allocation.start_byte, allocation.end_byte)
    name = target.partition('#')[2]+'.<path>'
    identity = g.symbol(site, name, 'value', False, node=allocation)
    if identity:
        g.depend(identity, target)
        g.depend(identity, root)
        return dict(symbol=identity, declared=True)


def factory_inputs(g, projected):
    # The original result edge carried the factory's lexical dependencies,
    # including a field used to compose the name or a formatter it calls.
    # Preserve these immediate inputs when the operand becomes a symbol.
    inputs = {target: set(g.data['dependencies'].get(target, ())) for target in projected}
    for table in ('calls', 'accesses', 'references'):
        for row in g.data[table]:
            if row['from'] in inputs:
                inputs[row['from']].add(row.get('to') or row.get('binding'))
    for row in g.data.get('flow', ()):
        if row['from'] in inputs and (source := row['value'].get('symbol')):
            inputs[row['from']].add(source)
    return inputs


def project_paths(g, index):
    index.reference_reads.seal(g)
    # Wait for the declaration's own scope to resolve its root. A caller
    # can have different imports, type parameters and same-named fields.
    fixed = {target: spec for target, (_, spec) in index.factories.items() if spec and spec.allocation}
    if not fixed:
        return
    roots = set(final_fields(index))
    rows = g.data.get('flow', ())
    results = defaultdict(list)
    for row in rows:
        if row['kind'] == 'result' and row['from'] in fixed:
            results[row['from']].append(row)
    projected = {}
    suppressed = set()
    for target, spec in fixed.items():
        matches = results.get(target, ())
        value = matches[0]['value'] if len(matches) == 1 else {}
        root = value.get('symbol')
        if root in roots and value.get('resourceKind') == 'directory':
            if spec.separate:
                value = path_value(g, target, root, spec.allocation)
                if value:
                    matches[0]['value'] = value
            if value:
                projected[target] = value
        if spec.separate and target not in projected:
            suppressed.add(target)  # Never let a sibling borrow the parent.
    if suppressed:
        g.data['flow'] = [r for r in rows if r['kind'] != 'result' or r['from'] not in suppressed]
    inputs = factory_inputs(g, projected)
    for row in rows:
        if row['kind'] != 'argument' or not row.get('to') or row.get('declared'):
            continue
        value = row['value']
        if len(value) == 1 and (target := value.get('result')) in projected:
            g.depend(row['from'], target)
            for dependency in inputs[target]:
                if dependency in g.ids:
                    g.depend(row['from'], dependency)
            row['value'] = projected[target]
