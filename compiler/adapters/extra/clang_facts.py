"""The compiler sees a closed, virtual src/ tree. No compile_commands, plugins or host includes."""
from collections import defaultdict
from dataclasses import dataclass
from ctypes import c_uint
import hashlib
import json
import os
import posixpath
from pathlib import Path
import tempfile

import clang.cindex as c
import clang_closures
import clang_lifetime
import clang_sql

from graph import Graph
from clang_proofs import annotate, dynamic, file_of, preprocessing, spelling_token, virtual_targets, table_target, indirect_operand

# libclang 18 provides these APIs; its Python binding omits the wrappers.
def operator_reader(kind):
    op = getattr(c.conf.lib, 'clang_getCursor' + kind + 'OperatorKind')
    op.argtypes, op.restype = [c.Cursor], c_uint
    name = getattr(c.conf.lib, 'clang_get' + kind + 'OperatorKindSpelling')
    name.argtypes, name.restype, name.errcheck = [c_uint], c._CXString, c._CXString.from_result
    return lambda node: name(op(node))


binary, unary = operator_reader("Binary"), operator_reader("Unary")
calling_convention = c.conf.lib.clang_getFunctionTypeCallingConv
calling_convention.argtypes, calling_convention.restype = [c.Type], c_uint
K = c.CursorKind
functions = {K.FUNCTION_DECL, K.CXX_METHOD} | clang_lifetime.special
at_file_scope = {K.TRANSLATION_UNIT, K.NAMESPACE, K.LINKAGE_SPEC, K.CLASS_DECL, K.STRUCT_DECL}
arrays = {'CONSTANTARRAY', 'INCOMPLETEARRAY', 'VARIABLEARRAY'}
refs = {'LVALUEREFERENCE', 'RVALUEREFERENCE', 'POINTER'}
root = '/project/'
unit_ext = {'.c', '.cc', '.cpp', '.cxx'}
here = Path(__file__).resolve().parent
headers = hashlib.sha256((here.parent / 'headers.lock').read_bytes()).hexdigest()[:16]
sysroot = here.parents[2] / '.invaria' / ('headers-' + headers)
include = 'lib/llvm-18/lib/clang/18/include'
system = '/sysroot/'


def library(n):
    return n.location.file and n.location.file.name.startswith(system)


def project_nodes(n):
    if not library(n):
        yield n
        # Definition indexing stops at scope boundaries. Bodies are traversed
        # only once, in the reference pass (generated initializers can be huge).
        if n.kind in at_file_scope or n.kind in (K.UNEXPOSED_DECL, K.CLASS_TEMPLATE):
            for child in n.get_children():
                yield from project_nodes(child)


def shape(typ, indirect=False):
    t = typ.get_canonical()
    tag = t.kind.name
    if tag == 'FUNCTIONPROTO' and not indirect and not t.is_function_variadic():
        # CXCallingConv_Default / CXCallingConv_C for the fixed Linux target.
        # Equal parameter widths do not make e.g. ms_abi and SysV compatible.
        if calling_convention(t) not in (0, 1):
            return None
        result, args = shape(t.get_result()), [shape(a) for a in t.argument_types()]
        if result and all(args):
            return result + '(' + ','.join(args) + ')'
    elif tag == 'POINTER':
        pointee = t.get_pointee()
        base = shape(pointee, True)
        if base and not pointee.is_volatile_qualified():
            return ('*const ' if pointee.is_const_qualified() else '*mut ') + base
    elif tag == 'RECORD' and indirect:
        # A pointer to an opaque record is comparable across C/C++ only when
        # both declarations refer to the exact same tag in the same header.
        decl = t.get_declaration().canonical
        file = file_of(decl.location)
        if decl.spelling and file.startswith('src/'):
            return 'tag(' + file + ':' + str(decl.location.offset) + '#' + decl.spelling + ')'
    elif tag == 'CONSTANTARRAY':
        element = shape(t.element_type)
        if element:
            return f'[{element};{t.element_count}]'
    elif tag == 'VOID':
        return 'void'
    elif tag in ('CHAR_U', 'CHAR_S'):
        return 'char'
    elif tag in ('INT', 'LONG', 'SHORT', 'LONGLONG', 'SCHAR', 'UINT', 'ULONG', 'USHORT', 'ULONGLONG', 'UCHAR'):
        return ('u' if tag.startswith('U') else 'i') + str(t.get_size() * 8)
    elif tag in ('FLOAT', 'DOUBLE'):
        return 'f' + str(t.get_size() * 8)


