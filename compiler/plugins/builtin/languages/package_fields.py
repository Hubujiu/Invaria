"""Declared receiver fields and indexed parameter operations for Java and Go.

Keep fields outside the package namespace. A flow row describes one operation
on a lexical binding, never an assumption about which implementation runs.
"""
from collections import Counter, defaultdict
from posixpath import dirname

from graph import structural_digest
from package_flow import emit, interface_method, unwrap
from package_go import GoTypes, arguments, builtin, container_effects
from package_go_channels import CHANNELS
from package_java import factory_parameter, java_alias, java_effects, java_origin, java_shape, separate_paths
from package_java_paths import ReferenceReads, path_field
from package_paths import file_effects, path_origin
from package_types import (COLLECTIONS, JAVA_COLLECTIONS, METHODS, SHARED, Origin, collection_effect, collection_result,
                           java_name, java_owner, modifiers, qualified, result_used, type_parameters)
from syntax import comment, field, first, text


JAVA_VALUES = (
    'yield_statement', 'binary_expression', 'unary_expression', 'ternary_expression', 'return_statement',
    'assignment_expression', 'variable_declarator', 'argument_list', 'array_access',
    'cast_expression', 'assert_statement', 'if_statement', 'while_statement', 'do_statement',
    'enhanced_for_statement', 'for_statement', 'array_initializer', 'dimensions_expr',
    'instanceof_expression', 'switch_expression', 'throw_statement', 'lambda_expression')


