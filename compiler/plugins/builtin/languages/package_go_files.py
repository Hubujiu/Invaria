"""Open Go filesystem candidates behind a typed file field.

The field remains an independent handle. Only a compatible later operation
can observe an opening path, and a joined path can name its root at most.
"""
from collections import defaultdict

from package_flow import emit, unwrap
from package_go import arguments
from package_go_control import nil_value, statements
from package_go_readers import parts
from package_go_walk import Walks
from package_types import Origin, go_name, type_parameters
from syntax import field, text


def carrier(uses, node):
    node = unwrap(node)
    if not node or node.type != 'selector_expression':
        return
    ref = uses.reference(node)
    if ref:
        target, direct, copied = ref
        if not direct or copied:
            return
    else:
        obj = field(node, 'operand')
        target = uses.go.local_member(uses, obj, text(field(node, 'field')))
        if uses.receiver(obj):
            return
    if uses.shapes.get(target) == ('file',):
        return target


def initialized(uses, item):
    allocation = item.parent.parent
    key = unwrap(field(item, 'key'))
    if allocation.type != 'composite_literal' or not key or key.type != 'identifier':
        return
    name = go_name(field(allocation, 'type'))
    if not name or name in uses.hidden or name in uses.imports or uses.local(name, item):
        return
    owner = *uses.package, name
    entry = uses.go.resolve(owner, text(key))
    if entry and not entry.promoted and uses.shapes.get(entry.target) == ('file',):
        return entry.target


def demand(uses, call, operation):
    method = operation['method']
    args = arguments(call)
    if method in ('os.File.Read', 'os.File.ReadAt', 'os.File.Write', 'os.File.WriteAt', 'os.File.WriteString'):
        arg = unwrap(args[0])
        if not arg or nil_value(uses, arg) or text(arg) in ('""', '``') or \
                arg.type == 'composite_literal' and not statements(field(arg, 'body')):
            return
    if method in ('os.File.WriteAt', 'os.File.ReadAt', 'os.File.Truncate'):
        size = unwrap(args[-1])
        if size and size.type == 'unary_expression' and text(field(size, 'operator')) == '-' and \
                field(size, 'operand').type == 'int_literal' and text(field(size, 'operand')) != '0':
            return
    if method == 'os.File.WriteAt':
        return 'WriteAt'
    if method in ('os.File.Stat', 'os.File.Chown', 'os.File.Chmod'):
        return method.split('.')[-1]
    return 'Read' if operation['kind'] == 'read' else 'Write'


def compatible(flags, key):
    if key in ('Stat', 'Chmod', 'Chown'):
        return True
    if key == 'Read':
        return bool(flags & {'os.O_RDONLY', 'os.O_RDWR'})
    return bool(flags & {'os.O_WRONLY', 'os.O_RDWR'}) and (key != 'WriteAt' or 'os.O_APPEND' not in flags)


def paired(uses, node, pairs):
    while node.parent.type == 'parenthesized_expression':
        node = node.parent
    values = node.parent
    if values.type != 'expression_list' or statements(values) != [node]:
        return False
    parent = values.parent
    if parent.type in ('short_var_declaration', 'assignment_statement'):
        return field(parent, 'right') == values and len(statements(field(parent, 'left'))) == 2
    if parent.type == 'var_spec':
        return len(parent.children_by_field_name('name')) == 2
    return parent.type == 'return_statement' and uses.caller in pairs


