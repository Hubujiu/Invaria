"""The compiler sees a closed, virtual src/ tree. No compile_commands, plugins or host includes."""
from ctypes import c_uint
import json
import posixpath
from pathlib import Path
import tempfile

import clang.cindex as c
import re
from clang_proofs import annotate, dynamic, file_of, preprocessing, spelling_token
from graph import Graph, structural_digest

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
at_file_scope = {K.TRANSLATION_UNIT, K.NAMESPACE, K.LINKAGE_SPEC, K.CLASS_DECL, K.STRUCT_DECL}
arrays = {'CONSTANTARRAY', 'INCOMPLETEARRAY', 'VARIABLEARRAY'}
refs = {'LVALUEREFERENCE', 'RVALUEREFERENCE', 'POINTER'}
root = '/project/'
unit_ext = {'.c', '.cc', '.cpp', '.cxx'}
system = "/stubs/"
functions = {K.FUNCTION_DECL, K.CXX_METHOD, K.CONSTRUCTOR, K.DESTRUCTOR}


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

def definition(node):
    if node.kind in functions:
        return node.is_definition()
    if node.kind != K.VAR_DECL or node.semantic_parent.kind not in at_file_scope:
        return False
    # A C tentative definition (int stock[2];) isn't is_definition() in libclang.
    return node.is_definition() or (node.storage_class != c.StorageClass.EXTERN and
                                    node.semantic_parent.kind not in (K.CLASS_DECL, K.STRUCT_DECL))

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
        return 'unknown', k.name.lower()
    return ('unknown' if handle else 'read'), 'reference' if handle else 'value'


def units(g, options, stubs):
    # Flags are selected here. Never pass through a compiler commandline,
    # response file, compiler plugin, or include directory from the host.
    index = c.Index.create()
    seen = set()
    with tempfile.TemporaryDirectory() as work:
        overlay = Path(work) / 'vfs.json'
        roots = []
        files = {root + k: v for k, v in g.sources.items()}
        for name, source in stubs.items():
            if not re.fullmatch(r'[a-zA-Z0-9_.+-]+(?:/[a-zA-Z0-9_.+-]+)*', name) or '..' in name.split('/'):
                raise ValueError('Invalid virtual header path')
            files[system + name] = source.encode()
        for i, (name, body) in enumerate(files.items()):
            target = Path(work, str(i))
            target.write_bytes(body)
            roots.append({'type': 'file', 'name': name, 'external-contents': str(target)})
        overlay.write_text(json.dumps({'version': 0, 'fallthrough': False,
                                       'use-external-names': False, 'roots': roots}))
        flags = ['-I' + root + 'src', '-isystem', system]
        for key, value in sorted(options.get('defines', {}).items()):
            if not re.fullmatch(r'[A-Za-z_]\w*', key, re.ASCII) or not isinstance(value, int):
                raise ValueError('Only named integer defines are supported')
            flags.append('-D' + key + '=' + str(int(value)))
        for directory in options.get('include', []):
            if not re.fullmatch(r'[\w./+-]+', directory) or '..' in directory.split('/'):
                raise ValueError('Invalid project include path')
            flags.append('-I' + root + directory)
        for file in sorted(g.sources, key=lambda f: (Path(f).suffix not in unit_ext, f)):
            if file in seen and Path(file).suffix not in unit_ext:
                continue
            cpp = Path(file).suffix not in {'.c', '.h'}
            standard = options.get('cpp', 'c++17') if cpp else options.get('c', 'c23')
            if not re.fullmatch(r'(gnu|c)(\+\+)?\d\d',standard):
                raise ValueError('Unsupported language standard')
            args = ['-x', 'c++' if cpp else 'c', '-std=' + standard, '-target', 'x86_64-unknown-linux-gnu',
                    '-fsyntax-only', '-nostdinc', '-Werror=date-time', '-Xclang', '-source-date-epoch',
                    '-Xclang', '0', '-ivfsoverlay', str(overlay), *flags]
            tu = index.parse(root + file,args=args,options=c.TranslationUnit.PARSE_DETAILED_PROCESSING_RECORD)
            for h in tu.get_includes():
                if h.include:
                    target = posixpath.normpath(h.include.name).removeprefix(root)
                    seen.add(target)
                    origin = file_of(h.location)
                    if origin in g.sources and target in g.sources:
                        g.add('imports',g.loc(origin,h.location.offset),target=target,names=[])
            errors = False
            for d in tu.diagnostics:
                if d.severity >= c.Diagnostic.Error:
                    src = file_of(d.location)
                    where = g.loc(src, d.location.offset) if src in g.sources else g.loc(file, 0)
                    g.error(where, "Clang: " + d.spelling.replace(root,''),'TYPE' if d.category_number == 2 else 'SYNTAX')
                    errors = True
            if not errors:
                yield tu, cpp