class FieldIndex:
    def __init__(self, java):
        self.java = java
        if java:
            self.reference_reads = ReferenceReads()
            self.static_rank = {}
        self.types = defaultdict(list)
        self.members, self.families = defaultdict(dict), {}
        self.hidden, self.names = {}, {}
        self.go = GoTypes()
        self.results = {}
        self.factories = {}
        self.shapes, self.globals = {}, {}
        self.initialized = defaultdict(set)
        self.fixed = set()
        self.callables = {}
        self.anonymous = defaultdict(lambda: defaultdict(list))

    def static(self, target, n, container, imports):
        hidden = self.hidden.get(container, ())
        self.shapes[target] = java_shape(n.parent, field(n, 'name'), imports, hidden)
        category = self.shapes[target][0]
        self.families[target] = category
        if category == 'array':
            dimensions = (field(field(n.parent, 'type'), 'dimensions'), field(n, 'dimensions'))
            self.static_rank[target] = sum(c.type == '[' for group in dimensions if group for c in group.children)
        elif category == 'value' and 'final' not in modifiers(n.parent):
            self.static_rank[target] = 0
        # A local copy of a final reference to an exact standard-library
        # allocation retains that contract. Exclude factories and subclasses.
        init = unwrap(field(n, 'value'))
        if category in METHODS and 'final' in modifiers(n.parent) and init and \
                init.type == 'object_creation_expression' and not first(init, 'class_body') and \
                JAVA_COLLECTIONS.get(java_name(field(init, 'type'), imports, hidden)) == category:
            self.fixed.add(target)

    def declare(self, file, package, n, imports):
        if self.java:
            name = java_owner(n)
            if not name:
                return
            key = qualified(package, name)
            body = field(n, 'body')
            outer_key = qualified(package, name.rpartition('.')[0])
            hidden = {text(field(c, 'name')) for c in body.named_children if c.type in (
                'class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration')}
            self.hidden[key] = hidden | type_parameters(n) | self.hidden.get(outer_key, set()) | self.hidden.get(key, set())
            values = {text(field(v, 'name')) for c in body.named_children if c.type == 'field_declaration'
                      for v in c.children_by_field_name('declarator')}
            self.names[key] = values | self.names.get(outer_key, set())
        else:
            if n.parent.parent.type != 'source_file':
                return
            name = text(field(n, 'name'))
            if name == '_':
                return
            # Package names alone are not unique across Go directories.
            key = (dirname(file), package, name)
            typ = field(n, 'type')
            self.hidden[key] = type_parameters(n)
            self.go.declare(key, n, imports)
            body = first(typ, 'field_declaration_list') if n.type == 'type_spec' and typ.type == 'struct_type' else None
        self.types[key].append((file, package, name, body, imports))

    def seal(self, g):
        functions, self.results = self.results, {}
        for target, (fn, package, imports) in functions.items():
            hidden = type_parameters(fn) | self.hidden.get(package[1], set())
            if self.java:
                shape = java_shape(fn, field(fn, 'name'), imports, hidden)
                if shape[0] == 'stream':
                    if any('comment' not in p.type for p in field(fn, 'parameters').named_children):
                        self.factories[target] = shape, factory_parameter(fn, shape, imports, hidden)
                    else:
                        self.results[target] = shape
                    continue
                if shape[0] == 'file' and 'static' in modifiers(fn) and \
                        (spec := factory_parameter(fn, shape, imports, hidden)):
                    self.factories[target] = shape, spec
                    continue
            else:
                self.go.register_generic(target, fn, package, imports)
                self.go.sorting.declare(self.go, g, target, fn, package)
                typ = field(fn, 'result')
                if typ and typ.type == 'parameter_list':
                    params = [p for p in typ.named_children if p.type == 'parameter_declaration']
                    if len(params) != 1 or len(params[0].children_by_field_name('name')) > 1:
                        continue
                    typ = field(params[0], 'type')
                shape = self.go.describe(typ, package, imports, hidden)
            if shape[0] in ('file', 'string', 'map', 'slice', 'pointer_array') or shape[0] in CHANNELS or \
                    self.java and shape[0] in COLLECTIONS and 'static' in modifiers(fn) or \
                    not self.java and shape[0] == 'path':
                self.results[target] = shape
        if self.java:
            separate_paths(g, self.factories)
        shadowed_make = {package for target, (fn, package, _) in functions.items()
                         if fn.type == 'function_declaration' and g.ids[target]['name'] == 'make'}
        shadowed_make.update(package for target, (_, package, _) in self.globals.items()
                             if g.ids[target]['name'] == 'make')
        handles = {}
        for target, (decl, package, imports) in self.globals.items():
            evidence = []
            shape = self.go.global_shape(decl, package, imports, g.ids[target]['name'], evidence)
            self.go.record_alias(target, decl, imports, g.ids[target]['name'], package)
            self.families[target], self.shapes[target] = shape[0], shape
            if shape[0] == 'file' and g.ids[target]['kind'] == 'state' and package[1]:
                handles[target] = dict(owner=package[1], member=g.ids[target]['name'], kind='file')
            if shape[0] in CHANNELS:
                initial = self.go.initializer(decl, g.ids[target]['name'])
                args = arguments(initial) if initial and initial.type == 'call_expression' else []
                if len(args) not in (1, 2) or text(field(initial, 'function')) != 'make' or \
                        'make' in imports or '.' in imports or (*package, 'make') in self.go.specs or \
                        package in shadowed_make or self.go.describe(args[0], package, imports, ())[0] not in CHANNELS:
                    self.go.channels.unallocated.add(target)
            if evidence and (shape[0] in CHANNELS or shape[0] in ('slice', 'array', 'pointer_array', 'map', 'file')):
                scopes = g.data['scopes'][g.ids[target]['file']]
                scopes[target] = structural_digest([scopes[target].encode(), *evidence])
        if handles:
            # A Go alias can be declared later or in another file. Attach
            # the proved slot to both the lookup index and the emitted row.
            for row in g.data['symbols']:
                if slot := handles.get(row['id']):
                    row['slot'] = g.ids[row['id']]['slot'] = slot
        for key, declarations in self.types.items():
            if len(declarations) != 1:
                continue
            file, package, name, body, imports = declarations[0]
            if not body:
                continue
            hidden = self.hidden[key]
            entries = []
            for decl in body.named_children:
                if decl.type != 'field_declaration':
                    continue
                if self.java:
                    static = 'static' in modifiers(decl)
                    for var in decl.children_by_field_name('declarator'):
                        entries.append((decl, field(var, 'name'), static))
                else:
                    names = decl.children_by_field_name('name')
                    if not names:
                        embedded = self.go.embedded_value(key, decl, hidden)
                        if embedded:
                            names = [embedded]
                        else:
                            self.go.add_field(key, decl)
                    entries.extend((decl, ident, False) for ident in names)
            counts = Counter(text(ident) for _, ident, _ in entries)
            for decl, ident, static in entries:
                member = text(ident)
                if static or member == '_' or counts[member] != 1:
                    continue
                evidence = []
                if self.java:
                    shape = java_shape(decl, ident, imports, hidden)
                else:
                    shape = self.go.describe(field(decl, 'type'), key[:2], imports, hidden, evidence)
                category = shape[0]
                kind = 'collection' if category in COLLECTIONS else 'file' if category == 'file' else 'value'
                slot = dict(owner=qualified(package, name), member=member, kind=kind)
                at = g.loc(file, ident.start_byte, decl.end_byte)
                target = g.symbol(at, name + '.' + member, 'state', False, comment(decl), node=decl, slot=slot)
                if target:
                    self.members[key][member] = target
                    self.families[target], self.shapes[target] = category, shape
                    if not self.java:
                        self.go.add_field(key, decl, member, target)
                    if self.java and (method := interface_method(decl, imports)):
                        self.callables[target] = method
                    if not self.java and field(decl, 'type').type == 'function_type':
                        self.callables[target] = None
                    if self.java and field(ident.parent, 'value'):
                        self.initialized[key].add(target)
                    if evidence:
                        # Changing a named map's value type changes the field's
                        # evidence even if its own declaration remains intact.
                        scopes = g.data['scopes'][file]
                        scopes[target] = structural_digest([scopes[target].encode(), *evidence])


