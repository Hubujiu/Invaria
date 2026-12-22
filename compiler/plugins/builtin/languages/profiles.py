"""CST-backed source profiles. Bind declarations and scopes before classifying operations.

There is deliberately no repository-wide 'find a function with the same name'
fallback. Unknown uses of a resolved state are retained as unknown accesses.
"""
from dataclasses import dataclass
from declarations import Unit, ancestors
from syntax import field, first, text, walk
import lua_bindings

identifiers = {'identifier', 'simple_identifier', 'name', 'constant', 'self', 'variable_name',
               'relative_scope', 'type_identifier', 'this', 'super'}
separators = {'.', '::', '?.', '\\'}
writes = {'=', '+=', '-=', '*=', '/=', '%=', '++', '--', '&=', '|=', '^=', '<<=', '>>=', '??=', '||=', '&&=', '**=', '.='}
mutators = {
    'csharp': {'Add', 'TryAdd', 'Remove', 'Clear', 'Update', 'Insert', 'RemoveAt', 'AddOrUpdate'},
    'kotlin': {'put', 'putAll', 'add', 'remove', 'clear', 'set', 'replace', 'removeAt'},
    'scala': {'update', 'put', 'addOne', 'remove', 'clear', 'set', 'append'},
    'ruby': {'store', 'clear', 'update', 'merge!', 'delete', 'delete_if', 'push', 'replace', 'pop'},
    'swift': {'append', 'remove', 'removeAll', 'insert', 'updateValue', 'removeValue'},
    'dart': {'add', 'putIfAbsent', 'update', 'remove', 'clear', 'insert', 'removeAt'},
}
readers = {'Count', 'Length', 'count', 'size', 'length', 'isEmpty', 'containsKey', 'contains',
           'ContainsKey', 'Contains', 'get', 'fetch', 'getValue', 'getOrDefault', 'include?', 'key?'}
dynamic = {'eval', 'class_eval', 'module_eval', 'instance_eval', 'send', 'public_send', 'const_get',
           '__send__','call_user_func', 'GetField', 'GetProperty', 'GetMethod', 'GetValue', 'loadstring'}
reflection_apis = {
    'ruby': {'define_method','define_singleton_method','remove_method','alias_method','const_set',
             'method','public_method','singleton_method','prepend','extend'},
    'php': {'call_user_func_array','forward_static_call','forward_static_call_array',
            'ReflectionMethod','ReflectionClass','ReflectionFunction','ReflectionProperty'},
    'csharp': {'GetMethods','GetMember','GetMembers','GetFields','GetProperties','InvokeMember',
               'CreateDelegate','CreateInstance','GetRuntimeMethod','GetRuntimeField','GetRuntimeProperty'},
    'kotlin': {'forName','getMethod','getMethods','getDeclaredMethod','getDeclaredMethods','getField',
               'getDeclaredField','getFields','getDeclaredFields','callBy'},
    'scala': {'forName','getMethod','getDeclaredMethod','getField','getDeclaredField','reflectMethod','reflectField'},
    'swift': {'NSSelectorFromString','performSelector','perform','class_getInstanceMethod','class_getClassMethod'},
    'dart': {'reflect','reflectClass','reflectType','currentMirrorSystem','noSuchMethod'},
    'lua': {'load','rawset','setmetatable','getmetatable'}
}


def tokens(n, skip):
    """Include expression subtrees inside interpolated strings, never the text as identifiers."""
    if n in skip or 'comment' in n.type:
        return
    if n.type in identifiers or not n.child_count:
        yield n
        return
    for child in n.children:
        yield from tokens(child, skip)


def pairs(values):
    pending, result = [], {}
    close = {')': '(', ']': '[', '}': '{'}
    for i, value in enumerate(values):
        if value in close.values():
            pending.append(i)
        elif value in close and pending and values[pending[-1]] == close[value]:
            result[pending.pop()] = i
    return result


@dataclass
class Local:
    name: object
    start: int
    end: int
    target: str = ''


def local_names(unit, fn):
    if not fn:
        return []
    result = []
    for n in walk(fn.node):
        if n.type in ('simple_parameter', 'formal_parameter', 'parameter'):
            name = field(n, 'name') or first(n, 'identifier')
            if name:
                result.append(Local(name, fn.body.start_byte, fn.body.end_byte))
        if n.type in ('method_parameters', 'parameters') and unit.lang in ('ruby', 'lua'):
            result.extend(Local(k, fn.body.start_byte, fn.body.end_byte) for k in n.named_children if k.type == 'identifier')
    for n in walk(fn.body):
        name = None
        if n.type in ('variable_declarator', 'initialized_variable_definition'):
            name = field(n, 'name')
        elif n.type == 'property_declaration':
            var = first(n, 'variable_declaration')
            name = first(var, 'identifier') if var else field(n, 'name')
        elif n.type in ('val_definition', 'var_definition'):
            name = field(n, 'pattern')
        elif unit.lang in ('ruby', 'php') and n.type in ('assignment', 'assignment_expression', 'reference_assignment_expression'):
            left = field(n, 'left')
            if left and left.type in ('identifier', 'variable_name'):
                name = left
        elif unit.lang == 'lua' and n.type == 'variable_declaration':
            name = next((k for k in walk(n) if k.type == 'identifier'), None)
        if name:
            limit = next((p for p in ancestors(n) if p.type in ('block', 'body_statement', 'function_body')), fn.body)
            result.append(Local(name, n.end_byte, limit.end_byte))
    return result


