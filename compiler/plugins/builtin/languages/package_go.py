"""Go type shapes and selector lookup within one source directory and package."""
from collections import defaultdict
from typing import NamedTuple

from graph import cst_fingerprint
from package_flow import unwrap
from package_go_branches import Branches, PREDECLARED
from package_go_channels import Channels, direction
from package_go_generics import declaration, target as instantiated
from package_go_sort import Sorting
from package_go_once import Once
from package_go_state import PackageState
from package_types import GO_COLLECTIONS, go_name, type_parameters
from syntax import field, text


# Go searches its standard library before any workspace package. The
# package binder models only bare source-root imports, without a module
# graph. Never let a coincident directory or package clause prove a
# standard-library call has a local implementation.
STANDARD = frozenset("""
    C arena bufio builtin bytes cmp context crypto embed encoding errors expvar flag fmt hash html
    image io iter log maps math mime net os path plugin reflect regexp runtime slices sort strconv
    strings structs sync syscall testing time unicode unique unsafe weak
""".split())

# A standard File interface promises a smaller method set than *os.File.
# Keep that distinction through locals, returns and parameter transfers.
FS_TYPES = {'FS', 'ReadDirFS', 'ReadFileFS', 'StatFS', 'GlobFS', 'SubFS', 'ReadLinkFS'}


class Selection(NamedTuple):
    target: str | None
    nested: tuple | None = None
    pointer: bool = False
    indirect: bool = False
    promoted: tuple = ()


