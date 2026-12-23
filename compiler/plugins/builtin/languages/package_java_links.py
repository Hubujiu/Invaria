"""Open Java method candidates on source-visible instances and enclosing classes."""
from typing import NamedTuple

from package_flow import interface_method, unwrap
from package_java_overloads import select
from package_types import java_owner, modifiers, qualified, type_parameters
from syntax import field, first, text


# Members inherited even by a class without an explicit extends clause.
OBJECT_METHODS = {'clone', 'equals', 'finalize', 'getClass', 'hashCode', 'notify', 'notifyAll', 'toString', 'wait'}


class Frame(NamedTuple):
    key: str
    node: object
    instance: bool
    implicit: bool


def classes(uses, container, package):
    instance, implicit = True, True
    node = uses.fn
    while node:
        if node.type == 'class_declaration':
            owner = java_owner(node)
            if not owner:
                return  # A local type does not share the surrounding class namespace.
            yield Frame(qualified(package, owner), node, instance, implicit)
            if field(node, 'superclass') or field(node, 'interfaces'):
                implicit = False  # An inherited member could shadow a lexical owner.
        elif node.type == 'object_creation_expression' and first(node, 'class_body'):
            yield Frame(container, node, instance, implicit)
            if not interface_method(node, uses.imports):
                implicit = False
        if node.type in ('method_declaration', 'field_declaration', 'class_declaration') and 'static' in modifiers(node):
            instance = False
        if node.type == 'static_initializer':
            instance = False
        node = node.parent


