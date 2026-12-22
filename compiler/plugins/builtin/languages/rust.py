"""Rust source modules, explicit use trees, static storage, and C ABI declarations."""
from syntax import field, first, text, walk, comment, header
from rust_names import ident as identifier, parts, uses
import re
import json
from collections import defaultdict

reads = {'load', 'len', 'is_empty', 'contains', 'contains_key', 'capacity', 'is_none', 'is_some'}
writes = {'store', 'swap', 'compare_exchange', 'compare_exchange_weak', 'fetch_add', 'fetch_sub',
          'fetch_and', 'fetch_nand', 'fetch_or', 'fetch_xor', 'fetch_update', 'fetch_max',
          'fetch_min', 'insert', 'clear', 'remove', 'push', 'pop', 'replace', 'take', 'set'}
# Result/Option and guard methods can carry a reference to the same storage.
# get() alone does not prove a read: AtomicI32::store takes a shared reference.
views = {'get', 'get_mut', 'first', 'last', 'first_mut', 'last_mut', 'get_unchecked', 'get_unchecked_mut',
         'as_ref', 'as_mut', 'lock', 'try_lock', 'read', 'write', 'try_read', 'try_write', 'borrow', 'borrow_mut'}
unwrap = {'unwrap', 'expect', 'unwrap_unchecked', 'ok'}


def abi_type(n):
    if not n or text(n) == '()':
        return 'void'
    if n.type == 'pointer_type':
        ptr = abi_type(field(n, 'type'))
        if ptr and ptr != 'void':
            return ('*mut ' if first(n, 'mutable_specifier') else '*const ') + ptr
    if n.type == 'array_type':
        el = abi_type(field(n, 'element'))
        length = text(field(n, 'length')).replace('_', '')
        if el and length.isdigit():
            return '[' + el + ';' + length + ']'
    if text(n) in {'i8','u8','i16','u16','i32','u32','i64','u64','f32','f64'}:
        return text(n)
    return {'isize':'i64', 'usize':'u64', 'core::ffi::c_int':'i32', 'std::ffi::c_int':'i32',
            'std::os::raw::c_int':'i32', 'core::ffi::c_char':'char', 'std::ffi::c_char':'char',
            'std::os::raw::c_char':'char'}.get(text(n))


def signature(n):
    if n.type == 'static_item':
        return abi_type(field(n, 'type'))
    params = field(n, 'parameters')
    if not params:
        return None
    ret = abi_type(field(n, 'return_type'))
    args = [abi_type(field(p, 'type')) if p.type == 'parameter' else None
            for p in params.named_children if 'comment' not in p.type]
    if ret and all(args):
        return ret + '(' + ','.join(args) + ')'


def attributes(n):
    out = {}
    prev = n.prev_named_sibling
    while prev and (prev.type == 'attribute_item' or 'comment' in prev.type):
        if prev.type == 'attribute_item':
            name = ''.join(text(k) for k in walk(prev) if k.type == 'identifier')
            if name.startswith('unsafe'):
                name = name[6:]
            value = next((text(k) for k in walk(prev) if k.type == 'string_content'), '')
            if name in ('link_name','export_name') and name in out:
                out['conflicting_linkage'] = name
            out[name] = value
        prev = prev.prev_named_sibling
    return out


def c_abi(n):
    mods = first(n, 'function_modifiers') or n
    ext = first(mods, 'extern_modifier')
    return ext and text(first(ext, 'string_literal')) in ('', '"C"')


def scope(n):
    p = n.parent
    while p and p.type not in ('block', 'source_file', 'declaration_list'):
        p = p.parent
    return p


def payload(pattern):
    """The bound value of a single Option/Result arm, excluding guards."""
    if pattern and pattern.type == 'match_pattern' and len(pattern.named_children) == 1:
        pattern = pattern.named_children[0]
    if (not pattern or pattern.type != 'tuple_struct_pattern' or len(pattern.named_children) != 2 or
            text(field(pattern, 'type')) not in ('Some', 'Ok', 'Option::Some', 'Result::Ok')):
        return
    ident = pattern.named_children[-1]
    if ident.type == 'mut_pattern':
        ident = first(ident, 'identifier')
    if ident and ident.type == 'identifier':
        return ident