def site(g, n, span=False):
    return g.loc(file_of(n.location), n.location.offset, n.extent.end.offset if span else None)


def c_linkage(n, cpp):
    if n.linkage != c.LinkageKind.EXTERNAL or n.mangled_name != n.spelling:
        return False
    if not cpp:
        return True
    for cur in (n, n.canonical):
        parent = cur.lexical_parent
        while parent and parent.kind != K.TRANSLATION_UNIT:
            if parent.kind == K.LINKAGE_SPEC:
                token = spelling_token(parent)
                return token is not None and token.spelling == '"C"'
            parent = parent.lexical_parent
    return False


def identity(n):
    # An internal definition in a header belongs to its including translation
    # unit. Its USR and source coordinates can coincide across different builds.
    local = n.translation_unit.spelling.removeprefix(root) if n.linkage == c.LinkageKind.INTERNAL else ''
    return local, n.get_usr()


def units(g, *, detailed=True):
    profile = json.loads(os.getenv('INVARIA_PROFILE', '{}'))
    if not sysroot.is_dir():
        raise RuntimeError('Missing trusted headers. Run python3 -I compiler/setup.py')
    index = c.Index.create()
    seen = set()
    with tempfile.TemporaryDirectory() as work:
        overlay = Path(work) / 'vfs.json'
        roots = [{'type': 'directory-remap', 'name': system + p, 'external-contents': str(sysroot / p)}
                 for p in ('include', include)]
        roots.append(clang_sql.overlay(work))
        for i, (name, body) in enumerate(g.sources.items()):
            target = Path(work, str(i))
            target.write_bytes(body)
            roots.append({'type': 'file', 'name': root + name, 'external-contents': str(target)})
        overlay.write_text(json.dumps({'version': 0, 'fallthrough': False,
                                       'use-external-names': False, 'roots': roots}))
        files = sorted(g.sources, key=lambda f: (Path(f).suffix not in unit_ext, f))
        for file in files:
            if file in seen and Path(file).suffix not in unit_ext:
                continue
            cpp = Path(file).suffix not in {'.c', '.h'}
            standard = profile.get('cpp', 'c++17') if cpp else profile.get('c', 'c23')
            args = ['-x', 'c++' if cpp else 'c', '-std=' + standard,
                    '-target', 'x86_64-unknown-linux-gnu', '-fsyntax-only', '-nostdinc',
                    '-Werror=date-time', '-Xclang', '-source-date-epoch', '-Xclang', '0',
                    '-ivfsoverlay', str(overlay)]
            args += ['-D' + name + '=' + str(value) for name, value in sorted(profile.get('defines', {}).items())]
            args += ['-I' + root + p for p in profile.get('include', [])] + ['-I/project/src']
            paths = ['include/c++/14', 'include/x86_64-linux-gnu/c++/14'] if cpp else []
            for p in paths + [include, 'include/x86_64-linux-gnu', 'include']:
                args += ['-isystem', system + p]
            args += ['-isystem',clang_sql.DIRECTORY]
            tu = index.parse(root + file, args=args,
                             options=c.TranslationUnit.PARSE_DETAILED_PROCESSING_RECORD if detailed else 0)
            seen.update(posixpath.normpath(h.include.name).removeprefix(root) for h in tu.get_includes() if h.include)
            for d in tu.diagnostics:
                if d.severity >= c.Diagnostic.Error:
                    src = file_of(d.location)
                    where = g.loc(src, d.location.offset) if src in g.sources else g.loc(file, 0)
                    g.problem(where, "Clang: " + d.spelling.replace(root, ''))
            yield tu, cpp


def definition(node):
    if node.kind in clang_lifetime.special:
        return node.is_definition() and not node.is_default_method()
    if node.kind in functions:
        return node.is_definition()
    if node.kind != K.VAR_DECL or node.semantic_parent.kind not in at_file_scope:
        return False
    # A C tentative definition (int stock[2];) isn't is_definition() in libclang.
    return node.is_definition() or (node.storage_class != c.StorageClass.EXTERN and
                                    node.semantic_parent.kind not in (K.CLASS_DECL, K.STRUCT_DECL))