class JavaScope:
    def __init__(self, uses, scope, index, container):
        self.uses, self.index = uses, index
        root = uses.fn
        while root.parent:
            root = root.parent
        pkg = first(root, 'package_declaration')
        self.package = text(pkg.named_children[-1]) if pkg else ''
        self.frames = list(classes(uses, container, self.package))
        self.unique_classes = all(self.known(frame.key) for frame in self.frames if frame.node.type == 'class_declaration')
        self.type_parameters = set(uses.hidden - index.hidden.get(container, set()))
        self.type_parameters.update(type_parameters(uses.fn))
        self.locals = {}
        self.field_maps = {}
        self.writes = {}
        if scope.parent:
            outer = scope.parent.uses.java_scope
            self.type_parameters.update(outer.type_parameters)
            self.locals.update(outer.locals)
            self.writes.update({name: list(nodes) for name, nodes in outer.writes.items()})
        for frame in self.frames:
            self.type_parameters.update(type_parameters(frame.node))
        params = field(uses.fn, 'parameters')
        for param in params.named_children if params else ():
            name = field(param, 'name')
            if param.type == 'spread_parameter' and (decl := first(param, 'variable_declarator')):
                name = field(decl, 'name')
            if name:
                self.locals[scope.body, 0, text(name)] = param
        for n in scope.nodes():
            if n.type in ('variable_declarator', 'resource') and (name := field(n, 'name')):
                self.locals[None, n.end_byte, text(name)] = n
            elif n.type == 'assignment_expression' and text(field(n, 'operator')) == '=':
                left = field(n, 'left')
                self.locals[None, n.end_byte, text(left)] = n
                if left and left.type in ('field_access', 'identifier'):
                    name = text(field(left, 'field') or left)
                    self.writes.setdefault(name, []).append(left)

    def known(self, key):
        rows = self.index.types.get(key, ())
        if len(rows) == 1:
            _, package, name, _, _ = rows[0]
            if (package or not self.package) and self.index.package_types[package][name.partition('.')[0]] <= 1:
                return key

    def declared_type(self, typ, owner=None):
        if not typ:
            return
        raw = text(typ.named_children[0] if typ.type == 'generic_type' else typ)
        head, sep, tail = raw.partition('.')
        frames, hidden, parameters = self.frames, self.uses.hidden, self.type_parameters
        if owner:
            # A member's type belongs to its declaration. An inner class
            # can introduce a new type with exactly the same spelling.
            frames = frames[next(i for i, frame in enumerate(frames) if frame.key == owner):]
            hidden = self.index.hidden.get(owner, set())
            parameters = {name for frame in frames for name in type_parameters(frame.node)}
        if head in parameters or self.uses.local(head, typ):
            return
        for frame in frames:
            if not frame.implicit:
                return
            if frame.key+'.'+head in self.index.types:
                return self.known(frame.key+'.'+raw)
            if frame.key.rpartition('.')[2] == head:
                return self.known(frame.key+sep+tail)
        if head in hidden:
            return
        if head in self.uses.imports:
            return self.known(self.uses.imports[head]+sep+tail)
        local = qualified(self.package, raw)
        if local in self.index.types:
            return self.known(local)
        if sep:
            return self.known(raw)

    def members(self, frame):
        if frame.key not in self.field_maps:
            body = field(frame.node, 'body') or first(frame.node, 'class_body')
            self.field_maps[frame.key] = {
                text(field(var, 'name')): var for decl in body.named_children if decl.type == 'field_declaration'
                for var in decl.children_by_field_name('declarator')
            } if body else {}
        return self.field_maps[frame.key]

    def enclosing_this(self, n):
        if n and n.type == 'field_access' and text(field(n, 'field')) == 'this':
            name = text(field(n, 'object'))
            head = name.partition('.')[0]
            if not self.unique_classes or head in self.type_parameters or self.uses.local(head, n):
                return
            for frame in self.frames:
                lexical = java_owner(frame.node)
                if frame.instance and lexical and (name in (frame.key, lexical) or lexical.endswith('.'+name)):
                    # A member type introduced by an intervening class can
                    # hide the short qualifier even through inheritance.
                    if head in self.uses.hidden and head not in self.index.hidden.get(frame.key, ()):
                        return
                    return frame.key

    def member(self, n):
        if n.type == 'identifier' and not self.uses.local(text(n), n):
            name, owner = text(n), None
        elif n.type == 'field_access':
            obj = unwrap(field(n, 'object'))
            owner = self.frames[0].key if self.frames and self.uses.receiver(obj) else self.enclosing_this(obj)
            if not owner:
                return None, None
            name = text(field(n, 'field'))
        else:
            return None, None
        for frame in self.frames:
            if not frame.instance or (owner != frame.key if owner else not frame.implicit):
                continue
            var = self.members(frame).get(name)
            if var:
                if 'static' in modifiers(var.parent):
                    break
                return frame.key, var
            if not owner and frame.node.type == 'object_creation_expression':
                # A method-local anonymous class can capture parameters
                # and locals that precede enclosing instance fields.
                decl = frame.node.parent
                if decl.type != 'variable_declarator' or decl.parent.type != 'field_declaration':
                    break
        return None, None

    def outer_field(self, n):
        owner, var = self.member(n)
        if owner and owner != self.frames[0].key and self.unique_classes:
            return self.index.members.get(owner, {}).get(text(field(var, 'name')))

    def parameter_type(self, n, depth=0):
        """A parameter or an unchanged local copy of the same declared type."""
        n = unwrap(n)
        if not n or n.type != 'identifier' or depth > 8:
            return
        name = text(n)
        row = self.uses.local(name, n)
        if not row or not row.value or not row.value.get('owner') or row.alternatives:
            return
        decl = self.locals.get((None if row.offset else row.block, row.offset, name))
        if not decl or field(decl, 'dimensions'):
            return
        if decl.type == 'formal_parameter':
            return self.declared_type(field(decl, 'type'))
        if decl.type == 'variable_declarator':
            source = self.parameter_type(field(decl, 'value'), depth+1)
            typ = field(decl.parent, 'type')
            if source and (text(typ) == 'var' or self.declared_type(typ) == source):
                return source

    def parameter_field(self, n):
        # Field selection uses the declared class. A receiver's runtime
        # implementation cannot select a hidden field on a subclass.
        if n.type != 'field_access' or not (owner := self.parameter_type(field(n, 'object'))):
            return
        member = text(field(n, 'field'))
        target = self.index.members.get(owner, {}).get(member)
        if not target:
            return
        _, package, name, body, _ = self.index.types[owner][0]
        var = self.members(Frame(owner, body.parent, True, True)).get(member)
        if not var:
            return
        flags = modifiers(var.parent)
        if 'private' in flags and (not self.frames or self.frames[-1].key != qualified(package, name.partition('.')[0])):
            return
        if package != self.package and ('public' not in flags or 'public' not in modifiers(body.parent)):
            return
        return target, var

    def receiver(self, n, depth=0):
        n = unwrap(n)
        if not n or depth > 8:
            return
        if self.uses.receiver(n) and self.frames and self.frames[0].instance:
            return self.frames[0].key
        if owner := self.enclosing_this(n):
            return owner
        if n.type == 'object_creation_expression' and not first(n, 'class_body'):
            return self.declared_type(field(n, 'type'))
        if n.type == 'identifier' and (row := self.uses.local(text(n), n)):
            decl = self.locals.get((None if row.offset else row.block, row.offset, text(n)))
            if not decl:
                return
            value = unwrap(field(decl, 'right') if decl.type == 'assignment_expression' else field(decl, 'value'))
            if value and value.type == 'object_creation_expression':
                return self.receiver(value, depth+1)
            if decl.type == 'assignment_expression':
                return  # Opaque replacement never recovers the original class.
            typ = field(decl.parent if decl.type == 'variable_declarator' else decl, 'type')
            if text(typ) == 'var':
                return self.receiver(value, depth+1)
            return self.declared_type(typ)
        owner, var = self.member(n)
        if owner:
            if owner != self.frames[0].key:
                # A receiver can keep its declared method when its captured
                # field changes. Retain the declaration as review evidence.
                target = self.index.members.get(owner, {}).get(text(field(var, 'name')))
                if not target or not self.unique_classes:
                    return
                self.uses.g.depend(self.uses.caller, target)
            writes = self.writes.get(text(field(var, 'name')), ())
            if any(self.member(left) == (owner, var) for left in writes):
                return  # A replacement can dispatch to a different override.
            initial = unwrap(field(var, 'value'))
            if initial and initial.type == 'object_creation_expression':
                if not first(initial, 'class_body'):
                    return self.declared_type(field(initial, 'type'), owner)
                return
            return self.declared_type(field(var.parent, 'type'), owner)

    def shadows_import(self, name, definitions):
        # A lexical declaration wins over a static import. Suppress the
        # imported link even when the local overload cannot be selected.
        for frame in self.frames[1:]:
            key = frame.key + '.' + name
            if key in self.index.declarations.incomplete or any(
                    target in self.index.declarations.functions for target, _ in definitions.get(key, ())):
                return True
        return False

    def candidate(self, n, obj, method, definitions, arities, lookup):
        """A unique declaration supplies an open candidate at this call site."""
        qualified_static = nested = False
        incomplete = self.index.declarations.incomplete
        if anonymous := self.uses.anonymous_object(obj):
            members = [(ident, False) for ident in self.uses.anonymous[anonymous].get(method, ())]
        elif obj:
            owner = self.receiver(obj)
            if not owner and obj.type in ('identifier', 'field_access') and not self.uses.bound_root(obj, n):
                members = lookup(text(obj)+'.'+method)
                qualified_static = True
                if not members and (owner := self.declared_type(obj)):
                    # A member class can hide a package or wildcard import.
                    # Its method is not a resolved package-level call.
                    members = definitions.get(owner+'.'+method, ())
                    nested = True
            elif not owner or not self.known(owner) and not (
                    self.frames and self.frames[0].key == owner and self.frames[0].node.type == 'object_creation_expression'):
                return
            else:
                members = definitions.get(owner+'.'+method, ())
            if owner and owner+'.'+method in incomplete:
                return
        else:
            if self.uses.local(method, n):
                return
            for i, frame in enumerate(self.frames):
                key = frame.key + '.' + method
                if not frame.implicit or key in incomplete or i and (not self.unique_classes or method in OBJECT_METHODS):
                    return
                members = definitions.get(key, ())
                if members:
                    if frame.node.type == 'class_declaration' and not self.known(frame.key):
                        return
                    break
            else:
                return
        target = select(self, n, [ident for ident, _ in members])
        if not target:
            return
        static = dict(members)[target]
        # A lone fixed-arity static call has its own independently checked
        # link. Neither varargs nor an overload can establish that link.
        if static:
            if obj and not qualified_static:
                return
            if nested or len(members) > 1 or arities.get(target) is None or not obj and i:
                return target
        elif not qualified_static and (obj or frame.instance):
            return target
