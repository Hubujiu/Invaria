"""Open Go filesystem candidates behind a typed file field.

The field remains an independent handle. Only a compatible later operation
can observe an opening path, and a joined path can name its root at most.
"""
from collections import Counter, defaultdict
from typing import NamedTuple

from graph import cst_fingerprint
from package_flow import emit, unwrap
from package_go import arguments, builtin
from package_go_control import nil_value, statements
from package_go_literals import value as constant
from package_go_readers import Locals, buffer_size, parts
from package_go_walk import Walks
from package_types import Origin, go_name, type_parameters
from syntax import field, text


class Source(NamedTuple):
    value: dict
    flags: frozenset | None = None
    substituted: bool = False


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


def empty_buffer(uses, arg, nil_empty=True):
    n = unwrap(arg)
    if not n:
        return False
    if nil_value(uses, n):
        return nil_empty
    if n.type == 'composite_literal':
        return not statements(field(n, 'body'))
    if n.type == 'type_conversion_expression':
        value = unwrap(field(n, 'operand'))
        return text(value) in ('""', '``') or nil_empty and nil_value(uses, value)
    if n.type == 'call_expression' and text(field(n, 'function')) == 'make' and builtin(uses, 'make', n):
        args = arguments(n)
        if len(args) in (2, 3) and args[0].type == 'slice_type':
            length = constant(uses, args[1], uses.imports)
            return type(length) is int and length == 0
    return False