def outer(n):
    while n.parent.type == 'parenthesized_expression':
        n = n.parent
    return n


def update(base):
    parent = base.parent
    if parent.type == 'expression_list':
        base, parent = parent, parent.parent
    if parent.type in ('assignment_statement', 'assignment_expression') and field(parent, 'left') == base:
        return base, parent, text(field(parent, 'operator'))
    if parent.type in ('range_clause', 'receive_statement') and field(parent, 'left') == base and \
            any(c.type == '=' for c in parent.children):
        return base, parent, '='
    if parent.type in ('inc_statement', 'dec_statement', 'update_expression'):
        return base, parent, next((c.type for c in parent.children if c.type in ('++', '--')), None)
    return base, parent, None


def indexed_chain(base):
    """Follow only the receiver side of each subscript, never the index."""
    depth = 0
    while base.parent.type in ('index_expression', 'array_access') and \
            base == (field(base.parent, 'operand') or field(base.parent, 'array')):
        base = outer(base.parent)
        depth += 1
    return base, depth


class FieldUses:
    def __init__(self, g, index, file, scope, container, imports, binding):
        fn, caller, owner = scope.fn, scope.caller, scope.owner
        self.g, self.file, self.fn, self.caller = g, file, fn, caller
        self.java, self.local, self.imports = index.java, scope.lookup, imports
        self.changed = scope.changed
        self.families, self.params, self.initialized = index.families, {}, set()
        self.fixed = index.fixed
        self.operation_args = set()
        self.callables, self.anonymous = index.callables, index.anonymous
        self.instance, self.rebound = scope.instance, scope.captured_rebind
        self.members = {}
        self.hidden, self.names = type_parameters(fn), set()
        self.package = (dirname(file), container)
        self.owner = (*self.package, owner) if owner else None
        self.go, self.shapes, self.binding = index.go, index.shapes, binding
        self.factories = index.factories
        self.copy, self.rebindings = False, defaultdict(list)
        if scope.parent:
            outer = scope.parent.uses
            self.members, self.names, self.copy = outer.members, outer.names, outer.copy
            self.hidden.update(outer.hidden)
            for key, rows in outer.rebindings.items():
                self.rebindings[key].extend(rows)
            self.params.update(outer.params)
        elif self.java:
            self.hidden.update(index.hidden.get(container, set()))
            self.names = index.names.get(container, set())
            if java_owner(fn.parent.parent) and 'static' not in modifiers(fn):
                self.members = index.members.get(container, {})
            if fn.type == 'constructor_declaration':
                self.initialized.update(index.initialized[container])
                delegated = first(field(fn, 'body'), 'explicit_constructor_invocation')
                if delegated and text(field(delegated, 'constructor')) == 'this':
                    self.initialized.update(self.members.values())
        elif owner:
            typ = field(first(field(fn, 'receiver'), 'parameter_declaration'), 'type')
            while typ.type == 'parenthesized_type':
                typ = typ.named_children[0]
            self.copy = typ.type != 'pointer_type'

    def param(self, p, name, index):
        if self.java:
            shape = java_shape(p, name, self.imports, self.hidden)
        else:
            shape = self.go.describe(field(p, 'type'), self.package, self.imports, self.hidden)
        if not self.java and p.type == 'parameter_declaration':
            self.go.local_declaration(self, field(self.fn, 'body'), text(name), p, None)
        if shape[0] in SHARED:
            self.params[self.caller, index] = shape

    def bound_root(self, obj, node):
        root = text(unwrap(obj)).partition('.')[0]
        return self.local(root, node) or self.java and root in self.names

    def receiver(self, obj, dereference=False):
        obj = unwrap(obj)
        if not obj:
            return
        if self.java and obj.type == 'this':
            return 'direct'
        if not self.java and dereference and obj.type == 'unary_expression' and text(field(obj, 'operator')) == '*':
            obj = unwrap(field(obj, 'operand'))
        if obj and obj.type in ('identifier', 'package_identifier'):
            row = self.local(text(obj), obj)
            if row is self.instance:
                return 'alias' if self.rebound(text(obj)) else 'direct'
            if row and row.receiver_alias:
                return 'alias'

    def selection(self, obj, name, include_path=False):
        if not self.owner:
            return
        chain = [name]
        obj = unwrap(obj)
        while obj and obj.type == 'selector_expression':
            chain.append(text(field(obj, 'field')))
            obj = unwrap(field(obj, 'operand'))
        mode = self.receiver(obj, True)
        if not mode:
            return
        key, copied, path = self.owner, self.copy, ()
        for i, member in enumerate(reversed(chain)):
            selection = self.go.resolve(key, member)
            if not selection:
                return
            key = selection.nested
            path = (*path, *selection.promoted, member)
            if selection.indirect or selection.pointer and i+1 < len(chain):
                copied = False
        if include_path:
            return selection.target, mode == 'direct', copied, path
        if selection.target:
            return selection.target, mode == 'direct', copied

    def substitute(self, n, assignment):
        # Copying a Go struct copies each map/slice header. Replacing an
        # ancestor (including a promoted field) detaches the old header too.
        if not self.copy:
            return
        item = self.selection(field(n, 'operand'), text(field(n, 'field')), True)
        if item and item[1] and item[2]:
            block = assignment.parent.parent if assignment.parent.type == 'statement_list' else None
            self.rebindings[item[3]].append((block, assignment.end_byte))

    def reference(self, n):
        if not n:
            return
        if self.java:
            if n.type == 'identifier' and text(n) in self.members and not self.local(text(n), n):
                return self.members[text(n)], True, False
            if n.type == 'field_access':
                target = self.members.get(text(field(n, 'field')))
                mode = self.receiver(field(n, 'object'))
                if target and mode:
                    return target, mode == 'direct', False
                if passed := self.java_scope.parameter_field(n):
                    return passed[0], False, False
            if n.type in ('identifier', 'field_access') and len(self.java_scope.frames) > 1:
                target = self.java_scope.outer_field(n)
                if target:
                    # Keep a lexical capture open. Path references already
                    # separate their declared carrier from any actual I/O.
                    return target, path_field(self.shapes[target]), False
        elif n.type == 'selector_expression':
            ref = self.selection(field(n, 'operand'), text(field(n, 'field')), True)
            if not ref or not ref[0] or self.g.ids[ref[0]]['kind'] != 'state':
                return
            target, direct, copied, path = ref
            for i in range(1, len(path)+1):
                for block, offset in self.rebindings.get(path[:i], ()):
                    if n.start_byte < offset:
                        continue
                    if block and block.start_byte <= n.start_byte < block.end_byte:
                        return
                    # A substitution in a branch might not have run.
                    direct = False
            return target, direct, copied

    def member(self, n):
        ref = self.reference(n)
        return ref and ref[0]

    def anonymous_object(self, n):
        if self.java and (n := unwrap(n)):
            if n in self.anonymous:
                return n
            if n.type == 'identifier' and (row := self.local(text(n), n)):
                return row.anonymous

    def value(self, n):
        if self.java and n in self.anonymous:
            candidates = self.anonymous[n].get(interface_method(n, self.imports), ())
            if len(candidates) == 1:
                return dict(symbol=candidates[0], declared=True)
        if not self.java and n.type == 'selector_expression':
            member = self.selection(field(n, 'operand'), text(field(n, 'field')))
            if member and self.g.ids[member[0]]['kind'] == 'function':
                return dict(symbol=member[0], declared=True)
        ref = self.operand(n)
        if ref and ref.value.get('symbol') in self.callables:
            return dict(registry=ref.value['symbol'])
        if ref and not ref.value.get('literal') and (ref.category in SHARED or self.member(n)):
            return ref.value

    def operand(self, n, depth=0):
        n = unwrap(n)
        if not n or depth > 16:
            return
        if n.type in ('interpreted_string_literal', 'string_literal', 'raw_string_literal'):
            return Origin(dict(literal=True), ('string',))
        ref = self.reference(n)
        if ref:
            target, direct, copied = ref
            return Origin(dict(symbol=target, declared=True), self.shapes[target], direct, copied)
        if not self.java and n.type == 'selector_expression':
            # A constructor or helper can operate on a named local struct
            # before returning it. Retain the declared carrier for I/O only.
            target = self.go.local_member(self, field(n, 'operand'), text(field(n, 'field')))
            shape = self.shapes.get(target)
            if shape and shape[0] in ('string', 'file', 'path'):
                return Origin(dict(symbol=target, declared=True), shape)
        if n.type == 'identifier':
            row = self.local(text(n), n)
            if row:
                if row.origin:
                    ref = java_alias(row.origin) if self.java else row.origin
                    if ref.producer and ref.category in COLLECTIONS and (
                            self.changed is None or text(n) in self.changed):
                        return ref._replace(producer=None)
                    return ref
                value = row.value
                if value and (shape := self.shared_type(value)):
                    return Origin(value, shape)
                return
        if n.type == 'identifier' or n.type in ('selector_expression', 'field_access') and not self.bound_root(n, n):
            item = self.binding(text(n))
            if item and (shape := self.shapes.get(item['target'])) and shape[0] in SHARED:
                return Origin(dict(symbol=item['target']), shape, not self.java)
        if not self.java and n.type in ('index_expression', 'slice_expression'):
            base = self.operand(field(n, 'operand'), depth+1)
            if not base or base.category not in ('slice', 'map', 'array', 'pointer_array'):
                return
            if n.type == 'index_expression':
                if len(base.shape) > 1 and base.shape[1] in SHARED:
                    return base.project(base.shape[1:])
            elif base.category != 'map' and not (base.category == 'array' and
                    (base.copied or 'owner' in base.value)):
                return base.project(('slice', *base.shape[1:]))
        if self.java and n.type in ('object_creation_expression', 'method_invocation'):
            if origin := java_origin(self, n, depth):
                return origin
        if not self.java and n.type == 'type_conversion_expression':
            return self.call_result(n, depth)
        if n.type in ('call_expression', 'method_invocation'):
            if not self.java and text(field(n, 'function')) == 'append' and builtin(self, 'append', n):
                args = arguments(n)
                base = args and self.operand(args[0], depth+1)
                if base and base.category == 'slice':
                    return base.project(base.shape)
            return path_origin(self, n, depth) or self.call_result(n, depth)

    def shared_type(self, value):
        if value:
            shape = self.shapes.get(value.get('symbol')) or self.params.get((value.get('owner'), value.get('index')))
            if shape and shape[0] in SHARED and (self.java or shape[0] != 'array' or 'owner' in value):
                return shape

    def alias(self, n):
        ref = self.operand(n)
        if ref and ref.category in SHARED and (self.java or ref.category != 'array'):
            if self.java and ref.category == 'path':
                # A computed Path and a declared Path can reach the same
                # local. Keep file/directory provenance on each value.
                return ref.project(('file',))
            return ref.project(ref.shape)

    def producer_site(self, ref):
        """Keep a collection's call site only within the same immutable binding chain."""
        if ref.category in COLLECTIONS and ref.producer and ref.value.get('result') and not ref.alternatives:
            owner, call = ref.producer
            if owner is self:
                return {'producerSite': self.g.loc(self.file, call.start_byte, call.end_byte)}
        return {}

    def send(self, n, ref, kind, method, direct, expression=None, argument=None, resource=None, previous=None,
             operand=None, contract=None):
        expression = expression or n
        if not self.java and n.parent.type == 'go_statement':
            direct = False
        at = self.g.loc(self.file, expression.start_byte if previous else n.start_byte, expression.end_byte)
        op = dict(kind=kind, method=method, certainty='direct' if direct else 'open', expression=text(expression)[:360])
        if previous:
            op['previous'] = dict(self.g.loc(self.file, previous.start_byte, previous.end_byte),
                                  expression=text(previous)[:360])
        if argument:
            op['argumentSite'] = self.g.loc(self.file, argument.start_byte, argument.end_byte)
        if resource:
            op['resourceKind'] = resource
        if operand:
            op['operand'] = operand
        if contract:
            op['contract'] = contract
        source = self.producer_site(ref) if not resource and not direct else {}
        for value in ref.values:
            emit(self.g, at, self.caller, 'receiver', value, operation=op, **source)
            if value.get('symbol'):
                self.g.depend(self.caller, value['symbol'])
        return op

    def copy_operation(self, n, obj, method):
        if not obj or method not in ('arraycopy', 'copy') or self.bound_root(obj, n):
            return
        owner = java_name(obj, self.java_scope.index.type_imports[self.file], self.hidden)
        args = arguments(n)
        if (owner, method, len(args)) == ('java.lang.System', 'arraycopy', 5):
            if any(self.incompatible_index(args[i]) for i in (1, 3, 4)):
                return
            source, destination = args[0], args[2]
            category, basis = 'array', 'intrinsic'
        elif (owner, method, len(args)) == ('java.util.Collections', 'copy', 2):
            destination, source = args
            category, basis = 'list', 'protocol'
        else:
            return
        src, dst = self.operand(source), self.operand(destination)
        if not src or not dst or src.category != category or dst.category != category:
            return
        self.operation_args.update((source, destination))
        self.send(n, src, 'read', owner+'.'+method, False, argument=source, contract=dict(basis=basis, role='source'))
        self.send(n, dst, 'write', owner+'.'+method, False, argument=destination,
                  contract=dict(basis=basis, role='destination'))
        return True

    def incompatible_index(self, expr):
        # A missing scalar type is not a witness that a known collection
        # or a string can occupy an integer index position.
        ref = self.operand(expr)
        return ref and ref.category in COLLECTIONS | {'string'}

    def collection(self, n, obj, ref, effect, method, direct):
        args = arguments(n)
        contract = dict(basis='protocol', role='receiver')
        if method in ('putAll', 'addAll', 'removeAll', 'retainAll', 'containsAll'):
            source = self.operand(args[-1])
            expected = ('map',) if method == 'putAll' else ('list', 'collection')
            if len(args) == 2 and self.incompatible_index(args[0]) or \
                    source and source.category in COLLECTIONS | {'string', 'value'} and source.category not in expected:
                return
            if source and source.category in expected:
                self.operation_args.add(args[-1])
                self.send(n, source, 'read', method, False, argument=args[-1],
                          contract=dict(basis='protocol', role='source'))
            if effect == 'write':
                contract['role'] = 'destination'
        elif effect == 'write' and result_used(n):
            if result := collection_result(ref.shape, method, args, self.java_scope):
                contract['result'] = result
        self.send(n, ref, effect, method, direct, argument=obj if contract['role'] == 'destination' else None,
                  contract=contract)
        return True

    def invoke(self, n, obj, method):
        if not self.java and not obj:
            return file_effects(self, n, obj, method) or container_effects(self, n, method)
        if file_effects(self, n, obj, method):
            return True
        if not self.java and self.go.sorting.observe(self, n, obj, method):
            return True
        if self.java:
            ref = self.operand(obj)
            if java_effects(self, n, obj, method, ref) or self.copy_operation(n, obj, method):
                return True
            effect = ref and collection_effect(ref.category, method, n)
            if effect and not self.package_variable(obj, ref):
                target = ref.value.get('symbol')
                row = self.local(text(obj), n) if target in self.fixed else None
                origin = row and row.shape
                exact = origin and origin.get('target') == target and not origin.get('chain')
                return self.collection(n, obj, ref, effect, method, exact)

    def package_variable(self, n, ref):
        return ref.value.get('symbol') and not ref.value.get('declared') and not self.local(text(n).partition('.')[0], n)

    def access(self, n):
        ref = self.operand(n)
        if not ref:
            return
        value, category, direct = ref.value, ref.category, ref.direct
        if self.java and category in ('file', 'stream') and value.get('symbol'):
            self.g.depend(self.caller, value['symbol'])
            target = outer(n)
            if target.parent.type == 'assignment_expression' and field(target.parent, 'left') == target and \
                    (self.reference(n) or self.package_variable(n, ref)):
                # Another method may change which file an operation observes.
                self.g.depend(value['symbol'], self.caller)
        if not self.java and n.type == 'selector_expression' and not direct and \
                category in ('string', 'file', 'path') and not self.reference(n):
            return  # A local struct declaration alone proves no shared access.
        if self.package_variable(n, ref):
            return  # Package variables use their own access records.
        base = outer(n)
        parent = base.parent
        if self.java and path_field(ref.shape):
            self.java_scope.index.reference_reads.observe(self, n, ref, base)
        if self.java and category == 'array' and parent.type == 'field_access' and \
                field(parent, 'object') == base and text(field(parent, 'field')) == 'length':
            self.send(n, ref, 'read', 'length', direct, parent, contract=dict(basis='intrinsic', role='receiver'))
            return
        expression, depth = indexed_chain(base)
        indexed = depth > 0
        map_alias = not self.java and depth == 1 and category == 'map' and not direct
        if indexed:
            if category not in (('array',) if self.java else ('array', 'pointer_array', 'map', 'slice')):
                return
            if depth > 1:
                direct = False
        elif not direct and n.type not in ('selector_expression', 'field_access') and not (
                self.java and n.type == 'identifier' and self.reference(n)):
            return
        base, parent, operator = update(expression)
        contract = None
        if indexed or category not in ('file', 'stream', 'path'):
            basis = 'index' if indexed else 'field'
            if parent.type in ('range_clause', 'enhanced_for_statement'):
                basis = 'protocol' if self.java and category != 'array' else 'intrinsic'
            contract = dict(basis=basis, role='receiver')
        if operator:
            if category == 'file' and not indexed:
                # A file slot represents the underlying object. Replacing
                # the handle (including clearing it on close) performs no
                # operation on that object. Inspect the RHS independently.
                if value.get('symbol'):
                    self.g.depend(self.caller, value['symbol'])
                return
            if not self.java and category == 'array' and 'owner' in value:
                return  # Go array arguments are copies. Slices and array pointers are shared.
            if ref.copied and (not indexed or category == 'array'):
                # A value receiver can replace its own copy of a map/slice
                # header. Subsequent indexed writes need no longer be shared.
                return
            # A nested constructor can assign its enclosing instance's
            # field. Only initialization of its own member is exempt.
            if direct and not indexed and self.fn.type == 'constructor_declaration' and \
                    value['symbol'] in self.members.values() and value['symbol'] not in self.initialized:
                self.initialized.add(value['symbol'])
                if operator == '=' and parent.parent.type == 'expression_statement' and \
                        parent.parent.parent.type == 'constructor_body':
                    return
            op = self.send(n, ref, 'write', ('[]' if indexed else '') + operator, direct, parent,
                           previous=expression if operator != '=' else None, contract=contract)
            if map_alias:
                self.go.state.indexed(self, n, ref, parent, op)
            return
        # Only value positions count. In particular the field in x.f.m(),
        # x.f.g, &x.f, or an alias declaration is not a separate business read.
        if parent.type in ('field_access', 'selector_expression', 'method_invocation', 'call_expression',
                           'method_reference', 'class_literal') or \
                n in parent.children_by_field_name('name') or \
                parent.type == 'unary_expression' and text(field(parent, 'operator')) == '&' or \
                parent.type == 'short_var_declaration' and field(parent, 'left') == base:
            return
        if not indexed and category in ('file', 'stream', 'path'):
            return
        if not indexed and category not in ('value', 'string') and \
                parent.type not in ('range_clause', 'enhanced_for_statement', 'binary_expression'):
            return
        if self.java and n.type == 'identifier' and not indexed and parent.type not in JAVA_VALUES:
            return
        if parent.type == 'enhanced_for_statement' and category != 'array':
            direct = False
        op = self.send(n, ref, 'read', '[]' if indexed else '.', direct, expression, contract=contract)
        if map_alias:
            self.go.state.indexed(self, n, ref, expression, op)