def classify(n, alias=False):
    """Return access, operation, and optional lexical alias declaration."""
    x, indexed, borrowed, view = n, False, False, False
    while (p := x.parent):
        if p.type == 'index_expression' and p.named_children[0] == x:
            x, indexed, view = p, True, False
        elif p.type == 'try_expression' and view:
            x = p
        elif p.type == 'parenthesized_expression':
            x = p
        elif p.type == 'reference_expression':
            x, borrowed = p, True
        elif p.type == 'unary_expression' and text(p.children[0]) == '*':
            x = p
        elif p.type == 'field_expression' and field(p, 'value') == x:
            method = text(field(p, 'field'))
            if p.parent.type == 'call_expression' and field(p.parent, 'function') == p:
                if method in writes:
                    return 'write', method, None
                if method in reads:
                    return 'read', method, None
                if view and method in ('map', 'and_then', 'inspect'):
                    args = field(p.parent, 'arguments')
                    if args and len(args.named_children) == 1:
                        closure = first(args, 'closure_expression')
                        params = field(closure, 'parameters') if closure else None
                        if params and len(params.named_children) == 1 and params.named_children[0].type == 'identifier':
                            return 'alias', '', (params.named_children[0],)
                if method in views or (method in unwrap and (view or alias)):
                    x, view = p.parent, True
                    continue
                return 'unknown', method, None
            x = p
        elif p.type in ('assignment_expression', 'compound_assignment_expr') and field(p, 'left') == x:
            if alias and x == n:
                return 'unknown', 'rebound alias', None
            op = next((text(k) for k in p.children if text(k).endswith('=') and not k.is_named), '=')
            return 'write', op, None
        elif p.type == 'match_expression' and field(p, 'value') == x and view:
            bindings = []
            for arm in field(p, 'body').named_children:
                if arm.type != 'match_arm':
                    continue
                pattern = field(arm, 'pattern')
                if text(pattern) in ('None', '_', 'Err(_)'):
                    continue
                item = payload(pattern)
                if not item:
                    return 'unknown', 'unsupported arm', None
                bindings.append(item)
            return ('alias', '', bindings) if bindings else ('unknown', 'unbound match', None)
        elif p.type == 'let_condition' and view and field(p, 'value') == x:
            bound = payload(field(p,'pattern'))
            if bound and p.parent.type in ('if_expression', 'while_expression'):
                return 'alias', '', (bound,)
            return 'unknown', 'unsupported pattern', None
        elif p.type == 'let_declaration' and field(p, 'value') == x and (borrowed or view or (alias and not indexed)):
            if field(p, 'pattern').type == 'identifier' and (view or not first(p, 'mutable_specifier')):
                return 'alias', '', (field(p, 'pattern'),)
            if view and field(p, 'alternative') and (bound := payload(field(p, 'pattern'))):
                return 'alias', '', (bound,)
            return 'unknown', 'mutable alias', None
        else:
            break
    if view:
        return 'unknown', 'returned view', None
    if borrowed or not indexed or (p and p.type == 'token_tree'):
        return 'unknown', 'borrow' if borrowed else 'reference', None
    return 'read', 'index', None


def locate(path, context, imports, imported=False):
    if path[0] == 'crate':
        return path[1:]
    if path[0] == 'self':
        return context + path[1:]
    if path[0] == 'super':
        while path and path[0] == 'super':
            path, context = path[1:], context[:-1]
        return context + path
    if path[0] in imports:
        return imports[path[0]] + path[1:]
    return path if imported else context + path



def module(file):
    path = file[:-3].split('/')
    if path[0] == 'src':
        path.pop(0)
    if path[-1] in ('mod','lib','main'):
        path.pop()
    return tuple(path)


