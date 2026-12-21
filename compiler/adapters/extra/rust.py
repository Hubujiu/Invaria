"""Rust source modules, explicit use trees, static storage, and C ABI declarations."""
from syntax import field, first, text, walk, comment, header
from rust_macros import executable_arguments, macro_shadows, review_attribute, standard_macro
from rust_dispatch import Methods
from rust_names import driver_imports, ident as identifier, param_macros, parts, uses
from rust_sql import Rusqlite
from sql_hints import rust_argument

reads = {'load', 'len', 'is_empty', 'contains', 'contains_key', 'capacity', 'is_none', 'is_some'}
writes = {'store', 'swap', 'compare_exchange', 'compare_exchange_weak', 'fetch_add', 'fetch_sub',
          'fetch_and', 'fetch_nand', 'fetch_or', 'fetch_xor', 'fetch_update', 'fetch_max',
          'fetch_min', 'insert', 'clear', 'remove', 'push', 'pop', 'replace', 'take', 'set'}
# Result/Option and guard methods can carry a reference to the same storage.
# get() alone does not prove a read: AtomicI32::store takes a shared reference.
views = {'get', 'get_mut', 'first', 'last', 'first_mut', 'last_mut', 'get_unchecked', 'get_unchecked_mut',
         'as_ref', 'as_mut', 'lock', 'try_lock', 'read', 'write', 'try_read', 'try_write', 'borrow', 'borrow_mut'}
unwrap = {'unwrap', 'expect', 'unwrap_unchecked', 'ok'}


def rust_module(file):
    path = file[4:-3].split('/')
    if path[-1] in ('mod', 'lib', 'main'):
        path.pop()
    return tuple(path)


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


def match_guard(arm):
    # Tree-sitter places the executable guard under match_pattern.
    pattern = field(arm, 'pattern')
    return field(pattern, 'condition') if pattern else None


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


