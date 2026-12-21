"""Source evidence from the pinned libclang C API. No preprocessing in Python."""

from ctypes import POINTER, Structure, byref, c_int, c_uint, c_ulonglong, c_void_p
from dataclasses import dataclass
import posixpath

import clang.cindex as c

K = c.CursorKind
lib = c.conf.lib


def bind(name, args, result):
    fn = getattr(lib, 'clang_' + name)
    fn.argtypes, fn.restype = args, result
    return fn


class Ranges(Structure):
    _fields_ = [('count', c_uint), ('ranges', POINTER(c.SourceRange))]


skips = bind('getAllSkippedRanges', [c.TranslationUnit], POINTER(Ranges))
free_ranges = bind('disposeSourceRangeList', [POINTER(Ranges)], None)
dynamic = bind('Cursor_isDynamicCall', [c.Cursor], c_int)
receiver = bind('Cursor_getReceiverType', [c.Cursor], c.Type)
parents = bind('getOverriddenCursors', [c.Cursor, POINTER(POINTER(c.Cursor)), POINTER(c_uint)], None)
free_parents = bind('disposeOverriddenCursors', [POINTER(c.Cursor)], None)
evaluate = bind('Cursor_Evaluate', [c.Cursor], c_void_p)
value_kind = bind('EvalResult_getKind', [c_void_p], c_int)
integer = bind('EvalResult_getAsUnsigned', [c_void_p], c_ulonglong)
free_value = bind('EvalResult_dispose', [c_void_p], None)


def file_of(loc):
    return posixpath.normpath(loc.file.name).removeprefix('/project/') if loc.file else ''


def spelling_token(n):
    # A single location follows the spelling location of this specific
    # token, even for a macro-expanded linkage specifier in a header.
    extent = c.SourceRange.from_locations(n.location, n.location)
    return next(n.translation_unit.get_tokens(extent=extent), None)


def preprocessing(g, tu, roots):
    macros = {}
    for n in roots:
        if n.kind != K.MACRO_INSTANTIATION:
            continue
        source = file_of(n.location)
        if source not in g.sources:
            continue
        definition = n.referenced
        info = dict(kind='macro', detail=n.spelling)
        if definition:
            file = file_of(definition.location)
            if file in g.sources:
                info['origin'] = g.loc(file, definition.location.offset, definition.extent.end.offset)
        macros[source, n.location.offset] = info
    # These are the ranges *reported by Clang* per translation unit, not
    # a claim that the enclosed lines contain code or are never executed.
    ranges = skips(tu)
    if ranges:
        try:
            unit = posixpath.normpath(tu.spelling).removeprefix('/project/')
            for i in range(ranges.contents.count):
                r = ranges.contents.ranges[i]
                file = file_of(r.start)
                if file in g.sources and file_of(r.end) == file:
                    g.data.setdefault('skipped', [])
                    g.add('skipped', g.loc(file, r.start.offset, r.end.offset), unit=unit)
        finally:
            free_ranges(ranges)
    return macros


def annotate(macros, g, where, n):
    info = macros.get((where['file'], n.location.offset))
    if not info:
        return where
    proof = dict(info)
    # A pasted token can live in a scratch buffer. Never invent a file or
    # infer intermediate expansion steps from the macro's name.
    token = spelling_token(n)
    if token:
        file = file_of(token.location)
        if file in g.sources and (file, token.location.offset) != (where['file'], n.location.offset):
            proof['spelling'] = g.loc(file, token.location.offset)
    return dict(where, proof=proof)


def overridden(method):
    values, count = POINTER(c.Cursor)(), c_uint()
    parents(method, byref(values), byref(count))
    try:
        for i in range(count.value):
            cursor = values[i]
            cursor._tu = method.translation_unit
            yield cursor
    finally:
        if values:
            free_parents(values)


def overrides(method, base):
    seen, work = set(), [method]
    while work:
        node = work.pop()
        key = node.get_usr()
        if not key or len(seen) >= 256:
            return None
        if key == base:
            return True
        if key not in seen:
            seen.add(key)
            work.extend(overridden(node))
    return False