def demand(uses, call, operation):
    method = operation['method']
    args = arguments(call)
    if method in ('os.File.Read', 'os.File.ReadAt', 'os.File.Write', 'os.File.WriteAt') and empty_buffer(uses, args[0]):
        return
    if method in ('os.File.WriteString', 'io.WriteString') and text(unwrap(args[-1])) in ('""', '``'):
        return
    if method in ('io.ReadFull', 'io.ReadAtLeast') and empty_buffer(uses, args[1]):
        return
    if method == 'io.CopyBuffer' and empty_buffer(uses, args[2], nil_empty=False):
        return
    if method in ('io.CopyN', 'io.ReadAtLeast'):
        minimum = constant(uses, args[2], uses.imports)
        length = buffer_size(uses, args[1]) if method == 'io.ReadAtLeast' else 0
        if type(minimum) is int and (minimum <= 0 or length and minimum > length):
            return
    if method in ('os.File.WriteAt', 'os.File.ReadAt', 'os.File.Truncate'):
        size = constant(uses, args[-1], uses.imports)
        if type(size) is int and size < 0:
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
        self.signatures, self.pairs, self.named = {}, set(), {}
        self.results, self.stores, self.operations = defaultdict(list), defaultdict(list), defaultdict(list)
        self.local_uses, self.locals = {}, {}
        self.walks = Walks(self.locals)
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
            if name := result[0][0]:
                self.named[target] = name

    def result(self, uses, n, target):
        signature = self.signatures.get(target)
        if not signature or target in self.pairs and not paired(uses, n, self.pairs):
            return
        shape, arity = signature
        if len(arguments(n)) == arity:
            return Origin(dict(result=target), shape, producer=(uses, n))

    def local_info(self, uses):
        scope = uses.go.branches.scopes.get(uses.caller)
        if scope:
            if uses.caller not in self.locals:
                self.locals[uses.caller] = Locals(scope)
            return self.locals[uses.caller]

    def escaped_local(self, uses, arg):
        item = unwrap(arg)
        if item and item.type == 'identifier':
            info = self.local_info(uses)
            return not info or info.opaque or text(item) in info.unsafe

    def returned(self, uses, node, at):
        caller = uses.caller
        if caller not in self.signatures:
            return
        group = next(iter(statements(node)), None)
        items = statements(group)
        info = self.local_info(uses)
        # A deferred closure can overwrite even an explicit named return.
        # Do not promote that value or a mutable captured alias to a source.
        if not info or info.opaque or self.named.get(caller) in info.unsafe or items and self.escaped_local(uses, items[0]):
            self.results[caller].append(None)
            return
        if items:
            if nil_value(uses, items[0]):
                return
            ref = uses.operand(items[0])
        elif name := self.named.get(caller):
            row = uses.local(name, node)
            ref = row and (row.declaration or row.block) == field(uses.fn, 'body') and row.origin
            # A result variable is mutable even when its initializer is a
            # direct expression of a stable formal. Read that expression
            # only for a unique, dominating one-to-one assignment.
            initial = row and info.definitions.get(row.offset)
            if ref and ref.category == 'string' and initial and initial.type == 'assignment_statement' and \
                    text(unwrap(field(initial, 'left'))) == name and text(field(initial, 'operator')) == '=':
                ref = uses.operand(field(initial, 'right'))
        else:
            return
        self.results[caller].append(ref)
        # An ordinary one-expression return is already emitted by Transfers.
        # The error slot must not be interpreted as a path or handle.
        if caller in self.pairs and len(items) in (0, 2) and ref:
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
        if not ref or ref.category not in ('stream', 'file') or not ref.producer or ref.alternatives or \
                self.escaped_local(uses, rhs):
            self.unknown.add(target)
            return
        self.stores[target].append((uses.caller, at, ref))

    def consume(self, uses, node, arg, ref, operation):
        self.walks.observe(uses, node, arg, ref, operation)
        if ref.producer and (ref.value.get('result') in self.signatures or ref.category == 'stream'):
            if self.escaped_local(uses, arg):
                self.escaped.add(id(ref.producer))
            self.local_uses[id(operation)] = ref, demand(uses, node, operation), node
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
        if ref.category == 'stream' and ref.producer:
            path, flags = ref.producer
            source = self.source(path, dependencies, depth+1)
            if source:
                domains = value.get('resourceKind'), source.value.get('resourceKind')
                domain = 'directory' if 'directory' in domains else 'file'
                return Source({**source.value, 'resourceKind': domain}, flags, source.substituted)
            return
        if 'result' not in value:
            if 'symbol' in value or 'owner' in value:
                return Source(value)
            return
        target = value['result']
        returns = self.results.get(target, ())
        dependencies.add(target)
        if not ref.producer or len(returns) != 1:
            return
        result = self.source(returns[0], dependencies, depth+1)
        if not result:
            return
        source, mode, substituted = result
        domain = [value.get('resourceKind'), source.get('resourceKind')]
        if 'owner' in source:
            uses, call = ref.producer
            args = arguments(call)
            if source['owner'] != target or not source.get('stable') or source['index'] >= len(args):
                return
            item = self.source(uses.operand(args[source['index']]), dependencies, depth+1)
            if not item:
                return
            source, incoming, substituted = item.value, item.flags, True
            domain.append(source.get('resourceKind'))
            mode = mode or incoming
        if any(domain):
            source = {**source, 'resourceKind': 'directory' if 'directory' in domain else 'file'}
        return Source(source, mode, substituted)

    def specialize(self, g):
        # Bind an unambiguous leading result at this call only. Keep
        # ordinary result steps when no substitution is needed.
        if not self.local_uses:
            return
        incoming = Counter((r.get('to'), r['index']) for r in g.data['flow']
                           if r['kind'] == 'argument' and r.get('to') in self.signatures)
        shared = {target for (target, index), count in incoming.items() if count > 1}
        # Multiple directly returned fields carry no invocation-specific
        # inputs. Keep the original open union when no one source wins.
        independent = {target for target, choices in self.results.items() if choices and
                       all(choice and choice.category in ('file', 'string') and
                           all('symbol' in value for value in choice.values) for choice in choices)}

        def keep(row):
            pending = self.local_uses.get(id(row.get('operation')))
            if not pending:
                return True
            ref, key, node = pending
            dependencies = set()
            result = self.source(ref, dependencies)
            for dependency in dependencies:
                g.depend(row['from'], dependency)
            flags = ref.producer[1] if ref.category == 'stream' else result and result.flags
            at = g.loc(row['file'], node.start_byte, node.end_byte)
            provider = ref.value.get('result')
            unresolved = not result and provider in self.signatures and provider not in independent
            if not key or flags and not compatible(flags, key) or unresolved or id(ref.producer) in self.escaped:
                # Preserve the attempted operation as open even if the
                # descriptor cannot justify an effect on this location.
                g.problem({**at, 'from': row['from'], 'expressionHash': cst_fingerprint(node)},
                          row['operation']['method'] + ' attempted without proven file access', 'dynamic-dispatch')
                return False
            if result:
                # An indirect use of a parameter is never evidence of a
                # direct use. Keep its unbound result/argument proof intact.
                if 'owner' not in result.value and (ref.value.get('result') in self.pairs or
                        result.substituted and not shared.isdisjoint(dependencies)):
                    row['value'] = result.value
                target = result.value.get('symbol')
                if ref.category == 'file' and target and g.ids[target].get('slot', {}).get('kind') == 'file':
                    self.operations[target].append((row['from'], at, row['operation'], key))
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
                if not result or not result.flags:
                    break
                stores.append((owner, at, result.value, result.flags, dependencies))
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
