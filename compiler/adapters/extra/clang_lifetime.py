"""C++ object lifetimes visible through the pinned CIndex interface.

CIndex exposes explicit constructor expressions and destructor definitions,
but no call cursor for a local object's destruction. Anchor that call at the
declaration that owns the object. Do not infer a call to a hidden subobject
constructor or destructor from the enclosing type alone.
"""

import clang.cindex as c

from clang_proofs import dynamic, exact_objects, file_of, final, literal_index, spelling_token, strip


K = c.CursorKind
T = c.TypeKind
special = {K.CONSTRUCTOR, K.DESTRUCTOR}
watch = {K.VAR_DECL, K.INIT_LIST_EXPR, K.CALL_EXPR, K.CXX_DELETE_EXPR, K.CONSTRUCTOR, K.LAMBDA_EXPR}
transparent = {K.UNEXPOSED_EXPR, K.PAREN_EXPR, K.CXX_FUNCTIONAL_CAST_EXPR}
specialized = c.conf.lib.clang_getSpecializedCursorTemplate


def name(decl):
    owner = decl.semantic_parent
    return (owner.displayname if owner.type.get_num_template_arguments() >= 0 else owner.spelling) + '::' + decl.spelling


def record(typ):
    typ = typ.get_canonical()
    while typ.kind == T.CONSTANTARRAY and typ.element_count:
        typ = typ.element_type
    if typ.kind == T.RECORD:
        return typ.get_declaration().get_definition()


def temporary(path):
    # A result object materialized directly into a named variable or heap
    # allocation belongs to that storage. A const reference can extend a
    # temporary's lifetime but never materializes a new object itself.
    for parent, _ in reversed(path[:-1]):
        if parent.kind in transparent:
            continue
        if parent.kind == K.VAR_DECL:
            return parent.type.get_canonical().kind in (T.LVALUEREFERENCE, T.RVALUEREFERENCE)
        return parent.kind not in (K.RETURN_STMT, K.CXX_NEW_EXPR, K.CONSTRUCTOR, K.FIELD_DECL,
                                   K.INIT_LIST_EXPR, K.PARM_DECL, K.CXX_UNARY_EXPR)
    return False


def unevaluated(path):
    for (parent, _), (child, _) in zip(path, path[1:]):
        if parent.kind in (K.TYPE_ALIAS_DECL, K.TYPEDEF_DECL):
            return True
        if (parent.kind == K.VAR_DECL and child.extent.end.offset <= parent.location.offset and
                file_of(child.location) == file_of(parent.location) and 'decltype(' in parent.type.spelling):
            return True
        if parent.kind in (K.CXX_UNARY_EXPR, K.CXX_TYPEID_EXPR) and (expr := strip(child)):
            # typeid of a polymorphic glvalue can execute. Only omit a
            # prvalue of a directly named class, never a reference cast.
            if expr.kind == K.CALL_EXPR and expr.referenced and expr.referenced.kind == K.CONSTRUCTOR:
                return True
            if expr.kind == K.CXX_FUNCTIONAL_CAST_EXPR:
                ref = next(expr.get_children(), None)
                if (ref and ref.kind == K.TYPE_REF and ref.referenced and
                        ref.referenced.kind in (K.CLASS_DECL, K.STRUCT_DECL)):
                    return True
        if parent.kind == K.CXX_UNARY_EXPR:
            # sizeof(expr), noexcept(expr). A VLA bound inside a type operand
            # can execute, so do not suppress an unrecognized unary context.
            if child.kind == K.PAREN_EXPR or parent.type.get_canonical().kind == T.BOOL:
                return True
    return False


