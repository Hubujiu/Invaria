"""Per-TU C++ closures. Capture initialization and invocation are different events."""

from collections import Counter, deque

import clang.cindex as c

from clang_lifetime import unevaluated
from clang_proofs import file_of, literal_index, spelling_token, strip

K = c.CursorKind
T = c.TypeKind
scalars = {T.BOOL, T.INT, T.UINT, T.LONG, T.ULONG, T.DOUBLE, T.FLOAT}


def owner(typ):
    typ = typ.get_canonical()
    if typ.kind in (T.LVALUEREFERENCE, T.RVALUEREFERENCE):
        typ = typ.get_pointee().get_canonical()
    if typ.kind == T.RECORD:
        return typ.get_declaration()


def invocation(decl):
    return decl and decl.kind == K.CXX_METHOD and decl.spelling == 'operator()'


def captures(source):
    """Revisit an init-capture through its typed VarDecl. On a lambda itself
    CIndex can flatten [ &x = stock[i] ] or omit the constructor in [ x = y ]."""
    concrete = any(ch.kind == K.CXX_METHOD for ch in owner(source.type).get_children())
    # Lambda children include the initializer's immediate operands. Exclude
    # only the exact cursors already visited, since a macro can give several
    # unrelated captures the same expansion offset.
    covered = set()
    for i, child in enumerate(source.get_children()):
        if child.kind == K.COMPOUND_STMT or child in covered:
            continue
        if (child.kind == K.VARIABLE_REF and (var := child.referenced) and var.kind == K.VAR_DECL and
                var.location == child.location and (init := next(var.get_children(), None))):
            typ = var.type.get_canonical()
            if typ.kind == T.RECORD:
                ctor = strip(init)
                if ctor and ctor.kind == K.CALL_EXPR and ctor.referenced and ctor.referenced.kind == K.CONSTRUCTOR:
                    covered.add(ctor)
                    covered.update(ctor.get_children())
                    yield i, ctor
                    continue
            if typ.kind in (T.POINTER, T.LVALUEREFERENCE, T.RVALUEREFERENCE):
                typ = typ.get_pointee()
            if concrete and typ.kind in scalars:
                covered.add(init)
                covered.update(init.get_children())
                yield i, var
                continue
        yield i, child


def copied_scalar(n, parent):
    if parent.kind != K.LAMBDA_EXPR or n.type.get_canonical().kind not in scalars:
        return False
    token = spelling_token(n)
    return (token and token.spelling == '=') or any(
        ch.kind == K.VARIABLE_REF and ch.location == n.location and ch.referenced == n.referenced
        for ch in parent.get_children())


def body_aliases(source, method, aliases):
    if not aliases:
        return {}
    # A copy of an int& stores an int; a copied pointer still addresses the
    # same storage. Capture initializers themselves use the enclosing aliases.
    result = dict(aliases)
    excluded = set()
    for child in source.get_children():
        if child.kind == K.VARIABLE_REF and child.referenced:
            excluded.add(child.referenced.get_usr())
        elif child.kind == K.DECL_REF_EXPR and child.referenced and copied_scalar(child, source):
            result.pop(child.referenced.get_usr(), None)
    tokens = (t.spelling for t in source.get_tokens() if t.kind != c.TokenKind.COMMENT)
    if next(tokens, '') == '[' and next(tokens, '') == '=':
        for node in method.walk_preorder():
            if node.kind == K.DECL_REF_EXPR and node.referenced and node.type.get_canonical().kind in scalars:
                key = node.referenced.get_usr()
                if key not in excluded:
                    result.pop(key, None)
    return result


def array_count(first, last, binary, unary):
    """Recognize [array, array + count) with a fixed in-bounds extent."""
    first, last = strip(first), strip(last)
    if not first or first.kind != K.DECL_REF_EXPR or not first.referenced or not last:
        return
    typ = first.referenced.type.get_canonical()
    if typ.kind != T.CONSTANTARRAY:
        return
    if last.kind == K.DECL_REF_EXPR and last.referenced and last.referenced == first.referenced:
        return 0
    if last.kind == K.BINARY_OPERATOR and binary(last) == '+':
        left, right = last.get_children()
        left = strip(left)
        if left and left.kind == K.DECL_REF_EXPR and left.referenced and left.referenced == first.referenced:
            count = literal_index(right, binary, unary)
            if count is not None and 0 <= count <= typ.element_count:
                return count


def standard(decl, library):
    return (decl.kind == K.FUNCTION_DECL and library(decl) and
            decl.semantic_parent.kind == K.NAMESPACE and decl.semantic_parent.spelling == 'std')