def pointer_operand(n, allowed):
    """Strip only address/indirection and transparent wrappers. Never peel a cast or conditional."""
    while n and n.kind in (K.UNEXPOSED_EXPR, K.PAREN_EXPR, K.UNARY_OPERATOR):
        if n.kind == K.UNARY_OPERATOR and unary(n) not in allowed:
            return
        children = list(n.get_children())
        if len(children) != 1:
            return
        n = children[0]
    if n and n.kind == K.DECL_REF_EXPR:
        return n.referenced


def local_pointer(decl):
    """A non-reassignable, directly initialized, type-identical local pointer."""
    if not decl or decl.kind != K.VAR_DECL or decl.semantic_parent.kind not in functions:
        return
    t = decl.type.get_canonical()
    if t.kind != c.TypeKind.POINTER or not t.is_const_qualified():
        return
    pointer = t.get_pointee()
    if pointer.kind != c.TypeKind.FUNCTIONPROTO:
        return
    children = list(decl.get_children())
    target = pointer_operand(children[-1], {'&'}) if children else None
    if target and target.kind == K.FUNCTION_DECL and pointer == target.type.get_canonical():
        return target


def frozen_table(path):
    """Taking an address in a static const table is evidence of a reference only."""
    init = False
    for p, _ in reversed(path[:-1]):
        if p.kind == K.INIT_LIST_EXPR:
            init = True
        elif p.kind == K.VAR_DECL:
            if not init or p.storage_class != c.StorageClass.STATIC:
                return
            t = p.type.get_canonical()
            while t.kind.name in arrays and not t.is_const_qualified():
                t = t.element_type
            if t.is_const_qualified():
                return p
            return
        elif p.kind not in (K.UNEXPOSED_EXPR, K.PAREN_EXPR, K.UNARY_OPERATOR):
            return


def builtin_varargs(decl, call):
    if not decl or decl.kind != K.FUNCTION_DECL or decl.spelling not in {
            '__builtin_va_start', '__builtin_va_copy', '__builtin_va_end'}:
        return False
    # Clang exposes implicit builtins at the expansion point. Project-defined
    # functions with a similar spelling are never hidden by this exception.
    fn = next(call.get_children(), None)
    if fn and fn.kind == K.UNEXPOSED_EXPR:
        fn = next(fn.get_children(), None)
    return (not decl.is_definition() and fn and fn.kind == K.DECL_REF_EXPR and
            fn.type.spelling == '<builtin fn type>')