def implementation(cls, method):
    # Stop at the first override in each base subobject. If two base
    # subobjects disagree, the concrete class alone is insufficient.
    work, seen, targets = [cls], set(), {}
    while work:
        cls = work.pop()
        key = cls and cls.get_usr()
        if not key or len(seen) >= 64:
            return
        if key in seen:
            continue
        seen.add(key)
        members = list(cls.get_children())
        for m in members:
            if m.kind != K.CXX_METHOD or m.spelling != method.spelling:
                continue
            matches = overrides(m, method.get_usr())
            if matches is None:
                return
            if matches:
                if m.is_pure_virtual_method():
                    return
                targets[m.get_usr()] = m
                break
        else:
            work.extend(m.get_definition() for m in members if m.kind == K.CXX_BASE_SPECIFIER)
    if len(targets) == 1:
        return next(iter(targets.values()))


def exact_objects(obj, binary, unary):
    """All conditional arms must have a concrete lifetime and stable binding."""
    work = [(obj, 0)]
    objects = []
    visits = 0
    while work:
        n, depth = work.pop()
        visits += 1
        if not n or depth > 32 or visits > 96 or len(objects) >= 16:
            return []
        if n.kind == K.CONDITIONAL_OPERATOR:
            branches = list(n.get_children())
            if len(branches) != 3:
                return []
            cond = literal_index(branches[0], binary, unary)
            if cond is None:
                work.extend((child, depth + 1) for child in branches[1:])
            else:
                work.append((branches[1 if cond else 2], depth + 1))
            continue
        if n.kind == K.CALL_EXPR and n.referenced and n.referenced.kind == K.CONSTRUCTOR:
            objects.append(n.referenced.semantic_parent)
            continue
        if n.kind == K.CXX_NEW_EXPR:
            # Ordinary single-object new. The new-expression's own result
            # type precedes the implicit upcast. Exclude placement and array
            # allocations with extra expression operands.
            typ = n.type.get_canonical()
            kids = [x for x in n.get_children() if x.kind.is_expression()]
            if (typ.kind != c.TypeKind.POINTER or typ.get_pointee().kind != c.TypeKind.RECORD or
                    len(kids) != 1 or kids[0].kind not in (K.CALL_EXPR, K.INIT_LIST_EXPR)):
                return []
            objects.append(typ.get_pointee().get_declaration().get_definition())
            continue
        if n.kind in (K.PAREN_EXPR, K.UNEXPOSED_EXPR, K.CXX_STATIC_CAST_EXPR):
            values = [ch for ch in n.get_children() if ch.kind.is_expression()]
            if n.kind == K.CXX_STATIC_CAST_EXPR:
                # Clang inserts the base conversion for an upcast and a new
                # constructor for slicing. Do not erase downcasts or void*.
                typ = n.type.get_canonical()
                if len(values) != 1 or typ != values[0].type.get_canonical():
                    return []
                if typ.kind == c.TypeKind.POINTER:
                    typ = typ.get_pointee()
                if typ.kind != c.TypeKind.RECORD:
                    return []
        elif n.kind == K.UNARY_OPERATOR and unary(n) in ('&', '*'):
            values = list(n.get_children())
        elif n.kind == K.DECL_REF_EXPR and n.referenced:
            decl = n.referenced
            t = decl.type.get_canonical()
            if decl.kind not in (K.VAR_DECL, K.PARM_DECL):
                return []
            if t.kind == c.TypeKind.RECORD:
                objects.append(t.get_declaration().get_definition())
                continue
            if decl.kind != K.VAR_DECL or not (
                t.kind in (c.TypeKind.LVALUEREFERENCE, c.TypeKind.RVALUEREFERENCE)
                or (t.kind == c.TypeKind.POINTER and t.is_const_qualified())
            ):
                return []
            values = [x for x in decl.get_children() if x.kind.is_expression()]
        else:
            return []
        if len(values) != 1:
            return []
        work.append((values[0], depth + 1))
    return objects


def final(node):
    return node and any(ch.kind == K.CXX_FINAL_ATTR for ch in node.get_children())