class GoTypes:
    def __init__(self):
        self.state = PackageState()
        self.branches = Branches()
        self.channels = Channels(self.branches)
        self.sorting = Sorting()
        self.once = Once()
        self.instances = {}
        self.specs = {}
        self.members = defaultdict(lambda: defaultdict(list))
        self.embedded = defaultdict(list)
        self.methods = defaultdict(lambda: defaultdict(list))
        self.cache = {}
        self.initializers = {}
        self.aliases = {}
        self.changed = defaultdict(set)
        self.generics = {}
        self.returned_instances = {}

    def register_generic(self, target, fn, package, imports):
        if not (params := declaration(fn)):
            return
        self.generics[target] = params
        typ = field(fn, 'result')
        while typ and typ.type in ('pointer_type', 'parenthesized_type'):
            typ = typ.named_children[-1]
        name = go_name(typ) if typ else ''
        key = (*package, name)
        spec = self.specs.get(key)
        if spec and name not in type_parameters(fn) and name not in imports and \
                field(spec[0], 'type').type == 'struct_type':
            self.returned_instances[target] = key

    def observe_alias_write(self, package, n):
        """Disqualify an API alias on replacement or escape of its address.

        This prepass also covers closures and initializers in other files.
        A shadow may suppress a candidate but can never prove a contract.
        """
        if n.type == 'unary_expression':
            if text(field(n, 'operator')) != '&':
                return
            names = [field(n, 'operand')]
        else:
            left = field(n, 'left')
            if not left or not any(c.type == '=' for c in n.children):
                return
            names = left.named_children
        for name in names:
            name = unwrap(name)
            if name and name.type == 'identifier':
                self.changed[package].add(text(name))

    def record_alias(self, target, decl, imports, name, package):
        self.branches.constants.register(target, decl, imports, name)
        value = self.initializer(decl, name)
        typ = field(decl, 'type')
        # The fallback shape "value" also includes opaque structs. Only a
        # predeclared scalar or an untyped literal proves a by-value input.
        if typ and typ.type == 'type_identifier':
            base = text(typ)
            if base in PREDECLARED and base not in ('any', 'error') and base not in imports and \
                    '.' not in imports and (*package, base) not in self.specs:
                self.state.scalars.add(target)
        elif not typ and value and value.type in ('int_literal', 'float_literal', 'imaginary_literal',
                                                   'rune_literal', 'interpreted_string_literal', 'raw_string_literal'):
            self.state.scalars.add(target)
        if not typ and value and value.type == 'call_expression' and text(field(value, 'function')) == 'make':
            typ = next(iter(arguments(value)), None)
        self.branches.channel(target, typ, imports)
        self.once.global_slot(target, field(decl, 'type'), value, imports)
        # Exported variables can be replaced through a qualified selector.
        if name[:1].isupper():
            return
        if value and value.type == 'selector_expression':
            module = imports.get(text(field(value, 'operand')))
            if module:
                self.aliases[target] = module + '.' + text(field(value, 'field'))

    def api_alias(self, uses, n, name):
        if name in self.changed[uses.package] or name in uses.hidden or name in uses.imports:
            return
        row = uses.local(name, n)
        if row:
            shape = row.shape or {}
            chain = shape.get('chain', ())
            if shape.get('module') and len(chain) == 1 and set(chain[0]) == {'name'} and \
                    not any(uses.imports.get(root) == shape['module'] for root in uses.hidden):
                return shape['module'] + '.' + chain[0]['name']
            return
        if self.aliases and (item := uses.binding(name)) and item['target'] in self.aliases:
            uses.g.depend(uses.caller, item['target'])
            return self.aliases[item['target']]

    def declare(self, key, n, imports):
        self.specs[key] = None if key in self.specs else (n, imports)

    def describe(self, typ, package, imports, hidden, evidence=None):
        """Keep a shape per level, e.g. map -> slice -> value, including named types."""
        parts, seen, distinct = [], set(), False
        while typ:
            kind = typ.type
            if kind == 'parenthesized_type':
                typ = typ.named_children[0]
                continue
            if kind == 'channel_type':
                parts.append(direction(typ))
                break
            if kind in GO_COLLECTIONS:
                parts.append(GO_COLLECTIONS[kind])
                distinct = False
                typ = field(typ, 'element') or field(typ, 'value')
                continue
            raw = go_name(typ)
            if raw and raw not in hidden and (*package, raw) in self.specs:
                entry = self.specs[*package, raw]
                if not entry or raw in seen:
                    break
                seen.add(raw)
                spec, imports = entry
                distinct |= spec.type != 'type_alias'
                hidden = type_parameters(spec)
                if evidence is not None:
                    evidence.append(cst_fingerprint(spec).encode())
                typ = field(spec, 'type')
                continue
            base = typ.named_children[-1] if kind == 'pointer_type' else typ
            if base.type == 'qualified_type' and not distinct:
                module, name = text(field(base, 'package')), text(field(base, 'name'))
                path = imports.get(module) if module not in hidden else None
                if path == 'os' and name == 'File':
                    parts.append('file')
                elif path == 'io/fs' and kind != 'pointer_type' and name in ('File', 'ReadDirFile'):
                    parts.extend(('file', name))
                elif path == 'io/fs' and kind != 'pointer_type' and name in FS_TYPES:
                    parts.extend(('path', name))
                else:
                    parts.append('reference' if kind == 'pointer_type' else 'value')
            elif kind == 'pointer_type' and base.type == 'array_type':
                parts.append('pointer_array')
                typ = field(base, 'element')
                continue
            elif kind in ('pointer_type', 'interface_type', 'function_type'):
                parts.append('reference')
            elif raw == 'string' and raw not in hidden:
                parts.append('string')
            else:
                parts.append('value')
            break
        return tuple(parts) or ('value',)

    def initializer(self, n, name):
        if n not in self.initializers:
            names = n.children_by_field_name('name')
            values = field(n, 'value')
            parts = [v for v in values.named_children if 'comment' not in v.type] if values else []
            # One multi-result call supplies no syntactic initializer per slot.
            self.initializers[n] = dict(zip(map(text, names), parts)) if len(parts) == len(names) else {}
        return unwrap(self.initializers[n].get(name))

    def global_shape(self, n, package, imports, name, evidence):
        typ = field(n, 'type')
        if not typ:
            value = self.initializer(n, name)
            if value and value.type in ('interpreted_string_literal', 'raw_string_literal'):
                return ('string',)
            if value and value.type == 'composite_literal':
                typ = field(value, 'type')
            if value and value.type == 'call_expression' and text(field(value, 'function')) == 'make':
                typ = next(iter(arguments(value)), None)
        return self.describe(typ, package, imports, (), evidence)

    def embedded_value(self, key, decl, hidden):
        # A by-value embedded struct declares a field named for its type.
        # Returning the entire value reads that field, while projection
        # through it continues to select the actual nested member.
        typ = field(decl, 'type')
        name = go_name(typ)
        spec = self.specs.get((*key[:2], name))
        if name and name not in hidden and spec and field(spec[0], 'type').type == 'struct_type' and \
                not any(c.type == '*' for c in decl.children):
            return field(typ, 'type') or typ

    def add_field(self, key, decl, member=None, target=None):
        typ = field(decl, 'type')
        if target and (spec := self.specs.get(key)):
            if typ.type == 'channel_type':
                self.branches.channel(target, typ, spec[1], key)
            if typ.type in ('pointer_type', 'qualified_type'):
                self.once.remember(target, typ, spec[1], type_parameters(spec[0]))
        pointer = typ.type == 'pointer_type' or any(c.type == '*' for c in decl.children)
        base = typ.named_children[-1] if typ.type == 'pointer_type' else typ
        if base.type == 'generic_type':
            base = field(base, 'type')
        name = go_name(base)
        child = (*key[:2], name) if name else None
        selection = Selection(target, child, pointer)
        if not decl.children_by_field_name('name'):
            # The embedded type's own name is selectable even if it promotes
            # no known members. A qualified external type stays unresolved.
            member = name or text(field(base, 'name'))
            self.embedded[key].append(selection)
        self.members[key][member].append(selection)

    def resolve(self, key, member):
        pair = key, member
        if pair not in self.cache:
            self.cache[pair] = self._lookup(key, member)
        return self.cache[pair]

    def local_declaration(self, uses, block, name, n, value):
        """Remember a syntactically named local type, not its runtime identity."""
        typ = field(n, 'type')
        value = unwrap(value)
        if not typ and value:
            if value.type in ('call_expression', 'type_conversion_expression'):
                key = self.returned_instances.get(instantiated(uses, value))
                if key:
                    self.instances[block, name] = key
            if value.type == 'unary_expression' and text(field(value, 'operator')) == '&':
                value = unwrap(field(value, 'operand'))
            if value and value.type == 'composite_literal':
                typ = field(value, 'type')
            elif value and value.type == 'call_expression':
                method = text(field(value, 'function'))
                if method in ('make', 'new') and builtin(uses, method, value):
                    args = arguments(value)
                    typ = args[0] if args else None
        if typ:
            base = typ.named_children[-1] if typ.type == 'pointer_type' else typ
            ident = go_name(base)
            key = (*uses.package, ident)
            spec = self.specs.get(key)
            if spec and ident not in uses.hidden and not uses.local(ident, n) and \
                    ident not in uses.imports and field(spec[0], 'type').type == 'struct_type':
                self.instances[block, name] = key
                if self.once.pointers and value and value.type == 'composite_literal':
                    self.once.initializers[block, name, n.end_byte] = field(value, 'body')
        if typ and typ.type in ('pointer_type', 'qualified_type'):
            self.once.local_slot((block, name), typ, n, value, uses)
        self.channels.local(uses, block, name, typ, value)

    def local_member(self, uses, obj, name):
        obj = unwrap(obj)
        if obj and obj.type == 'identifier' and (row := uses.local(text(obj), obj)):
            key = self.instances.get((row.block, text(obj)))
            if key and (item := self.resolve(key, name)):
                return item.target

    def _lookup(self, root, name):
        # Go promotes the unique shallowest selection. Keep multiplicity
        # when two paths meet at one type, including a diamond through *T.
        level, seen = {root: (False, False, ())}, set()
        while level:
            seen.update(level)
            new, found = {}, None
            for key, (pointer, multiple, prefix) in level.items():
                entry = self.specs.get(key)
                if not entry:
                    return
                spec, _ = entry
                typ = field(spec, 'type')
                if typ.type == 'interface_type' or go_name(typ):
                    # Such a type can contribute unknown fields or methods.
                    return
                candidates = self.members[key].get(name, []) + self.methods[key].get(name, [])
                if candidates:
                    if len(candidates) > 1 or multiple or found:
                        return
                    item = candidates[0]
                    found = item._replace(indirect=pointer, promoted=prefix)
                for item in self.embedded[key]:
                    if item.nested not in seen:
                        step = item.nested[-1] if item.nested else None
                        new[item.nested] = (pointer or item.pointer, multiple or item.nested in new, (*prefix, step))
            if found:
                return found
            level = new