def analyze(g, roots, profile, loc, macro_imports, maps=None):
    modules = {f: rust_module(f) for f in roots}
    drivers = driver_imports(roots)
    defs, owners, aliases = {}, {}, []
    methods = Methods()
    for file, root in roots.items():
        mod = modules[file]
        shadows = macro_shadows(root)
        params = param_macros(drivers.get(file, {}))
        for n in walk(root):
            methods.binding(n)
            where = loc(file, n.start_byte, n.end_byte)
            if n.type in ('attribute_item','inner_attribute_item'):
                if reason := review_attribute(n):
                    g.problem(where,reason)
            if n.type == 'macro_invocation' and (not standard_macro(n) or text(field(n,'macro')) in shadows):
                name = text(field(n, 'macro'))
                if name not in params or executable_arguments(n):
                    g.problem(where, "Rust expansion is not modeled: "+name+"!")
            if n.type == 'macro_definition':
                g.problem(where, 'Rust macro bodies require expansion')
            if n.type == 'mod_item' and 'path' in attributes(n):
                g.problem(where, 'Rust module path override is not modeled')
            if n.type in ('struct_item','trait_item'):
                methods.record(n,mod,text(field(n,'name')))
            if n.type == 'use_declaration' and n.parent == root and first(n, 'visibility_modifier'):
                for path, key in uses(field(n, 'argument')):
                    if path and key != '*':
                        aliases.append((mod + (key,), locate(path,mod,{},True),where))
            if n.type not in ('function_item', 'function_signature_item', 'static_item', 'const_item'):
                continue
            name = text(field(n, 'name')).removeprefix('r#')
            if not name:
                continue
            attrs = attributes(n)
            if 'conflicting_linkage' in attrs:
                g.problem(where, 'Conflicting Rust ' + attrs['conflicting_linkage'] + ' attributes')
                continue
            if any(k.startswith('cfg') for k in attrs):
                g.problem(where, "Conditional Rust definition " + name)
            # External items occupy lexical Rust paths too. Distinct modules
            # may use the same local name for unrelated native symbols.
            parent, prefix = n.parent, ()
            while parent:
                if parent.type in ('mod_item', 'impl_item', 'trait_item'):
                    prefix = (text(field(parent, 'name') or field(parent, 'type')),) + prefix
                parent = parent.parent
            path = mod + prefix + (name,)
            if n.parent.type == 'declaration_list' and n.parent.parent.type == 'foreign_mod_item':
                block = n.parent.parent
                if block.parent.type == 'block' or any(k.startswith('cfg') for k in attributes(block)):
                    g.problem(where, "Scoped or conditional foreign block " + name)
                elif c_abi(block):
                    if path in defs:
                        g.problem(where, "Ambiguous foreign declaration " + name)
                    else:
                        params = field(n, 'parameters')
                        arity = sum(p.type == 'parameter' for p in params.named_children) if params else None
                        defs[path] = dict(abi="C", name=attrs.get("link_name", name), signature=signature(n),
                                          function=n.type != 'static_item', arity=arity)
                else:
                    g.problem(where, "Unsupported foreign ABI " + name)
                continue
            if n.type == 'function_signature_item':
                methods.record(n,mod,name)
                continue
            kind = {'static_item':'state', 'const_item':'value'}.get(n.type,'function')
            # A single macro call can generate the same method for several
            # receivers. Anchor each to its own invocation argument when
            # rust-analyzer can trace that token, preserving the full proof.
            if kind == 'function' and prefix and where.get('proof', {}).get('kind') == 'macro':
                container = n.parent.parent
                receiver = field(container, 'type') if container and container.type == 'impl_item' else None
                if receiver:
                    token = loc(file, receiver.start_byte).get('proof', {}).get('spelling')
                    if (token and token['file'] == file and where['line'] <= token['line'] <= where['end']
                            and (token['line'] != where['line'] or token['column'] >= where['column'])):
                        where = {**where, 'line': token['line'], 'column': token['column']}
            public = first(n, 'visibility_modifier') is not None
            canonical = '.'.join((*prefix, name))
            target = g.symbol(where, canonical, kind, public, comment(n),
                              signature=header(n, field(n, 'body')) if kind == 'function' else None)
            if kind=='function':
                methods.record(n,mod,name,target)
            if not target:
                continue
            if path in defs and defs[path] != target:
                g.problem(where, 'Ambiguous Rust path ' + '::'.join(path))
            defs[path] = target
            owners[file, n] = target
            if ('no_mangle' in attrs or 'export_name' in attrs) and (kind == 'state' or c_abi(n)):
                g.add('provides', dict(id=target, abi="C", name=attrs.get('export_name', name), signature=signature(n)))
    # Resolve public use chains independent of lexical file order. A cycle
    # without a definition remains unresolved in the normal import pass.
    while aliases:
        pending = []
        for path, original, where in aliases:
            if original not in defs:
                pending.append((path, original, where))
            elif path in defs and defs[path] != defs[original]:
                g.problem(where, 'Conflicting Rust re-export ' + '::'.join(path))
            else:
                defs[path] = defs[original]
        if len(pending) == len(aliases):
            break
        aliases = pending
    for file, root in roots.items():
        inspect(g, file, root, modules[file], defs, owners, loc, methods, macro_imports.get(file, {}),
                drivers.get(file), (maps or {}).get(file))


