"""Declared receiver fields and indexed parameter operations for Java and Go.

Keep fields outside the package namespace. A flow row describes one operation
on a lexical binding, never an assumption about which implementation runs.
"""
from collections import Counter, defaultdict
from posixpath import dirname

from graph import cst_fingerprint, structural_digest
from package_flow import emit, unwrap
from package_types import (COLLECTIONS, GO_COLLECTIONS, GO_FILE, JAVA_COLLECTIONS, JAVA_FILES, METHODS,
                           SHARED, collection_effect, family, go_name, java_name, java_owner, modifiers,
                           qualified, type_parameters)
from syntax import comment, field, first, text


class FieldIndex:
    def __init__(self, java):
        self.java = java
        self.types = defaultdict(list)
        self.members, self.families = defaultdict(dict), {}
        self.hidden, self.names = {}, {}
        self.named = defaultdict(dict)
        self.initialized = defaultdict(set)
        self.fixed = set()
        self.callables = {}

    def static(self, target, n, container, imports):
        hidden = self.hidden.get(container, ())
        category = family(n.parent, field(n, 'name'), True, imports, hidden, {})
        self.families[target] = category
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
            self.hidden[key] = hidden | type_parameters(n) | self.hidden.get(outer_key, set())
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
            named = self.named[dirname(file), package]
            if key in self.types:
                named.pop(name, None)
            elif typ.type in GO_COLLECTIONS:
                named[name] = GO_COLLECTIONS[typ.type], cst_fingerprint(n)
            body = first(typ, 'field_declaration_list') if n.type == 'type_spec' and typ.type == 'struct_type' else None
        self.types[key].append((file, package, name, body, imports))

    def seal(self, g):
        for key, declarations in self.types.items():
            if len(declarations) != 1:
                continue
            file, package, name, body, imports = declarations[0]
            if not body:
                continue
            named = self.named.get((dirname(file), package), {})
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
                    # Embedded and promoted fields have no declared member here.
                    entries.extend((decl, ident, False) for ident in decl.children_by_field_name('name'))
            counts = Counter(text(ident) for _, ident, _ in entries)
            for decl, ident, static in entries:
                member = text(ident)
                if static or member == '_' or counts[member] != 1:
                    continue
                category = family(decl, ident, self.java, imports, hidden, named)
                kind = 'collection' if category in COLLECTIONS else 'file' if category == 'file' else 'value'
                slot = dict(owner=qualified(package, name), member=member, kind=kind)
                at = g.loc(file, ident.start_byte, decl.end_byte)
                target = g.symbol(at, name + '.' + member, 'state', False, comment(decl), node=decl, slot=slot)
                if target:
                    self.members[key][member] = target
                    self.families[target] = category
                    if self.java and field(ident.parent, 'value'):
                        self.initialized[key].add(target)
                    if not self.java and (raw := go_name(field(decl, 'type'))) in named and raw not in hidden:
                        # Changing a named map's value type changes the field's
                        # evidence even if its own declaration remains intact.
                        scopes = g.data['scopes'][file]
                        scopes[target] = structural_digest([scopes[target].encode(), named[raw][1].encode()])


def outer(n):
    while n.parent.type == 'parenthesized_expression':
        n = n.parent
    return n