def forwarded_target(decl, cls, library):
    """Require the actual instantiated operator() inside the trusted headers.

    Follow only functions receiving this exact closure type. A function's
    name or a matching argument list alone cannot supply the target.
    """
    pending, seen, targets = [decl], set(), set()
    budget = 512
    while pending:
        item = pending.pop()
        if item in seen:
            continue
        seen.add(item)
        definition = item.get_definition()
        if len(seen) > 16 or not definition or not library(definition):
            return
        body = next((n for n in definition.get_children() if n.kind == K.COMPOUND_STMT), None)
        if not body:
            return
        for n in body.walk_preorder():
            budget -= 1
            if budget < 0:
                return
            if n.kind != K.CALL_EXPR or not (ref := n.referenced):
                continue
            if invocation(ref) and ref.semantic_parent == cls:
                targets.add(ref)
            elif standard(ref, library) and any((arg := owner(p.type)) and arg == cls for p in ref.get_arguments()):
                # libclang may lower these identity casts as builtins with
                # no definition. They never invoke their operand.
                if ref.spelling in ('forward', 'move') and (result := owner(ref.result_type)) and result == cls:
                    continue
                pending.append(ref)
    if len(targets) == 1:
        return next(iter(targets))


def local_use(path, cls, forward):
    """Only discard a body if all observed uses keep it local or invoke it directly."""
    for i in range(len(path) - 2, -1, -1):
        parent = path[i][0]
        if parent.kind in (K.UNEXPOSED_EXPR, K.PAREN_EXPR):
            continue
        if parent.kind in (K.CSTYLE_CAST_EXPR, K.CXX_STATIC_CAST_EXPR):
            if parent.type.kind == T.VOID:
                return True
            if parent.kind == K.CXX_STATIC_CAST_EXPR and (dest := owner(parent.type)) and dest == cls:
                continue
        if parent.kind == K.MEMBER_REF_EXPR and invocation(parent.referenced):
            continue
        if parent.kind == K.CALL_EXPR and (decl := parent.referenced):
            if invocation(decl) and decl.semantic_parent == cls and path[i + 1][1] == 0:
                return True
            # A copy or move of the same closure retains its type. Inspect
            # where that copy goes before classifying the use.
            if decl.kind == K.CONSTRUCTOR and decl.semantic_parent == cls and decl.is_default_method():
                continue
            return forward(parent, path[i + 1][0], cls)
        if parent.kind == K.VAR_DECL:
            local = parent.semantic_parent and parent.semantic_parent.kind in (K.FUNCTION_DECL, K.CXX_METHOD)
            return (local or parent.linkage == c.LinkageKind.INTERNAL) and (target := owner(parent.type)) and target == cls
        return parent.kind in (K.COMPOUND_STMT, K.LAMBDA_EXPR)
    return False


def trivial(source, binary):
    # A closed comparison of scalar parameters such as a sort comparator
    # needs no callback binding. Dependent operands can overload operators.
    if any(field.type.get_canonical().kind not in scalars for field in source.type.get_fields()):
        return False
    for i, node in enumerate(source.walk_preorder()):
        if i >= 64:
            return False
        if node.kind in (K.LAMBDA_EXPR, K.COMPOUND_STMT, K.RETURN_STMT, K.UNEXPOSED_EXPR, K.PAREN_EXPR,
                         K.INTEGER_LITERAL, K.CXX_BOOL_LITERAL_EXPR):
            continue
        if node.kind == K.PARM_DECL and node.type.get_canonical().kind in scalars:
            continue
        if node.kind == K.DECL_REF_EXPR and node.referenced and node.referenced.kind == K.PARM_DECL:
            if node.type.get_canonical().kind in scalars:
                continue
        if node.kind == K.BINARY_OPERATOR and binary(node) in ('==', '!=', '<', '>', '<=', '>=', '&&', '||'):
            continue
        return False
    return True


class Closures:
    def __init__(self, library, binary, unary):
        self.library, self.binary, self.unary = library, binary, unary
        self.definitions = {}
        self.calls = deque()
        self.escaped = {}
        self.visited = {}
        self.labels = Counter()
        self.targets = {}

    def register(self, method):
        # Multiple closures in a single macro expansion can share a USR,
        # location and signature. Cursor identity distinguishes them in this
        # TU. Keep only a deterministic ordinal in the serialized identity.
        key = file_of(method.location), method.location.offset, method.displayname
        self.labels[key] += 1
        label = 'lambda' + method.displayname.removeprefix('operator()')
        if self.labels[key] > 1:
            label += '@' + str(self.labels[key])
        self.visited[method] = label

    def forward(self, call, child, cls):
        decl = call.referenced
        if not standard(decl, self.library) or decl.spelling not in ('invoke', 'apply', 'for_each'):
            return
        args = list(call.get_arguments())
        if decl.spelling == 'for_each':
            if len(args) != 3 or args[2] != child:
                return
            count = array_count(*args[:2], self.binary, self.unary)
            if count is None:
                return
            if count == 0:
                return True
        elif not args or args[0] != child:
            return
        key = decl, cls
        if key not in self.targets:
            self.targets[key] = forwarded_target(decl, cls, self.library)
        if target := self.targets[key]:
            return target, call, 'std::' + decl.spelling

    def observe(self, n, path, aliases):
        cls = owner(n.type)
        if not cls:
            return
        if n.kind == K.LAMBDA_EXPR:
            self.definitions[cls] = n, dict(aliases)
        if cls in self.definitions and not unevaluated(path):
            use = local_use(path, cls, self.forward)
            if not use:
                self.escaped.setdefault(cls, n)
            elif use is not True:
                return use

    def unresolved(self):
        for cls, site in self.escaped.items():
            definition, _ = self.definitions[cls]
            if not trivial(definition, self.binary):
                yield site, definition