def argument(n):
    if n.kind == K.UNEXPOSED_EXPR:
        child = next(n.get_children(),None)
        if child:
            return argument(child)
    if n.kind == K.STRING_LITERAL:
        try:
            return dict(kind='literal', value=json.loads(n.spelling))
        except ValueError:
            pass
    if n.kind == K.DECL_REF_EXPR and n.referenced:
        return dict(kind='ref', name=n.spelling, id=n.referenced.get_usr())
    if n.kind == K.UNARY_OPERATOR and unary(n) == '&':
        return dict(kind='address', operand=argument(next(n.get_children())))
    return dict(kind='unknown')


def extract(data):
    g = Graph(data['files'],'libclang@18.1.1/x86_64-linux-gnu')
    # Values only. Don't retain a cursor (and hence its entire translation
    # unit) during the join of definitions and uses across translation units.
    definitions, uses = {}, []
    for tu, cpp in units(g, data['options'], data['virtualStubs']):
        children = list(tu.cursor.get_children())
        macros, expansions = preprocessing(g,tu,children)
        for top in children:
            if file_of(top.location) not in g.sources:
                continue
            for n in project_nodes(top):
                if not definition(n) or not n.spelling or file_of(n.location) not in g.sources:
                    continue
                function = n.kind in functions
                external = n.linkage == c.LinkageKind.EXTERNAL
                where = site(g,n,True)
                name = n.spelling
                ident = name
                if n.kind in (K.CXX_METHOD,K.CONSTRUCTOR,K.DESTRUCTOR):
                    ident = n.semantic_parent.spelling + '::' + name
                key = identity(n)
                item = g.symbol(where,name,'function' if function else 'state',external,
                                (n.brief_comment or ''),ident,signature=n.type.spelling,typed=True)
                if not item:
                    continue
                parts = []
                for token in n.get_tokens():
                    if token.kind == c.TokenKind.COMMENT:
                        continue
                    parts.append(token.spelling.encode())
                    expansion = expansions.get((where['file'],token.location.offset))
                    if expansion:
                        parts.append(expansion)
                definitions.setdefault(key,set()).add((item,n.type.get_canonical().spelling,cpp))
                if c_linkage(n,cpp):
                    g.add('provides',{},id=item,abi='C',name=name,signature=shape(n.type))
                caller = item if function else where['file'] + '#<module>'
                aliases = {}
                stack = [[(n,0)]]
                while stack:
                    path = stack.pop()
                    leaf = path[-1][0]
                    parts.append(f'{len(path)}:{leaf.kind.value}:{leaf.spelling}'.encode())
                    stack.extend(path+[(child,i)] for i,child in reversed(list(enumerate(leaf.get_children()))))
                    if leaf.kind not in (K.CALL_EXPR,K.DECL_REF_EXPR) or file_of(leaf.location) not in g.sources:
                        continue
                    target = leaf.referenced
                    at = annotate(macros,g,site(g,leaf),leaf)
                    if leaf.kind == K.CALL_EXPR:
                        if not target or target.kind not in functions or dynamic(leaf):
                            g.problem(at,'Dynamic or indirect call: '+(leaf.spelling or 'pointer'),'dynamic-dispatch')
                            continue
                        if target.kind in (K.CONSTRUCTOR,K.DESTRUCTOR) and not target.is_definition():
                            continue
                        if library(target):
                            g.anchor(at,'call',caller,module=file_of(target.location).removeprefix(system),
                                     chain=[dict(name=target.spelling,args=[argument(a) for a in leaf.get_arguments()])],
                                     boundary=dict(summary='Unmodeled external call: '+target.spelling))
                            continue
                        kind, method = 'call', None
                    elif not target:
                        continue
                    elif target.kind in functions:
                        # A function used as the callee is already present above.
                        if any(p.kind == K.CALL_EXPR and p.referenced == target and path[i+1][1] == 0
                               for i,(p,_) in enumerate(path[:-1])):
                            continue
                        kind, method = 'reference', 'callback'
                    elif target.kind == K.VAR_DECL:
                        alias = target.get_usr() in aliases
                        if alias:
                            target = aliases.get(target.get_usr())
                            if target is None:
                                continue
                        elif target.semantic_parent.kind not in at_file_scope:
                            continue
                        kind, method = classify(path,alias)
                        if kind == 'alias':
                            aliases[method] = target
                            continue
                        if alias and method == 'pointer reassignment':
                            aliases[leaf.referenced.get_usr()] = None
                            kind = 'unknown'
                    else:
                        continue
                    external = dict(abi='C',name=target.spelling,signature=shape(target.type)) if c_linkage(target,cpp) else None
                    uses.append((at,caller,kind,method,identity(target),target.type.get_canonical().spelling,cpp,external))
                g.data['scopes'][where['file']][item] = structural_digest(parts)
    for where,caller,kind,method,key,signature,cpp,external in uses:
        found = definitions.get(key,set())
        same = [item for item,typ,mode in found if typ == signature and cpp == mode]
        if len(same) == len(found) == 1:
            if kind == 'reference':
                g.add('references',where,**{'from':caller},to=same[0])
            else:
                g.ref(where,caller,same[0],kind,method)
        elif external and not same:
            g.ref(where,caller,external,kind,method)
        else:
            g.problem(where,'No unique definition for '+key[1])
    return g.data