def enabled(g, file, node, features):
    prev = node.prev_named_sibling
    while prev and (prev.type == 'attribute_item' or 'comment' in prev.type):
        attr = re.sub(r'\s+', '', text(prev))
        if prev.type == 'attribute_item' and attr.startswith('#[cfg'):
            cond = re.fullmatch(r'#\[cfg\((not\()?feature="([\w-]+)"(?(1)\))\)\]', attr)
            if not cond:
                g.problem(g.loc(file,prev.start_byte),'Unsupported configuration attribute','macro-boundary')
                return False
            if bool(features.get(cond[2])) == bool(cond[1]):
                g.data.setdefault('skipped',[])
                g.add('skipped',g.loc(file,node.start_byte,node.end_byte))
                return False
        prev = prev.prev_named_sibling
    return True


def analyze(g, roots, parser, options):
    defs, declarations = {}, []
    imports = defaultdict(dict)
    for file,root in roots.items():
        mod = module(file)
        stack = [(root,())]
        while stack:
            n,prefix = stack.pop()
            if not enabled(g,file,n,options.get('features',{})):
                continue
            where = g.loc(file,n.start_byte,n.end_byte)
            if n.type in ('use_declaration', 'extern_crate_declaration'):
                if n.type == 'extern_crate_declaration':
                    crate = field(n, 'name')
                    imported = [((identifier(crate),), identifier(field(n, 'alias') or crate))]
                else:
                    imported = uses(field(n, 'argument'))
                for path,name in imported:
                    if name == '*' or name in imports[file]:
                        g.problem(where,'Wildcard or ambiguous import '+name)
                        continue
                    imports[file][name] = locate(path,mod,{},True)
                    g.anchor(where,'import',None,module=path[0],name=name)
            if n.type in ('impl_item','mod_item','trait_item'):
                prefix += (text(field(n,'name') or field(n,'type')),)
            if n.type in ('function_item','static_item','function_signature_item','const_item'):
                name = identifier(field(n,'name'))
                path = mod + prefix + (name,)
                attrs = attributes(n)
                if path in defs or 'conflicting_linkage' in attrs:
                    g.problem(where,'Ambiguous Rust definition '+name)
                    defs[path] = None
                    continue
                foreign = n.parent.type == 'declaration_list' and n.parent.parent.type == 'foreign_mod_item'
                if foreign:
                    if not c_abi(n.parent.parent):
                        g.problem(where,'Unsupported foreign ABI '+name)
                        continue
                    defs[path] = dict(abi='C',name=attrs.get('link_name',name),signature=signature(n),
                                      function=n.type != 'static_item')
                    continue
                if n.type == 'function_signature_item':
                    continue
                category = {'static_item':'state','const_item':'value'}.get(n.type,'function')
                body = field(n,'body')
                ident = g.symbol(where,'.'.join((*prefix,name)),category,bool(first(n,'visibility_modifier')),
                                 comment(n),signature=header(n,body),node=n)
                if not ident:
                    continue
                defs[path] = ident
                if ('no_mangle' in attrs or 'export_name' in attrs) and (c_abi(n) or category == 'state'):
                    g.add('provides',{},id=ident,abi='C',name=attrs.get('export_name',name),signature=signature(n))
                if body:
                    declarations.append((file,n,ident))
                continue
            if n.type == 'macro_definition':
                continue
            stack.extend((child,prefix) for child in reversed(n.named_children))
    for file,n,caller in declarations:
        inspect(g,file,n,caller,defs,imports[file])