def arguments(n):
    return [a for a in field(n, 'arguments').named_children if 'comment' not in a.type]


def builtin(uses, name, n):
    return not (uses.local(name, n) or name in uses.hidden or name in uses.imports or '.' in uses.imports or
                uses.binding(name) or (*uses.package, name) in uses.go.specs)


def container_effects(uses, n, method):
    if method not in ('len', 'cap', 'clear', 'delete', 'copy', 'append') or not builtin(uses, method, n):
        return
    args = arguments(n)
    if method == 'append':
        if len(args) < 2:
            return
    elif len(args) != (2 if method in ('delete', 'copy') else 1):
        return
    spread = method == 'append' and len(args) == 2 and args[1].type == 'variadic_argument'
    for i, arg in enumerate(args if method == 'copy' or spread else args[:1]):
        ref = uses.operand(arg.named_children[0] if i and spread else arg)
        if not ref:
            continue
        category = ref.category
        if category == 'map' and method in ('len', 'clear', 'delete') or \
                category == 'slice' and method in ('len', 'cap', 'clear', 'copy', 'append'):
            # append may grow the backing array and leave the old one intact.
            effect = 'read' if method in ('len', 'cap') or i else 'write'
            role = 'source' if effect == 'read' else 'destination'
            uses.send(n, ref, effect, method, ref.direct and (method != 'append' or i == 1), argument=arg,
                      contract=dict(basis='intrinsic', role=role))