def inspect(g, file, root, mod, defs, owners, loc, methods, macro_imports, driver, expansion):
    imports, locals_at = {}, {}
    pending_functions = {}
    names = {path[-1] for path in defs}
    prefixes = {path[:i] for path in defs for i in range(1, len(path))}

    for n in walk(root):
        site = loc(file, n.start_byte, n.end_byte)
        if n.type == 'extern_crate_declaration':
            name = text(field(n, 'name'))
            if (name,) in prefixes:
                imports[text(field(n, 'alias')) or name] = (name,)
        if n.type == 'use_declaration' and field(n, 'argument'):
            for path, key in uses(field(n, 'argument')):
                if not path or path[0] in ('std', 'alloc', 'core'):
                    continue
                resolved = locate(path, mod, imports, True)
                target = defs.get(resolved)
                if key == '*' or n.parent != root:
                    g.problem(site, 'Unsupported scoped or wildcard Rust import ' + '::'.join(path))
                elif target or resolved in prefixes or resolved in methods.types or resolved in methods.traits:
                    if imports.get(key, resolved) != resolved:
                        g.problem(site, 'Ambiguous Rust import ' + key)
                    imports[key] = resolved
                    if isinstance(target, str):
                        g.add('imports', site, target=g.ids[target]['file'], names=[g.ids[target]['name']])
                        if first(n, 'visibility_modifier'):
                            g.expose(site, key, target)
                elif len(path) == 2 and path[0] == 'crate' and macro_imports.get(key) == path[1]:
                    # The expansion phase has resolved the macro namespace.
                    # A value imported by this same path still wins above.
                    continue
                elif path[0] in ('crate', 'self', 'super') or path[-1] in names:
                    g.problem(site, 'Unresolved Rust import ' + '::'.join(path))
        if n.type == 'let_declaration':
            pattern = field(n, 'pattern')
            bound = payload(pattern) if field(n, 'alternative') else None
            if bound or (pattern and pattern.type == 'identifier'):
                name = bound or pattern
                locals_at.setdefault(identifier(name), []).append([n.end_byte, scope(n).end_byte, name, None])
            elif pattern:
                # Even an unsupported destructuring pattern hides an older
                # binding. Never reuse that binding as e.g. a safe SELECT.
                for k in walk(pattern):
                    if k.type not in ('identifier', 'shorthand_field_identifier') or k == field(k.parent, 'type'):
                        continue
                    key = identifier(k)
                    locals_at.setdefault(key, []).append([n.end_byte, scope(n).end_byte, k, None])
                    if key in names or key in imports:
                        g.problem(site, 'Unsupported Rust pattern ' + key)
        if n.type == 'function_item' and field(n, 'parameters'):
            for arg in field(n, 'parameters').named_children:
                name = identifier(field(arg, 'pattern'))
                locals_at.setdefault(name, []).append([n.start_byte, n.end_byte, arg, None])
        if n.type in ('for_expression', 'closure_expression', 'let_condition', 'match_arm'):
            # A loop or closure parameter shadows a prior storage alias only
            # within the body, never on its own right-hand side.
            body = field(n, 'body') or field(n, 'value')
            patterns = [field(n, 'pattern')]
            if n.type == 'match_arm' and (guard := match_guard(n)):
                # Arm bindings scope over the guard and result. References
                # in the guard (e.g. db.is_autocommit()) bind no new names.
                body = n
                patterns = [p for p in patterns[0].named_children if p != guard]
            if n.type == 'let_condition':
                body = field(n.parent, 'consequence') or field(n.parent, 'body')
            if n.type == 'closure_expression':
                params = field(n, 'parameters')
                patterns = params.named_children if params else []
            if body:
                for pat in filter(None, patterns):
                    for ident in walk(pat):
                        if ident.type in ('identifier','shorthand_field_identifier') and ident != field(ident.parent, 'type'):
                            locals_at.setdefault(identifier(ident), []).append([body.start_byte, body.end_byte, ident, None])

    bindings = {row[2]:row for rows in locals_at.values() for row in rows}

    def local_at(key,n):
        key = key.removeprefix('r#')
        for row in reversed(locals_at.get(key, ())):
            if row[0] <= n.start_byte < row[1]:
                # A collision with a project declaration must still reach
                # the conservative hygiene check in visit().
                if (expansion and key not in names and key not in imports and
                        expansion.binding_context(n.start_byte) != expansion.binding_context(row[2].start_byte)):
                    continue
                return row

    sql = Rusqlite(root, driver, local_at, lambda n: loc(file, n.start_byte, n.end_byte),
                   macro_shadows(root)) if driver else None

    def visit(n, caller, context):
        if n.type == 'macro_invocation' and text(field(n, 'macro')) == 'stringify':
            return
        if n.type in ('use_declaration', 'extern_crate_declaration', 'attribute_item', 'foreign_mod_item', 'function_signature_item',
                      'parameters', 'type_arguments', 'line_comment', 'block_comment', 'visibility_modifier'):
            return
        if n.type == 'function_item':
            caller = owners.get((file, n))
        if n.type == 'mod_item':
            context = context + (text(field(n, 'name')),)
        if n.type == 'match_arm' and (guard := match_guard(n)):
            visit(guard, caller, context)
        client = sql and sql.inspect(g, n, caller)
        if n.type == 'call_expression':
            here=loc(file,n.start_byte,n.end_byte)
            bound=client or (methods.names and methods.inspect(g,n,here,caller,context,imports,local_at,locate))
            if not bound and (arg:=rust_argument(n,local_at)):
                g.data.setdefault('queries',[])
                g.add('queries',here,**{'from':caller or file+'#<module>'},unbound=True,hint=arg)
        if n.type not in ('identifier', 'scoped_identifier'):
            for k in n.named_children:
                if k not in (field(n, 'name'), field(n, 'pattern'), field(n, 'type')):
                    visit(k, caller, context)
            return
        path = parts(n)
        first_name = path[0]
        row = local_at(first_name,n)
        site = loc(file, n.start_byte, n.end_byte)
        if row:
            target = row[3]
            definition = loc(file,row[2].start_byte)
            if ('proof' in site or 'proof' in definition) and (first_name in imports or first_name in names):
                g.problem(site,'Rust macro hygiene conflict for '+first_name)
                return
            if not target:
                return
        else:
            key = locate(path, context, imports)
            target = defs.get(key)
            if not target and key in methods.types:
                return
        if not target:
            if (len(path) > 1 and first_name in ('std', 'alloc', 'core') and
                    first_name not in imports and (first_name,) not in prefixes):
                return  # std::mem::replace is not a bare project function named replace
            if first_name in ('crate', 'super', 'self') or path[-1] in names or first_name in imports:
                g.problem(site, 'Unresolved Rust reference ' + '::'.join(path))
            return
        f = (n.parent.type == 'call_expression' and field(n.parent, 'function') == n)
        if isinstance(target, dict):
            is_fn = target['function']
            if f and is_fn:
                args = field(n.parent, 'arguments')
                if not args or sum('comment' not in a.type for a in args.named_children) != target['arity']:
                    g.problem(site, 'Foreign call arity mismatch ' + text(n))
                    return
        else:
            if g.ids[target]['kind'] == 'value':
                return
            is_fn = g.ids[target]['kind'] == 'function'
        if is_fn:
            if f:
                if row:
                    pending_functions.pop(row[2], None)
                g.ref(loc(file, n.start_byte, n.parent.end_byte), caller, target, 'call',
                      resolution='immutable-alias' if row else None)
            elif (n.parent.type == 'let_declaration' and not row and field(n.parent, 'value') == n and
                  not first(n.parent, 'mutable_specifier') and field(n.parent, 'pattern').type == 'identifier'):
                dest = field(n.parent, 'pattern')
                bindings[dest][3] = target
                pending_functions[dest] = site
            else:
                g.problem(site, 'Indirect Rust function reference ' + text(n))
        else:
            kind, method, local = classify(n, row is not None)
            if kind == 'alias':
                if all(ident in bindings for ident in local):
                    for ident in local:
                        bindings[ident][3] = target
                else:
                    g.ref(site, caller, target, 'unknown', 'unbound alias')
            else:
                g.ref(site, caller, target, kind, method)
    visit(root, None, mod)
    for name, site in pending_functions.items():
        g.problem(site, 'Indirect Rust function reference ' + text(name))