class Resolver:
    def __init__(self, unit, defs):
        self.u, self.defs, self.g = unit, defs, unit.g
        self.prefixes = {path[:i] for path in defs for i in range(1,len(path))}
        self.names = {p[-1] for p in defs}
        self.php = {}
        if unit.lang == 'php':
            self.prefixes = {tuple(s.lower() for s in p) for p in self.prefixes}
            for key, symbol in defs.items():
                is_fn = self.g.ids[symbol]['kind'] == 'function'
                lookup = self.php_key(key, is_fn)
                if lookup in self.php and self.php[lookup] != symbol:
                    self.g.problem(unit.site(unit.root), 'Ambiguous PHP declaration ' + '.'.join(key))
                self.php[lookup] = symbol

    @staticmethod
    def php_key(path, is_fn):
        # Namespaces/classes/functions are case-insensitive. Properties are not.
        return (tuple(s.lower() for s in path[:-1]), path[-1].lower() if is_fn else path[-1], is_fn)

    def find(self, path, context, site, prop=False, absolute=False):
        if self.u.unstable and (path in self.u.unstable or path[:1] in self.u.unstable):
            return None,True
        head = path[0].lower() if self.u.lang == 'php' else path[0]
        if absolute:
            options = [path]
        elif head in self.u.imports:
            options = [self.u.imports[head] + path[1:]]
        elif head in ('this', 'self', 'Self', 'static', '$this'):
            options = [context + path[1:]]
        elif head == 'global' and self.u.lang == 'csharp':
            options = [path[1:]]
        else:
            options = [context[:i] + path for i in range(len(context), -1, -1)]
            imports = [base + path for base in self.u.bare if base + path in self.defs]
            if len(set(imports)) > 1:
                self.g.problem(site, 'Ambiguous imported name ' + '.'.join(path))
                return None, True
            options.extend(imports)
        for key in options:
            if self.u.lang == 'php' and key:
                match = self.php.get(self.php_key(key, not prop))
                if match:
                    return match, True
                continue
            if key in self.defs:
                return self.defs[key], True
        if self.u.lang == 'php':
            options = [tuple(s.lower() for s in key) for key in options]
        return None, any(k in self.prefixes for k in options)

    def analyze(self, fn=None):
        u, g = self.u, self.g
        caller = fn.symbol if fn else None
        context = fn.path[:-1] if fn else u.namespace
        skip = set(u.skip)
        if not fn:
            for d in u.defs:
                if d.kind == 'function':
                    skip.update((d.node, d.body))
            skip.update(n for n in walk(u.root) if n.type in ('package_header', 'import_or_export'))
            for d in u.defs:
                if d.kind == 'state' and u.lang == 'lua':
                    skip.add(first(d.node, 'variable_list'))
        body = fn.body if fn else u.root
        local = local_names(u, fn)
        nodes = list(tokens(body, skip))
        values = [text(k) for k in nodes]
        brackets = pairs(values)

        def at(index):
            return values[index] if 0 <= index < len(nodes) else ''

        declarations = {l.name: l for l in local}
        for i, n in enumerate(nodes):
            if n in declarations or n.type not in identifiers:
                continue
            if ((at(i) in dynamic or at(i) in reflection_apis.get(u.lang,()) or
                    (u.lang=='php' and at(i).lower() in ('call_user_func','call_user_func_array')) or (u.lang == 'csharp' and at(i) in
                    ('GetExport', 'TryGetExport', 'GetDelegateForFunctionPointer', 'SetDllImportResolver'))) and
                    at(i+1) in ('(', '<')):
                g.problem(u.site(n), 'Dynamic dispatch ' + at(i), 'reflection')
                continue
            absolute = ((u.lang == 'php' and at(i-1) == '\\') or (u.lang == 'ruby' and at(i-1) == '::')) and (
                i < 2 or nodes[i-2].type not in identifiers)
            if (at(i-1) in separators and not absolute) or n.parent.type in ('class_declaration', 'namespace_declaration', 'object_definition',
                                                         'module', 'class', 'package_clause', 'namespace_definition'):
                continue
            site = u.site(n)
            shadow = next((item for item in reversed(local)
                           if text(item.name) == at(i) and item.start <= n.start_byte < item.end), None)
            j = i
            if shadow:
                if not shadow.target:
                    if at(i+1) == '(' or (at(i+1) in separators|{'->','?->'} and at(i+3)=='('):
                        g.problem(site,'Unresolved '+u.lang+' receiver for '+at(i), 'dynamic-dispatch')
                    continue
                target = shadow.target
            else:
                path = (at(i).strip('`'),)
                target, known = self.find(path, context, site, n.type == 'variable_name', absolute)
                while not target and at(j+1) in separators and j+2 < len(nodes) and nodes[j+2].type in identifiers:
                    j += 2
                    path += (at(j).strip('$`'),)
                    target, matched = self.find(path, context, site, nodes[j].type == 'variable_name', absolute)
                    known = known or matched
                if not target:
                    if ((known or path[0] in u.imports) and (j != i or at(i+1) in separators | {'[','('})) or (
                            path[-1] in self.names and (j != i or at(j+1) in ('(', '['))):
                        g.problem(site, 'Unresolved ' + u.lang + ' reference ' + '.'.join(path))
                    continue
            if isinstance(target, dict):
                if at(j+1) == '(' and j+1 in brackets:
                    args = nodes[j+1].parent
                    g.anchor(u.site(n,nodes[brackets[j+1]]), 'foreign', caller,
                             declaration=target, arguments=[text(k) for k in args.named_children],
                             boundary={})
                else:
                    g.problem(site, 'Foreign function used indirectly', 'callback-escape')
                continue
            if g.ids[target]['kind'] == 'function':
                if at(j+1) == '(' and j+1 in brackets:
                    g.ref(u.site(n, nodes[brackets[j+1]]), caller, target, 'call')
                elif u.lang == 'ruby' and n.parent.type == 'call':
                    g.ref(u.site(n, n.parent), caller, target, 'call')
                else:
                    g.problem(site, 'Indirect function reference ' + at(j), 'callback-escape')
                continue
            start, end, indexed = i, j, False
            while True:
                if (at(end+1) == '[' or (u.lang == 'scala' and at(end+1) == '(')) and end+1 in brackets:
                    end, indexed = brackets[end+1], True
                elif at(start-1) == '(' and brackets.get(start-1) == end+1 and nodes[start-1].parent.type in (
                        'parenthesized_expression', 'parenthesized_statements', 'parenthesized_expr'):
                    start, end = start-1, end+1
                else:
                    break
            post, prev = at(end+1), at(start-1)
            ref = prev == '&' and u.lang == 'php'
            assign = start-2 if ref else start-1
            dest = declarations.get(nodes[assign-1]) if assign > 0 and at(assign) == '=' else None
            if dest and not indexed and nodes[end].end_byte == dest.start:
                if u.lang == 'php' and not ref:
                    g.ref(site, caller, target, 'read', 'copy')
                elif u.lang == 'swift':
                    # Without type information we cannot prove value semantics.
                    g.ref(site, caller, target, 'unknown', 'copy or reference')
                else:
                    dest.target = target
                continue
            if post in writes or prev in ('++', '--'):
                op = post if post in writes else prev
                kind = 'unknown' if shadow and not indexed else 'write'
            elif prev in ('&', 'inout', 'ref', 'out') or post in ('[', '?.'):
                kind, op = 'unknown', prev or post
            elif post in separators:
                op = at(end+2) or 'selector'
                kind = ('write' if op in mutators.get(u.lang, ()) and at(end+3) == '(' else
                        'read' if op in readers else 'unknown')
            elif indexed and post != '(' and not (post == ':' and u.lang == 'lua'):
                kind, op = 'read', 'index'
            else:
                kind, op = 'unknown', 'reference'
            g.ref(site, caller, target, kind, op)