def virtual_targets(call, method, binary, unary, path):
    # Called only for a genuine virtual dispatch. Explicit qualifications
    # such as x.Base::run() and non-virtual calls have their normal target.
    typ = receiver(call)
    typ._tu = call.translation_unit
    typ = typ.get_canonical()
    if typ.kind == c.TypeKind.POINTER:
        typ = typ.get_pointee()
    cls = typ.get_declaration().get_definition()
    if final(method) or final(method.canonical) or final(cls):
        return [] if method.is_pure_virtual_method() else [method]
    ref = next(call.get_children(), None)
    if not ref or ref.kind != K.MEMBER_REF_EXPR:
        return []
    obj = next(ref.get_children(), None)
    if obj is None or obj.kind == K.CXX_THIS_EXPR:
        # [class.cdtor] dispatch on the object being built/destroyed
        # ends at its current class. A captured this in a lambda may run
        # later. An object passed as a parameter has no such guarantee.
        context = next(
            (
                n
                for n, _ in reversed(path[:-1])
                if n.kind
                in (
                    K.CONSTRUCTOR,
                    K.DESTRUCTOR,
                    K.CXX_METHOD,
                    K.LAMBDA_EXPR,
                    K.FUNCTION_DECL,
                    K.FUNCTION_TEMPLATE,
                )
            ),
            None,
        )
        if not context or context.kind not in (K.CONSTRUCTOR, K.DESTRUCTOR):
            return []

        choices = [context.semantic_parent]
    else:
        choices = exact_objects(obj, binary, unary)
    targets = {}
    for concrete in choices:
        target = implementation(concrete, method)
        if not target:
            return []
        targets[target.get_usr()] = target
    return list(targets.values())


def strip(n):
    while n and n.kind in (K.PAREN_EXPR, K.UNEXPOSED_EXPR):
        kids = list(n.get_children())
        if len(kids) != 1:
            return
        n = kids[0]
    return n


def index_expression(n, binary, unary, depth=0, *, constexpr=False):
    """Admit only a closed, side-effect-free subset of integer expressions.

    Clang may evaluate some other expressions too, including the result of a
    comma operator whose left side performs an arbitrary operation.
    """
    n = strip(n)
    if not n or depth > 24:
        return False
    if n.kind in (K.INTEGER_LITERAL, K.CXX_BOOL_LITERAL_EXPR):
        return True
    if n.kind == K.DECL_REF_EXPR:
        ref = n.referenced
        return bool(ref and (ref.kind == K.ENUM_CONSTANT_DECL or
            (constexpr and ref.kind == K.VAR_DECL and ref.type.is_const_qualified() and
             not ref.type.is_volatile_qualified())))
    if constexpr and n.kind == K.CXX_UNARY_EXPR:
        token = spelling_token(n)
        return token and token.spelling in ('sizeof', 'alignof')
    if n.kind == K.BINARY_OPERATOR and binary(n) in (
        '+', '-', '*', '/', '%', '<<', '>>', '&', '^', '|', '==', '!=', '<', '>', '<=', '>=', '&&', '||'
    ):
        arity = 2
    elif n.kind == K.UNARY_OPERATOR and unary(n) in ('+', '-', '~', '!'):
        arity = 1
    else:
        return False
    children = list(n.get_children())
    return len(children) == arity and all(index_expression(x, binary, unary, depth + 1, constexpr=constexpr)
                                          for x in children)


def literal_index(n, binary, unary, *, constexpr=False):
    if not index_expression(n, binary, unary, constexpr=constexpr):
        return
    # Use Clang type conversions and macro expansion, never parse integer text.
    result = evaluate(n)
    if result:
        try:
            if value_kind(result) == 1:  # CXEval_Int
                return integer(result)
        finally:
            free_value(result)


@dataclass
class TableSelection:
    use: c.Cursor
    items: list
    dynamic: bool


def initializer_values(init, count, *, fields=None, binary=None, unary=None):
    """Order one complete aggregate by Clang field identity or integral index.

    CIndex exposes a designated initializer as a void, unexposed expression
    with the designator and value as children. Reject mixed, missing, ranged,
    chained or repeated designators. Source order alone is not the slot.
    """
    values = list(init.get_children())
    if len(values) != count or not count:
        return
    ordered = [None] * count
    by_field = {field: i for i, field in enumerate(fields)} if fields else {}
    explicit = None
    for pos, value in enumerate(values):
        designated = value.kind == K.UNEXPOSED_EXPR and value.type.kind == c.TypeKind.VOID
        if explicit is not None and designated != explicit:
            return
        explicit = designated
        if designated:
            children = list(value.get_children())
            if len(children) != 2:
                return
            key, value = children
            if fields:
                if key.kind != K.MEMBER_REF or not key.referenced:
                    return
                pos = by_field.get(key.referenced)
            else:
                pos = literal_index(key, binary, unary)
            if pos is None or pos >= count or ordered[pos] is not None:
                return
        if value.kind == K.UNEXPOSED_EXPR and not strip(value):
            return
        ordered[pos] = value
    return ordered