def inspect(g,file,declaration,caller,defs,imports):
    mod = module(file)
    body = field(declaration,'body')
    bindings = defaultdict(list)
    for p in field(declaration,'parameters').named_children:
        if p.type == 'parameter':
            bindings[text(field(p,'pattern'))].append((body,0,None))
    def binding(name,node):
        for scope,start,value in reversed(bindings.get(name,())):
            if start <= node.start_byte and scope.start_byte <= node.start_byte < scope.end_byte:
                return True,value
        return False,None

    def expression(node):
        if node.type == 'string_literal':
            try:
                return dict(kind='literal',value=json.loads(text(node)))
            except ValueError:
                pass
        if node.type in ('identifier','scoped_identifier'):
            path = parts(node)
            local,ref = binding(path[0],node)
            if local:
                return ref if isinstance(ref,dict) and 'chain' in ref else dict(kind='unknown')
            expanded = locate(path,mod,imports,True)
            return dict(module=expanded[0],chain=[dict(name=name) for name in expanded[1:]])
        if node.type in ('try_expression','parenthesized_expression','reference_expression'):
            return expression(node.named_children[-1])
        if node.type == 'field_expression':
            base = expression(field(node,'value'))
            return {**base,'chain':base.get('chain',[])+[dict(name=text(field(node,'field')))]}
        if node.type == 'call_expression':
            base = expression(field(node,'function'))
            chain = base.get('chain',[])
            if chain:
                args = [expression(a) for a in field(node,'arguments').named_children]
                return {**base,'chain':chain[:-1]+[{**chain[-1],'args':args}]}
        return dict(kind='unknown')

    stack = [body]
    while stack:
        n = stack.pop()
        at = g.loc(file,n.start_byte,n.end_byte)
        if n.type == 'macro_invocation':
            g.problem(at,'Unexpanded Rust macro '+text(field(n,'macro')),'macro-boundary')
            continue
        if n.type == 'let_declaration':
            name = field(n,'pattern')
            val = field(n,'value')
            if name.type == 'identifier':
                open_type = re.search(r'\bdyn\b',text(field(n,'type')))
                shape = expression(val) if val and not open_type and not first(n,'mutable_specifier') else None
                bindings[text(name)].append((scope(n),n.end_byte,shape))
        if n.type == 'call_expression':
            fun = field(n,'function')
            shape = expression(n)
            root = shape.get('module')
            if root and root not in ('std','core','self','super','crate') and shape.get('chain') and \
                    (root,) != mod and root not in {p[0] for p in defs}:
                g.anchor(at,'call',caller,**shape,boundary=dict(summary='External crate call'))
            elif fun.type == 'identifier' and binding(text(fun),n)[0]:
                g.problem(at,'Indirect callable '+text(fun),'dynamic-dispatch')
            elif fun.type == 'field_expression':
                obj = field(fun,'value')
                local,value = binding(text(obj),n)
                if local and not value:
                    g.problem(at,'Unproven method receiver '+text(fun),'dynamic-dispatch')
        if n.type in ('identifier','scoped_identifier') and n.parent.type not in ('scoped_identifier','parameter',
                'scoped_type_identifier','attribute','use_declaration','use_as_clause'):
            if n.parent.type == 'let_declaration' and field(n.parent,'pattern') == n:
                continue
            path = parts(n)
            local,value = binding(path[0],n)
            dest = value if local else defs.get(locate(path,mod,imports))
            if dest and (isinstance(dest,str) or 'abi' in dest):
                kind = ('function' if dest['function'] else 'state') if isinstance(dest,dict) else g.ids[dest]['kind']
                if kind == 'value':
                    g.depend(caller, dest)
                if kind == 'function':
                    if n.parent.type == 'call_expression' and field(n.parent,'function') == n:
                        g.ref(at,caller,dest,'call')
                    elif isinstance(dest,str):
                        g.add('references',at,**{'from':caller},to=dest)
                    else:
                        g.problem(at,'Foreign function address escapes','callback-escape')
                if kind == 'state':
                    effect,method,aliases = classify(n,local)
                    if effect == 'alias':
                        for name in aliases:
                            parent = name.parent
                            if parent.type == 'let_declaration':
                                bindings[text(name)].append((scope(parent),parent.end_byte,dest))
                            else:
                                g.ref(at,caller,dest,'unknown','pattern')
                    else:
                        g.ref(at,caller,dest,effect,method)
        stack.extend(reversed(n.named_children))
