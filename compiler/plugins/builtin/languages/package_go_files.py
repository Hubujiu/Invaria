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
from package_go_state import package_target
from package_go_walk import Walks
from package_types import Origin, go_name, type_parameters
from resource_operands import project
from syntax import field, text


class Source(NamedTuple):
    value: dict
    flags: frozenset | None = None
    substituted: bool = False


def carrier(uses, node):
    node = unwrap(node)
    if target := package_target(uses, node):
        if uses.shapes.get(target) == ('file',):
            return target
        return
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


def unpacked(uses, node, position, tuples):
    while node.parent.type == 'parenthesized_expression':
        node = node.parent
    values = node.parent
    if values.type != 'expression_list' or statements(values) != [node]:
        return False
    parent = values.parent
    _, size = position
    if parent.type in ('short_var_declaration', 'assignment_statement'):
        return field(parent, 'right') == values and len(statements(field(parent, 'left'))) == size
    if parent.type == 'var_spec':
        return len(parent.children_by_field_name('name')) == size
    return parent.type == 'return_statement' and tuples.get(uses.caller) == position


class FileSlots:
    def __init__(self, index):
        self.signatures, self.tuples, self.named = {}, {}, {}
        self.shifted = False
        self.results, self.stores, self.operations = defaultdict(list), defaultdict(list), defaultdict(list)
        self.path_gaps = defaultdict(list)
        self.local_uses, self.locals = {}, {}
        self.walks = Walks(self.locals)
        # A package initializer is outside this pass over function bodies.
        # Its handle can remain a candidate, but later assignments alone
        # cannot identify the path of every value held by this slot.
        self.unknown = {target for target, (decl, _, _) in index.globals.items() if field(decl, 'value')}
        self.escaped = set()
        for target, (fn, package, imports) in index.results.items():
            result = parts(field(fn, 'result'))
            if not result or fn.has_error or type_parameters(fn):
                continue
            kinds = [index.go.describe(typ, package, imports, ()) for _, typ in result]
            column = 0
            if len(result) > 1:
                # There is no generic tuple projection in the host. Keep
                # only one unambiguous descriptor or a path/error pair.
                if any(text(typ) == 'error' for _, typ in result) and (
                        'error' in imports or '.' in imports or (*package, 'error') in index.go.specs):
                    continue
                if kinds.count(('file',)) == 1:
                    column = kinds.index(('file',))
                elif len(result) != 2 or kinds[0] != ('string',) or text(result[1][1]) != 'error':
                    continue
                self.tuples[target] = column, len(result)
                self.shifted |= bool(column)
            elif kinds[0] not in (('file',), ('string',)):
                continue
            self.signatures[target] = kinds[column], len(parts(field(fn, 'parameters')))
            if name := result[column][0]:
                self.named[target] = name

    def result(self, uses, n, target):
        signature = self.signatures.get(target)
        if not signature or target in self.tuples and not unpacked(uses, n, self.tuples[target], self.tuples):
            return
        shape, arity = signature
        if len(arguments(n)) == arity:
            return Origin(dict(result=target), shape, producer=(uses, n))

    def align(self, uses, names, values):
        """A single RHS supplying several slots belongs only to its declared column."""
        if self.shifted and len(names) > 1 and len(values) == 1:
            node = unwrap(values[0])
            if node and node.type == 'call_expression':
                ref = uses.call_result(node)
                position = ref and self.tuples.get(ref.value.get('result'))
                if position and position[0] and position[1] == len(names):
                    return [None] * position[0] + values
        return values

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

    def producer_site(self, uses, arg, ref):
        """The call that supplied this string, before any path projections."""
        if ref.shape != ('string',) or not ref.producer or ref.alternatives or \
                ref.value.get('result') not in self.signatures or id(ref.producer) in self.escaped:
            return
        owner, call = ref.producer
        if owner is not uses or self.escaped_local(uses, arg):
            return
        return uses.g.loc(uses.file, call.start_byte, call.end_byte)

    def escaped_input(self, uses, arg, ref):
        # A pointer to a local can overwrite the saved factory result.
        # An untracked actual keeps its own call-site gap at the host.
        return ref.shape == ('string',) and (ref.value.get('result') in self.signatures or
                ref.value.get('resourceKind')) and (self.escaped_local(uses, arg) or
                ref.producer and id(ref.producer) in self.escaped)

    def return_projection(self, uses, node):
        """One string expression, optionally stored immediately before return."""
        caller = uses.caller
        signature = self.signatures.get(caller)
        if not signature or not signature[1] or caller in self.tuples or signature[0] != ('string',):
            return
        block = node.parent
        if block.type == 'statement_list':
            block = block.parent
        statements_here = statements(node.parent)
        if block != field(uses.fn, 'body') or len(statements_here) not in (1, 2) or statements_here[-1] != node:
            return
        item = unwrap(next(iter(statements(node)), None))
        if len(statements_here) == 2:
            init = statements_here[0]
            if item:
                if item.type != 'identifier' or init.type != 'short_var_declaration':
                    return
                name = text(item)
            else:
                name = self.named.get(caller)
                if not name or init.type != 'assignment_statement' or text(field(init, 'operator')) != '=':
                    return
            if text(unwrap(field(init, 'left'))) != name:
                return
        elif not item:
            return
        # returned() has checked escapes and re-read a named assignment
        # in its original environment. A wrapper needs the inner call site
        # so the host can independently check the exact static call.
        choices = self.results[caller]
        ref = choices[0] if len(choices) == 1 else None
        if not ref or ref.alternatives:
            return
        if ref.value.get('owner') == caller and ref.value.get('stable') and ref.value.get('resourceKind'):
            return ref.value, uses.g.loc(uses.file, node.start_byte, node.end_byte)
        if uses.fn.type == 'function_declaration' and (site := self.producer_site(uses, item, ref)):
            return ref.value, site

    def returned(self, uses, node, at):
        caller = uses.caller
        if caller not in self.signatures:
            return
        group = next(iter(statements(node)), None)
        items = statements(group)
        column, size = self.tuples.get(caller, (0, 1))
        if items and len(items) not in (1, size):
            self.results[caller].append(None)
            return
        item = items[column] if len(items) == size else items[0] if items else None
        info = self.local_info(uses)
        # A deferred closure can overwrite even an explicit named return.
        # Do not promote that value or a mutable captured alias to a source.
        if not info or info.opaque or self.named.get(caller) in info.unsafe or self.escaped_local(uses, item):
            self.results[caller].append(None)
            if self.signatures[caller][0] == ('string',):
                self.path_gaps[caller].append(at)
            return
        if item:
            if nil_value(uses, item):
                return
            ref = uses.operand(item)
            if ref and len(items) == 1 and size > 1 and self.tuples.get(ref.value.get('result')) != (column, size):
                # A standard opener can be returned directly only as its
                # own pair. It cannot fill an extra or reordered column.
                if size != 2 or column or text(info.result[1][1]) != 'error' or \
                        not (call := unwrap(item)) or call.type != 'call_expression':
                    ref = None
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
        if ref and ref.shape != self.signatures[caller][0] and not (
                ref.shape == ('stream',) and self.signatures[caller][0] == ('file',)):
            ref = None
        self.results[caller].append(ref)
        if self.signatures[caller][0] == ('string',) and (not ref or ref.value.get('literal') or
                ref.value.get('owner') == caller and not ref.value.get('stable')):
            self.path_gaps[caller].append(at)
        # Ordinary one-expression returns are already emitted by Transfers.
        # A non-leading slot has no unindexed result transfer. Only an
        # explicit unpacking can receive its source via align().
        if size > 1 and not column and len(items) in (0, size) and ref:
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
        if node.type == 'assignment_statement':
            values = self.align(uses, names, values)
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
        # A stable string projection can forward the whole open result.
        # Keep its result link (including unknown return sites), never
        # substitute one branch or confer file access flags on a handle.
        if ref.producer and len(returns) > 1 and target in self.path_sources:
            return Source(value)
        if not ref.producer or len(returns) != 1:
            return
        result = self.source(returns[0], dependencies, depth+1)
        if not result:
            return
        source, mode, substituted = result
        if 'owner' in source:
            uses, call = ref.producer
            args = arguments(call)
            if source['owner'] != target or not source.get('stable') or source['index'] >= len(args):
                return
            item = self.source(uses.operand(args[source['index']]), dependencies, depth+1)
            if not item:
                return
            # Apply the return's projection to this invocation's input
            # before applying any additional projection in the caller.
            source = project(item.value, source.get('resourceKind'), source.get('pathRelation'))
            mode, substituted = mode or item.flags, True
        source = project(source, value.get('resourceKind'), value.get('pathRelation'))
        return Source(source, mode, substituted)

    def independent_paths(self, g, independent):
        """Keep field-based string alternatives through ordinary path wrappers.

        An opaque fallback is still a possible return. It cannot select a
        field or lend that field's approval to the whole operation. Restrict
        this fallback to emitted returns that need no caller substitution.
        """
        if not self.results:
            return
        rows = defaultdict(list)
        for row in g.data.get('flow', ()):
            if row['kind'] == 'result' and row['from'] in self.results:
                rows[row['from']].append(row['value'])
        # A parameter-derived path can reach a receiver through the argument
        # of a different function. Mark incomplete alternatives there too,
        # without promoting this factory into the caller-independent set.
        for target, gaps in self.path_gaps.items():
            if any(value.get('owner') == target and value.get('resourceKind') for value in rows[target]):
                for at in gaps:
                    emit(g, at, target, 'result', dict(unknown=True))
        wrappers, direct = {}, set()
        for target, choices in self.results.items():
            if target in independent or self.signatures[target][0] != ('string',):
                continue
            known = [c for c in choices if c and not c.value.get('literal')]
            if not choices or len(known) + len(self.path_gaps.get(target, ())) != len(choices):
                continue
            if any(c.alternatives or not ('symbol' in c.value or 'result' in c.value) for c in known):
                continue
            # Do not restore a discarded alias or a different return slot
            # through a less precise, independent syntax transfer.
            if rows[target] != [c.value for c in known]:
                continue
            if any('symbol' in c.value for c in known):
                direct.add(target)
            wrappers[target] = {c.value['result'] for c in known if 'result' in c.value}
        # A helper may contribute only an opaque fallback. A cycle or a
        # caller-dependent return cannot justify forwarding its result.
        classified, pending = set(independent), set(wrappers)
        for _ in range(9):
            ready = {target for target in pending if wrappers[target] <= classified}
            if not ready:
                break
            independent.update(t for t in ready if t in direct or not wrappers[t].isdisjoint(independent))
            classified.update(ready)
            pending.difference_update(ready)
        # Record only unknowns reachable from a result with a real field.
        needed = independent.intersection(wrappers)
        stack = list(needed)
        while stack:
            for child in wrappers.get(stack.pop(), ()):
                if child not in needed:
                    needed.add(child)
                    stack.append(child)
        for target in sorted(needed.intersection(self.path_gaps)):
            for at in self.path_gaps[target]:
                emit(g, at, target, 'result', dict(unknown=True))

    def specialize(self, g):
        # Multiple directly returned fields carry no invocation-specific
        # inputs. Keep the original open union when no one source wins.
        independent = {target for target, choices in self.results.items() if choices and
                       all(choice and choice.category in ('file', 'string') and
                           all('symbol' in value for value in choice.values) for choice in choices)}
        self.independent_paths(g, independent)
        self.path_sources = {target for target in independent if self.signatures[target][0] == ('string',)}
        if not self.local_uses:
            return
        incoming = Counter((r.get('to'), r['index']) for r in g.data['flow']
                           if r['kind'] == 'argument' and r.get('to') in self.signatures)
        shared = {target for (target, index), count in incoming.items() if count > 1}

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
                if 'owner' not in result.value and (provider in self.tuples or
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