class Lifetimes:
    """Keep cursors for this translation unit only."""

    def __init__(self, files, binary, unary):
        self.files, self.binary, self.unary = files, binary, unary
        self.classes = {}
        self.implicit = {}
        self.instances = {}
        self.scheduled = set()
        self.direct = set()

    def schedule(self, decl):
        # CIndex omits implicitly instantiated method bodies from the normal
        # TU traversal. Only visit an actual definition of the selected USR.
        # A missing or over-budget body stays unresolved in the normal linker.
        key = decl.get_usr()
        if (not key or key in self.direct or key in self.scheduled or
                len(self.scheduled) >= 256 or not specialized(decl)):
            return
        definition = decl.get_definition()
        if (self.project(definition) and definition.get_usr() == key and
                any(n.kind in (K.COMPOUND_STMT, K.CXX_TRY_STMT) for n in definition.get_children())):
            self.instances[key] = definition
            self.scheduled.add(key)

    def members(self, cls):
        if not self.project(cls):
            return ()
        if cls not in self.classes:
            # A template instance can have an empty cursor even if C++ must
            # run cleanup. Use the pattern only to flag possible hidden work,
            # never as the callee of a resolved destructor edge.
            pattern = specialized(cls) if cls.type.get_num_template_arguments() >= 0 else None
            source = pattern if pattern and pattern.location == cls.location else cls
            self.classes[cls] = [x for x in source.get_children() if x.kind in
                                 (K.FIELD_DECL, K.CXX_BASE_SPECIFIER, K.DESTRUCTOR, K.CONSTRUCTOR)]
        return self.classes[cls]

    def project(self, cls):
        return cls and file_of(cls.location) in self.files

    def layout(self, cls):
        return cls and (self.project(cls) or cls.type.get_num_template_arguments() > 0)

    def effect(self, field):
        # Literal defaults and plain value reads need no hidden call edge.
        for i, n in enumerate(field.walk_preorder()):
            if i >= 256 or n.kind in (K.CALL_EXPR, K.CXX_NEW_EXPR, K.CXX_DELETE_EXPR, K.COMPOUND_ASSIGNMENT_OPERATOR):
                return True
            if n.kind == K.UNARY_OPERATOR and self.unary(n) in ('++', '--'):
                return True
            if n.kind == K.BINARY_OPERATOR and self.binary(n) == '=':
                return True
        return False

    def explicit(self, cls, init):
        """Subobjects whose initializer is explicitly visible at this site."""
        if init.kind == K.CONSTRUCTOR:
            used = set()
            member = False
            for child in init.get_children():
                if child.kind == K.MEMBER_REF and child.referenced:
                    used.add(child.referenced)
                # A field of the same type as a base can be initialized
                # explicitly while the base is still default constructed.
                if not member and child.kind == K.CALL_EXPR and child.referenced and child.referenced.kind == K.CONSTRUCTOR:
                    target = child.referenced.semantic_parent.get_definition()
                    if target == cls:  # delegating constructor
                        return None
                    used.add(target)
                member = child.kind == K.MEMBER_REF
            return used
        if init.kind != K.INIT_LIST_EXPR:
            return set()
        # Positional, scalar members only. Brace elision, anonymous members
        # and designated initializers do not have a one-to-one slot mapping.
        fields = [x for x in self.members(cls) if x.kind in (K.FIELD_DECL, K.CXX_BASE_SPECIFIER)]
        if cls.kind == K.UNION_DECL or any(x.kind != K.FIELD_DECL or not x.spelling or
                x.type.get_canonical().kind in (T.RECORD, T.CONSTANTARRAY) for x in fields):
            return set()
        values = list(init.get_children())
        if any(v.type.kind == T.VOID for v in values):
            return set()
        return set(fields[:len(values)])

    def hidden(self, cls, init=None, *, transfer=None):
        """Look for implicit subobject work that CIndex has not materialized."""
        skip = self.explicit(cls, init) if init else set()
        if skip is None:
            return
        key = cls, transfer or ('init' if init else 'destroy')
        if skip:
            return self.subobjects(*key, skip)
        if key not in self.implicit:
            self.implicit[key] = self.subobjects(*key, skip)
        return self.implicit[key]

    def subobjects(self, cls, phase, skip):
        init = phase == 'init'
        transfer = phase in ('copy', 'move')
        stack = [cls]
        seen = set()
        while stack:
            owner = stack.pop()
            if owner in seen:
                continue
            seen.add(owner)
            if len(seen) > 64:
                return owner
            # clang_Type_visitFields exposes instantiated fields and closure
            # captures even where there are no field cursors. Arrays own their
            # elements. Pointers and references never copy the pointee.
            members = self.members(owner)
            if owner.type.get_num_template_arguments() > 0 or (transfer and not members):
                for field in owner.type.get_fields():
                    if field not in skip and self.layout(child := record(field.type)):
                        stack.append(child)
            for node in members:
                if node.kind in special:
                    # CIndex exposes an empty defaulted constructor, without
                    # the selected member overloads. A move can fall back to
                    # a copy. Point at the owning type, never guess an edge.
                    if (transfer and node.kind == K.CONSTRUCTOR and not node.is_default_method() and
                            not node.is_deleted_method() and
                            (node.is_copy_constructor() or (phase == 'move' and node.is_move_constructor()))):
                        return owner
                    if not node.is_default_method() and (
                            (init and owner != cls and node.kind == K.CONSTRUCTOR and node.is_default_constructor()) or
                            (phase == 'destroy' and node.kind == K.DESTRUCTOR and node.semantic_parent != cls)):
                        return node
                    continue
                if owner == cls and node in skip:
                    continue
                if init and node.kind == K.FIELD_DECL and self.effect(node):
                    return node
                child = record(node.type)
                if self.layout(child) and not (owner == cls and node.kind == K.CXX_BASE_SPECIFIER and child in skip):
                    stack.append(child)
                elif node.kind == K.CXX_BASE_SPECIFIER and node.type.get_canonical().kind == T.UNEXPOSED:
                    for i in range(owner.type.get_num_template_arguments()):
                        candidate = record(owner.type.get_template_argument_type(i))
                        if self.project(candidate):
                            stack.append(candidate)

    def virtual(self, cls):
        # Even a defaulted destructor can dispatch to a user override on
        # delete. The virtual specification can be inherited from a base.
        stack, seen = [cls], set()
        while stack:
            owner = stack.pop()
            if owner in seen:
                continue
            seen.add(owner)
            if len(seen) > 64:
                return owner
            for node in self.members(owner):
                if node.kind == K.DESTRUCTOR and node.is_virtual_method():
                    return node
                if node.kind == K.CXX_BASE_SPECIFIER:
                    parent = record(node.type)
                    if self.project(parent):
                        stack.append(parent)

    def latent(self, typ, call, construct=True):
        """Find project work hidden behind an opaque construction or cleanup."""
        cls = record(typ)
        if not self.project(cls):
            return
        for m in self.members(cls):
            if m.kind in special and not m.is_default_method() and (construct or m.kind == K.DESTRUCTOR):
                return m
        return self.hidden(cls) or (self.hidden(cls, call) if construct else self.virtual(cls))

    def managed(self, call, decl):
        # Only the trusted library's owning types. Evidence of a possible
        # lifetime does not establish which constructor/deleter actually ran.
        if self.project(decl) or not decl.location.is_in_system_header:
            return
        if decl.kind == K.CONSTRUCTOR or (decl.kind == K.CXX_METHOD and decl.spelling in
                ('emplace', 'emplace_back', 'resize', 'reset', 'push_back')):
            owner = decl.semantic_parent
        elif decl.kind == K.FUNCTION_DECL and decl.spelling in ('make_unique', 'make_shared', 'make_optional'):
            owner = record(call.type)
        else:
            return
        if not owner or owner.spelling not in ('unique_ptr', 'shared_ptr', 'optional', 'vector', 'tuple') or (
                owner.semantic_parent.spelling != 'std' or not owner.location.is_in_system_header):
            return
        pointer = owner.spelling in ('unique_ptr', 'shared_ptr')
        if owner.spelling != 'tuple' and (decl.kind == K.CONSTRUCTOR or decl.spelling == 'reset'):
            first = next(call.get_arguments(), None)
            if not first or not first.location.file or (pointer and first.type.kind == T.NULLPTR):
                return
            if owner.spelling == 'vector' and literal_index(first, self.binary, self.unary) == 0:
                return
            if owner.spelling == 'optional' and (tag := record(first.type)):
                if tag.spelling == 'nullopt_t' and tag.location.is_in_system_header:
                    return
        if owner.spelling == 'unique_ptr' and self.project(deleter := record(owner.type.get_template_argument_type(1))):
            return deleter, owner.spelling
        count = owner.type.get_num_template_arguments() if owner.spelling == 'tuple' else 1
        for i in range(count):
            typ = owner.type.get_template_argument_type(i)
            if pointer and typ.kind == T.INCOMPLETEARRAY:
                typ = typ.element_type
            if member := self.latent(typ, call, not pointer or decl.kind == K.FUNCTION_DECL):
                return member, owner.spelling

    def branches(self, stmt):
        # The condition follows any initializer, which must still run. Three
        # children can mean either init/cond/then or cond/then/else. Locate
        # the header boundary using Clang tokens, never by guessing from arity.
        items = list(stmt.get_children())
        keyword = spelling_token(stmt)
        if not keyword or keyword.spelling != 'if':
            return enumerate(items)
        start = keyword.location
        source = file_of(start)
        if source not in self.files:
            return enumerate(items)
        expanded = source != file_of(stmt.location) or start.offset != stmt.location.offset
        end = len(self.files[source]) if expanded else stmt.extent.end.offset
        if start.offset >= end:
            return enumerate(items)
        limit = c.SourceLocation.from_offset(stmt.translation_unit, start.file, min(end, start.offset + 4096))
        extent = c.SourceRange.from_locations(start, limit)
        tokens = (t for t in stmt.translation_unit.get_tokens(extent=extent) if t.kind != c.TokenKind.COMMENT)
        # An ordinary if(false) can still contain a label targeted by a goto.
        if any(getattr(next(tokens, None), 'spelling', '') != s for s in ('if','constexpr','(')):
            return enumerate(items)
        depth = 1
        for token in tokens:
            if token.spelling == '#':
                break
            depth += (token.spelling == '(') - (token.spelling == ')')
            if depth:
                continue
            if expanded:
                # An entire macro can share a single expansion location.
                # In that case a second bool can be a condition or an arm.
                if len(items) not in (2, 3) or (len(items) == 3 and items[1].type.kind == T.BOOL):
                    break
                then = 1
            else:
                inside = [x.location.offset < token.location.offset for x in items]
                arms = inside.count(False)
                if arms not in (1, 2) or not any(inside) or inside != sorted(inside, reverse=True):
                    break
                then = len(items) - arms
            cond = items[then - 1]
            if cond.type.kind != T.BOOL:
                break
            value = literal_index(cond, self.binary, self.unary, constexpr=True)
            if value is not None:
                discard = then + bool(value)
                return ((i, item) for i, item in enumerate(items) if i != discard)
            break
        return enumerate(items)

    def inspect(self, n, path):
        """Yield (declaration, resolution, error) without retaining a cursor."""
        if file_of(n.location) not in self.files or unevaluated(path):
            return
        default = destroy = deleting = False
        if n.kind == K.LAMBDA_EXPR:
            # Plain captures such as [value] and [=] are copied into the
            # closure at definition time. Init-captures have their own VarDecl
            # and the selected constructor is inspected separately.
            initialized = [ch.location for ch in n.get_children() if ch.kind == K.VARIABLE_REF
                           and ch.referenced and ch.referenced.location == ch.location]
            for field in n.type.get_fields():
                if self.layout(cls := record(field.type)) and field.location not in initialized:
                    if member := self.hidden(cls, transfer='copy'):
                        yield member, None, 'Unresolved implicit C++ capture copy'
                        return
            return
        if n.kind == K.VAR_DECL:
            if not n.is_definition() and (n.storage_class == c.StorageClass.EXTERN or
                    n.lexical_parent and n.lexical_parent.kind in (K.STRUCT_DECL, K.CLASS_DECL, K.CLASS_TEMPLATE)):
                return
            cls = record(n.type)
            destroy = True
        elif n.kind == K.CXX_DELETE_EXPR:
            operand = next(n.get_children(), None)
            if not operand or operand.type.get_canonical().kind != T.POINTER:
                return
            cls = record(operand.type.get_canonical().get_pointee())
            destroy = deleting = True
        elif n.kind == K.CONSTRUCTOR:
            if not n.is_definition() or n.is_default_method():
                return
            cls = n.semantic_parent.get_definition()
            default = True
        elif n.kind == K.INIT_LIST_EXPR:
            cls = record(n.type)
            default, destroy = True, temporary(path)
        else:
            decl = n.referenced
            if not decl:
                return
            for arg in n.get_arguments():
                # An omitted default argument is an unlocated expression.
                if arg.kind == K.UNEXPOSED_EXPR and not arg.location.file and (member := self.latent(arg.type, n)):
                    yield member, None, 'Unresolved C++ default argument of ' + decl.spelling
            if managed := self.managed(n, decl):
                yield managed[0], None, 'Unresolved C++ lifetime in std::' + managed[1]
            if decl.kind == K.DESTRUCTOR:
                if not self.project(decl):
                    return
                if dynamic(n) and not (final(decl) or final(decl.semantic_parent)):
                    yield decl, None, 'Unresolved virtual destructor ' + decl.spelling
                elif not decl.is_default_method():
                    yield decl, 'explicit-destructor', None
                return
            if decl.kind == K.CONSTRUCTOR:
                if self.project(decl) and not decl.is_default_method():
                    yield decl, 'constructor', None
                cls = decl.semantic_parent.get_definition()
                default = decl.is_default_method() and decl.is_default_constructor()
                if (self.project(cls) and decl.is_default_method() and
                        (decl.is_copy_constructor() or decl.is_move_constructor())):
                    phase = 'move' if decl.is_move_constructor() else 'copy'
                    if member := self.hidden(cls, transfer=phase):
                        yield member, None, 'Unresolved implicit C++ subobject ' + phase
            elif decl.result_type.get_canonical().kind == T.RECORD:
                cls = record(decl.result_type)
            else:
                return
            destroy = temporary(path)
        if not self.layout(cls):
            return
        if default and (member := self.hidden(cls, n)):
            yield member, None, 'Unresolved implicit C++ initialization of ' + cls.spelling
        if destroy:
            if deleting and not final(cls) and (virtual := self.virtual(cls)) and not final(virtual):
                choices = exact_objects(operand, self.binary, self.unary)
                if not choices or not all(self.project(x) and x == choices[0] for x in choices):
                    yield virtual, None, 'Unresolved virtual destructor ' + cls.spelling
                    return
                cls = choices[0]
            dtors = [m for m in self.members(cls) if m.kind == K.DESTRUCTOR and
                     m.semantic_parent == cls and not m.is_default_method()]
            if len(dtors) == 1:
                yield dtors[0], 'delete' if deleting else 'destructor', None
            elif len(dtors) > 1:
                yield cls, None, 'Unresolved constrained destructor ' + cls.spelling
            if member := self.hidden(cls):
                yield member, None, 'Unresolved implicit C++ destruction of ' + cls.spelling