def indirect_operand(call, unary):
    """Recognize both box.fn(args) and (*box.fn)(args), including macros.

    Only a built-in dereference of a function pointer is transparent here.
    Do not unwrap an overloaded operator*, cast or compound expression.
    """
    node = strip(next(call.get_children(), None))
    if node and node.kind == K.UNARY_OPERATOR and unary(node) == '*':
        operand = strip(next(node.get_children(), None))
        if operand:
            typ = operand.type.get_canonical()
            if typ.kind == c.TypeKind.POINTER and typ.get_pointee().kind == c.TypeKind.FUNCTIONPROTO:
                return operand
    return node


def table_target(callee, pointer_operand, binary, unary):
    """Resolve exact calls through a private immutable aggregate, by value.

    Each level must be fully positional or fully designated. Implicit brace
    elision, member function pointers and mutable fields are not supported.
    """
    if not callee:
        return
    node, member, subscript = callee, None, None
    if node.kind == K.MEMBER_REF_EXPR:
        member = node.referenced
        if not member or member.kind != K.FIELD_DECL or member.is_mutable_field():
            return
        node = strip(next(node.get_children(), None))
    if node and node.kind == K.ARRAY_SUBSCRIPT_EXPR:
        args = list(node.get_children())
        if len(args) != 2:
            return
        subscript = args[1]
        node = strip(args[0])
    if not node or node.kind != K.DECL_REF_EXPR or not (member or subscript):
        return
    var = node.referenced
    if not var or var.kind != K.VAR_DECL or var.storage_class != c.StorageClass.STATIC:
        return
    typ = var.type.get_canonical()
    init = next((n for n in var.get_children() if n.kind == K.INIT_LIST_EXPR), None)
    if not init:
        return
    label = var.spelling
    const = typ.is_const_qualified()
    dynamic_slot = False
    if subscript is not None:
        index = literal_index(subscript, binary, unary)
        dynamic_slot = index is None
        if typ.kind != c.TypeKind.CONSTANTARRAY or typ.element_count > 4096:
            return
        if dynamic_slot:
            # Supply a small review list only. A runtime subscript is never a
            # direct call, even if every slot points to the same declaration.
            if not 2 <= typ.element_count <= 16:
                return
        elif index >= typ.element_count:
            return
        entries = initializer_values(init, typ.element_count, binary=binary, unary=unary)
        if not entries:
            return
        typ = typ.element_type
        indices = range(len(entries)) if dynamic_slot else (index,)
        items = [(entries[i], label + '[' + str(i) + ']') for i in indices]
    else:
        items = [(init, label)]
    # Clang can represent canonical T const[N] with the qualification on
    # the array rather than on its element type.
    if not const and not typ.is_const_qualified():
        return
    matches = [table_entry(typ, value, name, member, pointer_operand) for value, name in items]
    if all(matches):
        return TableSelection(node, matches, dynamic_slot)


def table_entry(typ, init, label, member, pointer_operand):
    if member:
        if typ.kind != c.TypeKind.RECORD or init.kind != K.INIT_LIST_EXPR:
            return
        cls = typ.get_declaration().get_definition()
        if not cls or cls.kind != K.STRUCT_DECL or cls != member.semantic_parent:
            return
        fields = list(cls.get_children())
        if (
            not fields
            or member not in fields
            or any(f.kind != K.FIELD_DECL or f.is_bitfield() or not f.spelling for f in fields)
        ):
            return
        values = initializer_values(init, len(fields), fields=fields)
        if not values:
            return
        init = values[fields.index(member)]
        typ = member.type.get_canonical()
        label += '.' + member.spelling
    if typ.kind != c.TypeKind.POINTER or typ.get_pointee().kind != c.TypeKind.FUNCTIONPROTO:
        return
    fn = pointer_operand(init, {'&'})
    if not fn or fn.kind != K.FUNCTION_DECL or fn.type.get_canonical() != typ.get_pointee():
        return
    return fn, init, label