class FieldUses:
    def __init__(self, g, index, file, scope, container, imports):
        fn, caller, owner = scope.fn, scope.caller, scope.owner
        self.g, self.file, self.fn, self.caller = g, file, fn, caller
        self.java, self.local, self.imports = index.java, scope.lookup, imports
        self.families, self.params, self.initialized = index.families, {}, set()
        self.fixed = index.fixed
        self.callables = index.callables
        self.instance = scope.instance
        self.members = {}
        self.hidden, self.names = type_parameters(fn), set()
        self.named = index.named.get((dirname(file), container), {})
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
            self.members = index.members.get((dirname(file), container, owner), {})
            typ = field(first(field(fn, 'receiver'), 'parameter_declaration'), 'type')
            while typ.type == 'parenthesized_type':
                typ = typ.named_children[0]
            self.copy = typ.type != 'pointer_type'

    def param(self, p, name, index):
        category = family(p, name, self.java, self.imports, self.hidden, self.named)
        if category in SHARED:
            self.params[self.caller, index] = category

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
        if obj and obj.type == 'identifier':
            row = self.local(text(obj), obj)
            if row is self.instance:
                return 'direct'
            if row and row.receiver_alias:
                return 'alias'

    def reference(self, n):
        if not self.members or not n:
            return
        if self.java and n.type == 'identifier':
            if text(n) in self.members and not self.local(text(n), n):
                return self.members[text(n)], True
        elif n.type == ('field_access' if self.java else 'selector_expression'):
            target = self.members.get(text(field(n, 'field')))
            if not target:
                return
            mode = self.receiver(field(n, 'object' if self.java else 'operand'), True)
            if not mode:
                return
            direct = mode == 'direct'
            for block, offset in self.rebindings.get(target, ()):
                if n.start_byte < offset:
                    continue
                if block and block.start_byte <= n.start_byte < block.end_byte:
                    return
                # A substitution in a branch might not have run.
                direct = False
            return target, direct

    def member(self, n):
        ref = self.reference(n)
        return ref and ref[0]

    def value(self, n):
        target = self.member(n)
        if target:
            return dict(symbol=target, declared=True)

    def operand(self, n):
        n = unwrap(n)
        ref = self.reference(n)
        if ref:
            target, direct = ref
            return dict(symbol=target, declared=True), self.families[target], direct
        if n and n.type == 'identifier':
            row = self.local(text(n), n)
            value = row and row.value
            category = self.shared_type(value)
            if category:
                return value, category, False

    def shared_type(self, value):
        if value:
            category = self.families.get(value.get('symbol')) or self.params.get((value.get('owner'), value.get('index')))
            if category in SHARED and (self.java or category != 'array' or 'owner' in value):
                return category

    def send(self, n, value, kind, method, direct, expression=None):
        expression = expression or n
        at = self.g.loc(self.file, n.start_byte, expression.end_byte)
        op = dict(kind=kind, method=method, certainty='direct' if direct else 'open', expression=text(expression)[:360])
        emit(self.g, at, self.caller, 'receiver', value, operation=op)
        if value.get('symbol'):
            self.g.depend(self.caller, value['symbol'])

    def invoke(self, n, obj, method, binding):
        if self.java:
            if obj and method in JAVA_FILES:
                name = text(obj)
                root = name.partition('.')[0]
                if self.imports.get(name, name) == 'java.nio.file.Files' and root not in self.hidden \
                        and root not in self.names and not self.local(root, n):
                    args = [a for a in field(n, 'arguments').named_children if 'comment' not in a.type]
                    kind, minimum, maximum = JAVA_FILES[method]
                    if len(args) < minimum or maximum and len(args) > maximum:
                        return
                    ref = self.operand(args[0])
                    if ref and ref[1] == 'file':
                        self.send(n, ref[0], kind, 'java.nio.file.Files.' + method, False)
                        return True
            ref = self.operand(obj)
            effect = ref and collection_effect(ref[1], method, n)
            if effect:
                target = ref[0].get('symbol')
                row = self.local(text(obj), n) if target in self.fixed else None
                origin = row and row.shape
                exact = origin and origin.get('target') == target and not origin.get('chain')
                self.send(n, ref[0], effect, method, exact)
                return True
        elif obj and method in GO_FILE:
            ref = self.operand(obj)
            kind, arity = GO_FILE[method]
            if ref and ref[1] == 'file' and \
                    sum('comment' not in a.type for a in field(n, 'arguments').named_children) == arity:
                self.send(n, ref[0], kind, 'os.File.' + method, False)
                return True
        elif not obj and method in ('len', 'cap', 'clear', 'delete', 'copy'):
            if self.local(method, n) or method in self.imports or binding(method):
                return
            args = [a for a in field(n, 'arguments').named_children if 'comment' not in a.type]
            if len(args) != (2 if method in ('delete', 'copy') else 1):
                return
            for i, arg in enumerate(args if method == 'copy' else args[:1]):
                ref = self.operand(arg)
                if not ref:
                    continue
                value, category, direct = ref
                if category == 'map' and method in ('len', 'clear', 'delete') or \
                        category == 'slice' and method in ('len', 'cap', 'clear', 'copy'):
                    self.send(arg, value, 'read' if method in ('len', 'cap') or i else 'write', method, direct, n)

    def access(self, n):
        ref = self.operand(n)
        if not ref:
            return
        value, category, direct = ref
        base = outer(n)
        parent = base.parent
        if self.java and category == 'array' and parent.type == 'field_access' and \
                field(parent, 'object') == base and text(field(parent, 'field')) == 'length':
            self.send(n, value, 'read', 'length', direct, parent)
            return
        indexed = parent.type in ('index_expression', 'array_access') and \
            base == (field(parent, 'operand') or field(parent, 'array'))
        if indexed:
            if category not in (('array',) if self.java else ('array', 'pointer_array', 'map', 'slice')):
                return
            base = outer(parent)
            parent = base.parent
            # A nested index accesses the retrieved element, which may be
            # shared independently of the field that supplied it.
            while parent.type in ('index_expression', 'array_access') and \
                    base == (field(parent, 'operand') or field(parent, 'array')):
                direct = False
                base = outer(parent)
                parent = base.parent
        elif not direct and n.type not in ('selector_expression', 'field_access'):
            return
        expression = base
        if parent.type == 'expression_list':
            base, parent = parent, parent.parent
        if parent.type in ('assignment_statement', 'assignment_expression') and field(parent, 'left') == base:
            operator = text(field(parent, 'operator'))
        elif parent.type in ('range_clause', 'receive_statement') and field(parent, 'left') == base and \
                any(c.type == '=' for c in parent.children):
            operator = '='
        elif parent.type in ('inc_statement', 'dec_statement', 'update_expression'):
            operator = next(c.type for c in parent.children if c.type in ('++', '--'))
        else:
            operator = None
        if operator:
            if not self.java and category == 'array' and 'owner' in value:
                return  # Go array arguments are copies. Slices and array pointers are shared.
            if self.copy and (not indexed or category == 'array'):
                # A value receiver can replace its own copy of a map/slice
                # header. Subsequent indexed writes need no longer be shared.
                block = parent.parent.parent if parent.parent.type == 'statement_list' else None
                if self.receiver(field(n, 'operand'), True) == 'direct':
                    self.rebindings[value['symbol']].append((block, parent.end_byte))
                return
            if not indexed and self.fn.type == 'constructor_declaration' and value['symbol'] not in self.initialized:
                self.initialized.add(value['symbol'])
                if operator == '=' and parent.parent.type == 'expression_statement' and \
                        parent.parent.parent.type == 'constructor_body':
                    return
            self.send(n, value, 'write', ('[]' if indexed else '') + operator, direct, parent)
            return
        # Only value positions count. In particular the field in x.f.m(),
        # x.f.g, &x.f, or an alias declaration is not a separate business read.
        if parent.type in ('field_access', 'selector_expression', 'method_invocation', 'call_expression',
                           'method_reference', 'class_literal') or \
                n in parent.children_by_field_name('name') or \
                parent.type == 'unary_expression' and text(field(parent, 'operator')) == '&' or \
                parent.type == 'short_var_declaration' and field(parent, 'left') == base:
            return
        if not indexed and category != 'value' and \
                parent.type not in ('range_clause', 'enhanced_for_statement', 'binary_expression'):
            return
        if self.java and n.type == 'identifier' and not indexed and parent.type not in (
                'binary_expression', 'unary_expression', 'ternary_expression', 'return_statement',
                'assignment_expression', 'variable_declarator', 'argument_list', 'array_access',
                'cast_expression', 'assert_statement', 'if_statement', 'while_statement', 'do_statement',
                'enhanced_for_statement', 'for_statement', 'array_initializer', 'dimensions_expr',
                'instanceof_expression', 'switch_expression', 'throw_statement', 'lambda_expression'):
            return
        if parent.type == 'enhanced_for_statement' and category != 'array':
            direct = False
        self.send(n, value, 'read', '[]' if indexed else '.', direct, expression)