def classify(path, alias=False):
    """Follow the storage operand (including C's i[array]), never a scalar index."""
    node = path[-1][0]
    handle = node.type.get_canonical().kind.name in arrays | refs
    conditional = False
    for i in range(len(path)-1, 0, -1):
        parent, index = path[i-1][0], path[i][1]
        k = parent.kind
        if k in (K.UNEXPOSED_EXPR, K.PAREN_EXPR):
            continue
        if k == K.CONDITIONAL_OPERATOR:
            if index == 0:
                return 'read', 'condition'
            conditional = True
            continue
        if k in (K.ARRAY_SUBSCRIPT_EXPR, K.MEMBER_REF_EXPR):
            # The built-in subscript allows either order. Clang keeps lexical
            # order even for i[Stock], so use the operand type, not position.
            if (k == K.ARRAY_SUBSCRIPT_EXPR and not handle) or (k == K.MEMBER_REF_EXPR and index != 0):
                return 'read', 'index'
            handle = parent.type.get_canonical().kind.name in arrays | refs
            continue
        if k in (K.BINARY_OPERATOR, K.COMPOUND_ASSIGNMENT_OPERATOR):
            op = binary(parent)
            if index == 0 and (op == '=' or k == K.COMPOUND_ASSIGNMENT_OPERATOR):
                if alias and handle and node.type.get_canonical().kind.name == 'POINTER':
                    return 'unknown', 'pointer reassignment'
                return 'write', op
            if op in ('==', '!=', '>=', '<=', '<', '>'):
                return 'read', op
            if op == ',' and index == 1:
                continue
            return ('unknown' if handle or not op else 'read'), op or 'operator'
        if k == K.UNARY_OPERATOR:
            op = unary(parent)
            if op == '*':
                handle = parent.type.get_canonical().kind.name in arrays | refs
                continue
            if op in ('++', '--'):
                if alias and handle and node.type.get_canonical().kind.name == 'POINTER':
                    return 'unknown', 'pointer reassignment'
                return 'write', op
            return ('unknown' if op == '&' or not op else 'read'), op or 'operator'
        if k == K.VAR_DECL and parent.type.get_canonical().kind.name in refs:
            # A flow-insensitive map must never overwrite one branch's origin
            # with the other. Even a local or a null second arm can be dynamic.
            if conditional:
                return 'unknown', 'conditional reference'
            if parent.semantic_parent.kind in functions and parent.storage_class != c.StorageClass.STATIC:
                return 'alias', parent.get_usr()
            return 'unknown', 'reference'
        if k == K.CALL_EXPR:
            target = parent.referenced
            if target and library(target) and index == 0:
                method = target.spelling
                if method == 'operator[]' and target.semantic_parent.spelling in ('map','unordered_map'):
                    # Non-const map indexing can implicitly insert even as an rvalue.
                    return 'write', 'operator[]'
                if method in ('operator[]', 'at', 'front', 'back', 'data'):
                    handle = parent.type.get_canonical().kind.name in arrays | refs
                    continue
                if method in ('insert', 'insert_or_assign', 'erase', 'emplace', 'try_emplace', 'emplace_back',
                              'clear', 'push_back', 'pop_back', 'assign', 'replace', 'resize', 'store',
                              'compare_exchange_weak', 'compare_exchange_strong', 'exchange', 'fetch_sub',
                              'fetch_add', 'fetch_and', 'fetch_or', 'fetch_xor', 'operator=', 'operator-=',
                              'operator+=', 'operator++', 'operator--', 'operator&=', 'operator|=', 'operator^='):
                    return 'write', method
                if method in ('load', 'size', 'empty', 'capacity', 'count', 'contains'):
                    return 'read', method
                return 'unknown', method or 'method'
            if target and target.kind in functions and index:
                params = list(target.get_arguments())
                if index <= len(params) and params[index-1].type.get_canonical().kind.name not in refs and not handle:
                    return 'read', 'value'
            return 'unknown', 'argument'
        if k == K.RETURN_STMT:
            func = next((p for p, _ in reversed(path[:i]) if p.kind in functions), None)
            if func and func.result_type.get_canonical().kind.name in refs:
                return 'unknown', 'returned reference'
            break
        if k in (K.VAR_DECL, K.INIT_LIST_EXPR, K.IF_STMT, K.FOR_STMT, K.WHILE_STMT, K.COMPOUND_STMT):
            break
        if k == K.CXX_UNARY_EXPR:  # sizeof
            return 'read', 'size'
        if alias and clang_closures.copied_scalar(node, parent):
            return 'read', 'capture'
        return 'unknown', k.name.lower()
    return ('unknown' if handle else 'read'), 'reference' if handle else 'value'


@dataclass(frozen=True, slots=True)
class Native:
    key: tuple
    cpp: bool
    name: str
    spelling: str
    kind: str
    item: str
    external: bool
    abi: object

    @classmethod
    def capture(cls, n, cpp, closure=None):
        t = n.type.get_canonical()
        if closure:
            return cls((*identity(n), closure), cpp, closure, t.spelling, t.kind.name, None, False, None)
        if n.kind in clang_lifetime.special:
            return cls(identity(n), cpp, clang_lifetime.name(n), t.spelling, t.kind.name, None, False, None)
        item = t.element_type.spelling if t.kind.name in arrays else None
        abi = dict(abi="C", name=n.spelling, signature=shape(n.type)) if c_linkage(n, cpp) else None
        return cls(identity(n), cpp, n.spelling, t.spelling, t.kind.name, item,
                   n.linkage == c.LinkageKind.EXTERNAL, abi)