class FileSlots:
    def __init__(self, index):
        self.walks = Walks()
        self.signatures, self.pairs = {}, set()
        self.results, self.stores, self.operations = defaultdict(list), defaultdict(list), defaultdict(list)
        self.local_uses = {}
        self.unknown, self.escaped = set(), set()
        for target, (fn, package, imports) in index.results.items():
            result = parts(field(fn, 'result'))
            if len(result) not in (1, 2) or fn.has_error or type_parameters(fn):
                continue
            shape = index.go.describe(result[0][1], package, imports, ())
            if shape not in (('file',), ('string',)):
                continue
            if len(result) == 2:
                if text(result[1][1]) != 'error' or 'error' in imports or '.' in imports or \
                        (*package, 'error') in index.go.specs:
                    continue
                self.pairs.add(target)
            self.signatures[target] = shape, len(parts(field(fn, 'parameters')))

    def result(self, uses, n, target):
        signature = self.signatures.get(target)
        if not signature or target in self.pairs and not paired(uses, n, self.pairs):
            return
        shape, arity = signature
        if len(arguments(n)) == arity:
            return Origin(dict(result=target), shape, producer=(uses, n))

    def returned(self, uses, node, at):
        caller = uses.caller
        if caller not in self.signatures:
            return
        group = next(iter(statements(node)), None)
        items = statements(group)
        if not items or nil_value(uses, items[0]):
            return
        ref = uses.operand(items[0])
        self.results[caller].append(ref)
        # An ordinary one-expression return is already emitted by Transfers.
        # The error slot must not be interpreted as a path or handle.
        if caller in self.pairs and len(items) == 2 and ref:
            for value in ref.values:
                if not value.get('literal'):
                    emit(uses.g, at, caller, 'result', value)

    def observe(self, uses, node, at):
        if node.type == 'return_statement':
            return self.returned(uses, node, at)
        if node.type == 'unary_expression':
            if text(field(node, 'operator')) != '&':
                return
            operand = unwrap(field(node, 'operand'))
            if target := carrier(uses, operand):
                self.unknown.add(target)
                uses.g.depend(target, uses.caller)
            elif operand and operand.type == 'identifier' and (row := uses.local(text(operand), node)):
                if row.origin and row.origin.producer:
                    self.escaped.add(id(row.origin.producer))
            return
        if node.type == 'keyed_element':
            target = initialized(uses, node)
            if target:
                self.store(uses, target, field(node, 'value'), at)
            return
        names, values = statements(field(node, 'left')), statements(field(node, 'right'))
        for i, name in enumerate(names):
            if not (target := carrier(uses, name)):
                continue
            if node.type != 'assignment_statement' or text(field(node, 'operator')) != '=' or i >= len(values):
                self.unknown.add(target)
                uses.g.depend(target, uses.caller)
            else:
                self.store(uses, target, values[i], at)

    def store(self, uses, target, rhs, at):
        uses.g.depend(target, uses.caller)
        if nil_value(uses, rhs):
            return
        ref = uses.operand(rhs)
        if not ref or ref.category not in ('stream', 'file') or not ref.producer or ref.alternatives:
            self.unknown.add(target)
            return
        self.stores[target].append((uses.caller, at, ref))

    def consume(self, uses, node, arg, ref, operation):
        self.walks.observe(uses, node, arg, ref, operation)
        if ref.producer and (ref.value.get('result') in self.pairs or ref.category == 'stream'):
            self.local_uses[id(operation)] = ref, demand(uses, node, operation)
            return
        target = ref.value.get('symbol')
        if ref.shape != ('file',) or not target or uses.shapes.get(target) != ('file',):
            return
        key = demand(uses, node, operation)
        if key:
            at = uses.g.loc(uses.file, node.start_byte, node.end_byte)
            self.operations[target].append((uses.caller, at, operation, key))

    def source(self, ref, dependencies, depth=0):
        """Substitute this call's actual path into one unambiguous return.

        The result graph normally collects every caller of a parameter.
        A persistent handle must not inherit another invocation's root.
        """
        if not ref or ref.alternatives or ref.value.get('literal') or depth > 8 or id(ref.producer) in self.escaped:
            return
        value = ref.value
        producer, flags = ref.producer if ref.category == 'stream' and ref.producer else (ref.producer, None)
        if 'result' not in value:
            if 'symbol' in value or 'owner' in value:
                return value, flags
            return
        target = value['result']
        returns = self.results.get(target, ())
        if not producer or len(returns) != 1:
            return
        dependencies.add(target)
        result = self.source(returns[0], dependencies, depth+1)
        if not result:
            return
        source, mode = result
        domain = [value.get('resourceKind'), source.get('resourceKind')]
        if 'owner' in source:
            uses, call = producer
            args = arguments(call)
            if source['owner'] != target or not source.get('stable') or source['index'] >= len(args):
                return
            item = self.source(uses.operand(args[source['index']]), dependencies, depth+1)
            if not item:
                return
            source, incoming = item
            domain.append(source.get('resourceKind'))
            mode = mode or incoming
        if any(domain):
            source = {**source, 'resourceKind': 'directory' if 'directory' in domain else 'file'}
        return source, flags or mode

    def specialize(self, g):
        # A multi-result helper can be called independently for several
        # objects. Bind its leading result at this call only, retaining
        # the producing declarations in the dependency digest.
        if not self.local_uses:
            return
        def keep(row):
            pending = self.local_uses.get(id(row.get('operation')))
            if not pending:
                return True
            ref, key = pending
            if not key:
                return False
            if ref.category == 'stream':
                flags = ref.producer[1]
                return not flags or compatible(flags, key)
            if ref.value.get('result') in self.pairs:
                dependencies = set()
                result = self.source(ref, dependencies)
                if result:
                    if result[1] and not compatible(result[1], key):
                        return False
                    row['value'] = result[0]
                    for dependency in dependencies:
                        g.depend(row['from'], dependency)
            return True
        g.data['flow'] = [row for row in g.data['flow'] if keep(row)]

    def seal(self, g):
        self.specialize(g)
        self.walks.seal(g)
        for target, operations in self.operations.items():
            if target in self.unknown or not self.stores.get(target):
                continue
            stores = []
            for owner, at, ref in self.stores[target]:
                dependencies = set()
                result = self.source(ref, dependencies)
                if not result or not result[1]:
                    break
                value, flags = result
                stores.append((owner, at, value, flags, dependencies))
            else:
                # The existing handle observation and this path observation
                # are separate, open operations. No assignment executes I/O.
                wanted = sorted({op[3] for op in operations})
                keys = set()
                for owner, at, value, flags, dependencies in stores:
                    for key in wanted:
                        if not compatible(flags, key):
                            continue
                        keys.add(key)
                        emit(g, at, owner, 'store', value, to=target, channel='property', key=key)
                        for dependency in dependencies:
                            g.depend(owner, dependency)
                            g.depend(target, dependency)
                for caller, at, operation, key in operations:
                    if key in keys:
                        emit(g, at, caller, 'receiver', dict(registry=target, channel='property', key=key),
                             operation={**operation, 'resourceKind': operation.get('resourceKind', 'file')})