def analyze(g, roots, profile):
    units = [Unit(g, f, n, profile) for f, n in roots.items()]
    defs = {}
    ambiguous = set()
    for unit in units:
        for node, key in unit.foreign.items():
            if key in defs:
                g.problem(unit.site(node), 'Ambiguous foreign declaration ' + '.'.join(key))
                ambiguous.add(key)
                continue
            params = field(node,'parameters')
            defs[key] = dict(name=key[-1], returnType=text(field(node,'returns')),
                parameters=[text(field(n,'type')) for n in params.named_children if n.type=='parameter'],
                annotations=[text(n) for n in node.named_children if n.type=='attribute_list'],
                imports=[text(n) for n in unit.root.named_children if n.type=='using_directive'],
                modifiers=[text(n) for n in node.named_children if n.type=='modifier'])
        for d in unit.defs:
            if d.path in defs:
                g.problem(unit.site(d.node), 'Ambiguous definition ' + '.'.join(d.path))
                ambiguous.add(d.path)
            else:
                defs[d.path] = d.symbol
    for key in ambiguous:
        defs.pop(key, None)
    for unit in units:
        unit.load(defs)
    if profile=='lua':
        lua_bindings.check(units,defs)
    for unit in units:
        resolver = Resolver(unit, defs)
        resolver.analyze()
        for d in unit.defs:
            if d.kind == 'function':
                resolver.analyze(d)