def extract(profile, files):
    settings = json.loads(os.getenv('INVARIA_PROFILE', '{}'))
    modes = settings.get('c','c23') + '+' + settings.get('cpp','c++17')
    g = Graph(files, 'libclang@18.1.1:' + modes + '/x86_64-linux:' + headers)
    # Keeping a libclang cursor retains the entire translation unit including
    # its standard library. Store plain value records only. This permits one
    # parse per unit and still resolves forward declarations across files.
    defs, names, conflicts = {}, defaultdict(set), set()
    symbols, pending, selections, sql_actions = {}, [], [], []
    table_uses, bound_slots, escaped_tables = set(), set(), set()

    def callback(where,decl):
        if decl and file_of(decl.location) in files:
            detail=decl.spelling or 'pointer'
            if 'proof' in where:
                where['proof']['contract']=dict(site(g,decl),name=detail)
            else:
                where['proof']=dict(kind='callback',detail=detail,origin=site(g,decl))

    def candidates(where,decl,cpp,targets,message):
        # A header declaration may acquire a unique definition in a later
        # translation unit. Save plain values only, never Clang cursors.
        callback(where,decl)
        choices = []
        for target in targets:
            method = target.get_definition() or target
            if file_of(method.location) not in files:
                choices.clear()
                break
            name = method.spelling
            if method.kind == K.CXX_METHOD:
                name = method.semantic_parent.spelling + '::' + name
            choices.append((Native.capture(method,cpp),site(g,method),name))
        selections.append((where,message,choices))

    def emit(where, caller, ref, kind, method=None, provenance=None):
        # Two identical operations from one macro expansion can share the
        # same physical location. Retain their order within this TU while
        # still deduplicating repeated visits to the same header in others.
        if where.get('proof', {}).get('kind') == 'macro':
            key = where['file'], where['line'], where['column'], caller, ref.key, kind, method
            occurrences[key] += 1
            if occurrences[key] > 1:
                where = dict(where, proof=dict(where['proof'], occurrence=occurrences[key]))
        pending.append((where, caller, ref, kind, method, provenance))

    def collect(roots, cpp, closure=None):
        for n in (child for top in roots for child in project_nodes(top)):
            file = file_of(n.location)
            if file not in files or not n.spelling or not definition(n):
                continue
            key = (*identity(n), closure) if closure else identity(n)
            if key in defs:
                _, prior, offset, _, _ = defs[key]
                if (prior['file'], offset) != (file, n.location.offset):
                    conflicts.add(key)
                    g.problem(site(g, n), "Duplicate definition " + n.spelling + " in " + prior['file'])
                    g.problem({**prior, 'end':prior['line']}, "Duplicate definition " + n.spelling + " in " + file)
                continue
            kind = 'function' if n.kind in functions else 'state'
            pos = annotate(macros, g, site(g, n, True), n)
            defs[key] = (Native.capture(n, cpp, closure), pos, n.location.offset, kind, n.brief_comment)
            names[file, defs[key][0].name].add(key)

    def resolve(ref, where):
        if ref.key in conflicts:
            g.problem(where, 'Ambiguous native symbol ' + ref.name)
            return
        if ref.key in symbols and defs[ref.key][0].cpp == ref.cpp:
            actual = defs[ref.key][0]
            incomplete = ref.kind == 'INCOMPLETEARRAY' and actual.kind == 'CONSTANTARRAY' and ref.item == actual.item
            if not incomplete and ref.spelling != actual.spelling:
                g.problem(where, 'Incompatible declarations ' + ref.name)
                return
            return symbols[ref.key]
        if ref.abi:
            return ref.abi
        g.problem(where, "Unresolved native symbol " + ref.name)

    relevant = functions | {K.CALL_EXPR, K.DECL_REF_EXPR, K.MEMBER_REF_EXPR, K.ASM_STMT, K.MS_ASM_STMT}
    literals = {K.INTEGER_LITERAL, K.FLOATING_LITERAL, K.STRING_LITERAL, K.CHARACTER_LITERAL,
                K.CXX_BOOL_LITERAL_EXPR, K.CXX_NULL_PTR_LITERAL_EXPR}

    def visit(n, cpp, path, caller, aliases):
        if n.kind in literals or (n.kind.is_declaration() and library(n)):
            return
        if cpp and (n.kind == K.LAMBDA_EXPR or
                    (n.kind in (K.DECL_REF_EXPR, K.MEMBER_REF_EXPR) and closures.definitions)):
            if n.kind == K.LAMBDA_EXPR:
                if not lifetime.project(n) or clang_lifetime.unevaluated(path):
                    return
                if not clang_closures.owner(n.type):
                    g.problem(site(g,n), 'Unresolved C++ closure type')
                    return
            if forwarded := closures.observe(n, path, aliases):
                target, call, detail = forwarded
                where = annotate(macros, g, site(g, call, True), call)
                closures.calls.append((target, where, caller, detail))
        elif cpp and n.kind == K.CALL_EXPR and clang_closures.invocation(n.referenced) and clang_lifetime.unevaluated(path):
            return
        if sessions and n.kind==K.VAR_DECL:
            sessions.alias(n)
        if cpp and n.kind in clang_lifetime.watch:
            for decl, resolution, problem in lifetime.inspect(n, path):
                where = annotate(macros, g, site(g, n), n)
                detail = clang_lifetime.name(decl) if decl.kind in clang_lifetime.special else decl.spelling
                origin = site(g, decl if lifetime.project(decl) else n)
                where.setdefault('proof',dict(kind='dispatch',detail=detail[:2048] or 'lifetime',origin=origin))
                if problem:
                    g.problem(where, problem)
                else:
                    lifetime.schedule(decl)
                    emit(where, caller, Native.capture(decl, cpp), 'call', provenance=resolution)
        if n.kind in relevant and file_of(n.location) in files:
            where = annotate(macros, g, site(g, n, n.kind == K.CALL_EXPR), n)
            if n.kind in functions and n.is_definition():
                caller = identity(n)
                aliases = {}
                if cpp and n.kind in clang_lifetime.special:
                    lifetime.direct.add(n.get_usr())
            if n.kind == K.CALL_EXPR:
                decl = n.referenced
                indirect = indirect_operand(n,unary) if not decl or decl.kind==K.FIELD_DECL else None
                if not decl and indirect and indirect.kind in (K.MEMBER_REF_EXPR,K.DECL_REF_EXPR):
                    candidate = indirect.referenced
                    if candidate and candidate.kind in (K.PARM_DECL,K.FIELD_DECL,K.VAR_DECL):
                        decl = candidate
                pointer = local_pointer(decl)
                slot = table_target(indirect,pointer_operand,binary,unary) if indirect else None
                if pointer:
                    decl = pointer
                if slot and slot.dynamic:
                    candidates(where,decl or slot.use.referenced,cpp,(item[0] for item in slot.items),
                               'Unresolved indirect table call ' + slot.use.spelling)
                elif slot and file_of(slot.items[0][1].location) in files:
                    use=slot.use
                    target,init,label=slot.items[0]
                    table_uses.add(use)
                    bound_slots.add((identity(use.referenced),identity(target)))
                    where.setdefault('proof',dict(kind='dispatch',detail=label,origin=site(g,init)))
                    emit(where,caller,Native.capture(target,cpp),'call',provenance='const-table')
                elif sessions and clang_sql.api(decl):
                    sessions.call(n,decl,where,caller)
                elif decl and (library(decl) or builtin_varargs(decl, n)):
                    pass
                elif cpp and decl and decl.kind in clang_lifetime.special:
                    pass  # already handled by the lifetime pass
                elif cpp and decl and decl.kind == K.CXX_METHOD and dynamic(n):
                    targets = virtual_targets(n, decl, binary, unary, path)
                    if len(targets) == 1:
                        target = targets[0]
                        where.setdefault('proof', dict(kind='dispatch', detail=target.semantic_parent.spelling+'::'+target.spelling))
                        emit(where, caller, Native.capture(target, cpp), 'call', provenance='virtual-exact')
                    else:
                        if info:=clang_sql.opaque(n,decl):
                            sql_actions.append((where,caller,dict(unbound=True,hint=info)))
                        candidates(where,decl,cpp,targets,"Unresolved C++ virtual dispatch " + decl.spelling)
                elif cpp and clang_closures.invocation(decl):
                    # The receiver of an immediate invocation is a child of
                    # this call. Bind only after seeing the lambda expression.
                    closures.calls.append((decl, where, caller))
                elif decl and decl.kind in functions:
                    emit(where, caller, Native.capture(decl, cpp), 'call', provenance='const-pointer' if pointer else None)
                else:
                    if info:=clang_sql.opaque(n,decl):
                        sql_actions.append((where,caller,dict(unbound=True,hint=info)))
                    if decl and decl.kind in (K.FIELD_DECL,K.PARM_DECL,K.VAR_DECL):
                        callback(where,decl)
                    name = n.spelling or (decl.spelling if decl else '')
                    g.problem(where, ("Unresolved indirect call " + name).rstrip())
            if n.kind in (K.DECL_REF_EXPR, K.MEMBER_REF_EXPR) and n.referenced:
                decl = n.referenced
                if sessions:
                    sessions.reference(n,where,caller)
                if library(decl):
                    pass
                elif decl.kind == K.VAR_DECL:
                    if decl.storage_class==c.StorageClass.STATIC and n not in table_uses:
                        escaped_tables.add(identity(decl))
                    if local_pointer(decl):
                        call = next((k for k, _ in reversed(path[:-1]) if k.kind == K.CALL_EXPR), None)
                        fn = pointer_operand(next(call.get_children(), None), {'*'}) if call else None
                        if not fn or fn != decl:
                            g.problem(where, 'Escaped function pointer ' + decl.spelling)
                    alias = decl.get_usr() in aliases
                    dest = aliases[decl.get_usr()] if alias else (
                        Native.capture(decl, cpp) if decl.semantic_parent.kind in at_file_scope or
                        decl.storage_class == c.StorageClass.EXTERN else None)
                    if dest:
                        kind, method = classify(path, alias)
                        if kind == 'alias':
                            aliases[method] = dest
                        else:
                            emit(where, caller, dest, kind, method)
                elif decl.kind in functions:
                    # Taking a function's address is not a proven call.
                    parent = next((p for p, _ in reversed(path[:-1])
                                   if p.kind not in (K.UNEXPOSED_EXPR, K.PAREN_EXPR)), None)
                    container = next((p for p, _ in reversed(path[:-1])
                                      if p.kind in (K.VAR_DECL, K.CALL_EXPR) or p.kind in functions), None)
                    table = frozen_table(path)
                    if table:
                        key=identity(table) if Path(file_of(table.location)).suffix in unit_ext else None
                        emit(where, caller, Native.capture(decl, cpp), 'address', table.spelling, key)
                    elif (pointed := local_pointer(container)) and pointed == decl:
                        pass
                    elif not parent or parent.kind != K.CALL_EXPR or parent.referenced != decl:
                        g.problem(where, "Indirect function reference " + decl.spelling)
            if n.kind in (K.ASM_STMT, K.MS_ASM_STMT):
                g.problem(where, "Inline assembly is not modeled")
        if cpp and n.kind == K.LAMBDA_EXPR:
            # The captures run now. The body runs via operator().
            aliases = closures.definitions[clang_closures.owner(n.type)][1]
            children = clang_closures.captures(n)
        elif cpp and n.kind == K.IF_STMT:
            children = lifetime.branches(n)
        else:
            children = enumerate(n.get_children())
        for i, child in children:
            visit(child, cpp, path + [(child, i)], caller, aliases)

    def invoke(tu, decl, where, caller, detail='lambda'):
        item = closures.definitions.get(decl.semantic_parent)
        if item is None:
            emit(where, caller, Native.capture(decl, True), 'call')
            return
        source, aliases = item
        where.setdefault('proof', dict(kind='dispatch',detail=detail,origin=site(g,source)))
        method = decl.get_definition()
        if (not method or not lifetime.project(method) or identity(method) != identity(decl) or
                not any(ch.kind == K.COMPOUND_STMT for ch in method.get_children())):
            g.problem(where, 'Unresolved C++ closure definition')
            return
        if method not in closures.visited:
            if len(closures.visited) >= 256:
                g.problem(where, 'C++ closure specialization budget exceeded')
                return
            closures.register(method)
            name = closures.visited[method]
            collect([method], True, closure=name)
            captured = clang_closures.body_aliases(source, method, aliases)
            for i, child in enumerate(method.get_children()):
                visit(child, True, [(tu.cursor,0),(method,0),(child,i)], (*identity(method), name), captured)
        emit(where, caller, Native.capture(decl, True, closures.visited[method]), 'call', provenance='lambda')

    def process(tu, cpp):
        nonlocal macros,sessions,lifetime,closures
        lifetime = clang_lifetime.Lifetimes(g.sources,binary,unary) if cpp else None
        closures = clang_closures.Closures(library,binary,unary) if cpp else None
        if any(h.include and h.include.name==clang_sql.API for h in tu.get_includes()):
            sessions=clang_sql.Sessions(binary,unary)
            if '/sqlite3-' not in g.data['engine']:
                g.data['engine']+='/sqlite3-'+clang_sql.HEADER[:16]
        nodes = list(tu.cursor.get_children())
        macros = preprocessing(g, tu, nodes)
        roots = [n for n in nodes if not n.kind.is_preprocessing()]
        collect(roots, cpp)
        for i, node in enumerate(roots):
            visit(node, cpp, [(tu.cursor, 0), (node, i)], None, {})
        while lifetime and (lifetime.instances or closures.calls):
            if not lifetime.instances:
                invoke(tu, *closures.calls.popleft())
                continue
            key, instance = lifetime.instances.popitem()
            if key in lifetime.direct:
                continue
            collect([instance], cpp)
            visit(instance, cpp, [(tu.cursor, 0), (instance, 0)], None, {})
        if closures:
            for use, source in closures.unresolved():
                where = annotate(macros, g, site(g, use), use)
                where.setdefault('proof', dict(kind='callback',detail='lambda',origin=site(g,source)))
                g.problem(where, 'Unresolved C++ closure escape')
        if sessions:
            for where,owner,action in sessions.finish():
                if where.get('proof',{}).get('kind')=='macro':
                    key=where['file'],where['line'],where['column'],owner,'sqlite3'
                    occurrences[key]+=1
                    if occurrences[key]>1:
                        where=dict(where,proof=dict(where['proof'],occurrence=occurrences[key]))
                sql_actions.append((where,owner,action))
            sessions=None
        lifetime=closures=None

    macros = {}
    lifetime = None
    closures = None
    sessions = None
    occurrences = defaultdict(int)
    for tu, cpp in units(g):
        occurrences.clear()
        process(tu, cpp)
        table_uses.clear()
        del tu

    for key, (decl, pos, offset, kind, doc) in defs.items():
        if key in conflicts:
            continue
        overload = len(names[pos['file'], decl.name]) > 1
        ident = decl.name + '@' + str(offset) if overload else decl.name
        if overload and key[0] and key[0] != pos['file']:
            ident += '@' + key[0]
        target = g.symbol(pos, decl.name, kind, decl.external and not overload, doc, ident,
                          signature=decl.spelling, typed=True)
        if target:
            symbols[key] = target
            if decl.abi:
                g.add('provides', dict(id=target, **decl.abi))

    for where,parent,operation in sql_actions:
        caller=symbols.get(parent)
        g.data.setdefault('queries',[])
        g.add('queries',where,**{'from':caller or where['file']+'#<module>'},**operation)

    for where, message, choices in selections:
        options, origins = {}, {}
        for ref, loc, name in choices:
            if ref.key in conflicts:
                break
            if ref.key in symbols:
                actual = defs[ref.key][0]
                if actual.cpp != ref.cpp or actual.spelling != ref.spelling:
                    break
                loc = g.ids[symbols[ref.key]]
            key = loc['file'],loc['line'],loc['column']
            if key in origins and origins[key] != ref.key:
                break  # distinct definitions generated at the same macro expansion
            origins[key] = ref.key
            options[key] = dict(file=key[0],line=key[1],column=key[2],end=loc['end'],name=name)
        else:
            if len(options)>1 and 'proof' in where:
                where['proof']['candidates'] = [options[key] for key in sorted(options)]
        g.problem(where, message)

    for where, parent, ref, kind, method, provenance in pending:
        caller = symbols.get(parent)
        target = resolve(ref, where)
        if not target:
            continue
        if kind == 'address':
            if provenance not in escaped_tables and (provenance,ref.key) in bound_slots:
                continue  # All uses local and bound; this slot is accounted for by an actual call.
            if isinstance(target, str):
                g.add('references', where, **{'from': caller or where['file']+'#<module>'},
                      to=target, context='static-const', container=method)
            else:
                g.problem(where, "Unresolved foreign address " + ref.name)
        else:
            g.ref(where, caller, target, kind, method, resolution=provenance)
    return g.data
