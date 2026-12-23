"""Language-specific declaration and import shapes for the CST profiles."""
from dataclasses import dataclass
import posixpath
import lua_bindings
from syntax import comment, field, first, text, walk, header

# Qualifiers are syntax-level namespaces, not architectural modules.
functions = {
    'csharp': {'method_declaration', 'constructor_declaration'}, 'kotlin': {'function_declaration'},
    'scala': {'function_definition'}, 'swift': {'function_declaration'},
    'ruby': {'singleton_method', 'method'}, 'php': {'function_definition', 'method_declaration'},
    'lua': {'function_declaration'}, 'dart': {'function_signature'}
}
containers = {'class_declaration', 'struct_declaration', 'object_declaration', 'object_definition',
              'class_definition', 'class', 'module', 'enum_declaration', 'namespace_declaration'}
headers = {'package_clause', 'package_header', 'file_scoped_namespace_declaration', 'namespace_definition'}


def ancestors(n):
    while (n := n.parent):
        yield n


def ident(n):
    return text(n).strip('$`')


def namespace(root, lang, file):
    if lang in ('dart', 'lua'):
        return (file,)
    h = first(root, *headers)
    if not h:
        return ()
    name = field(h, 'name') or first(h, 'qualified_identifier')
    return tuple(text(name).replace('\\', '.').split('.')) if name else ()


def scope(n):
    names = [text(field(p, 'name')) for p in ancestors(n) if p.type in containers]
    return tuple(k for name in reversed(names) for k in name.split('.') if k)


def storage(lang, n, table):
    if lang == 'csharp':
        if n.type == 'variable_declarator' and n.parent.parent.type in ('field_declaration', 'event_field_declaration'):
            return field(n, 'name')
        if n.type == 'property_declaration':
            return field(n, 'name')
    elif lang == 'kotlin' and n.type == 'property_declaration':
        var = first(n, 'variable_declaration')
        return first(var, 'identifier') if var else None
    elif lang == 'scala' and n.type in ('val_definition', 'var_definition'):
        return field(n, 'pattern')
    elif lang == 'swift' and n.type == 'property_declaration':
        return field(n, 'name')
    elif lang == 'php' and n.type == 'property_element':
        return field(n, 'name')
    elif lang == 'ruby' and n.type == 'assignment' and field(n, 'left').type == 'constant':
        return field(n, 'left')
    elif lang == 'lua' and n.type == 'assignment_statement' and n.parent.type == 'chunk':
        dest = first(n, 'variable_list')
        expr = first(dest, 'dot_index_expression') if dest else None
        if expr and text(field(expr, 'table')) == table:
            return field(expr, 'field')
    elif lang == 'dart' and n.type in ('static_final_declaration', 'initialized_identifier', 'initialized_variable_definition'):
        return field(n, 'name') or first(n, 'identifier')


@dataclass
class Definition:
    node: object
    path: tuple
    symbol: str
    body: object
    kind: str


class Unit:
    def __init__(self, g, file, root, lang):
        self.g, self.file, self.root, self.lang = g, file, root, lang
        self.namespace = namespace(root, lang, file)
        self.table = None
        self.imports, self.bare, self.defs, self.skip = {}, [], [], set()
        self.foreign = {}
        self.unstable = set()
        if lang == 'lua':
            ret = first(root, 'return_statement')
            if ret:
                self.table = next((text(k) for k in walk(ret) if k.type == 'identifier'), None)
                if self.table:
                    self.imports[self.table] = (file,)
                    self.skip.add(ret)
        for n in walk(root):
            if ((lang=='swift' and n.type=='macro_invocation') or
                    (lang=='csharp' and n.type=='preproc_if')):
                g.problem(self.site(n), 'Unverified '+lang+' expansion or conditional code', 'macro-boundary')
                self.skip.add(n)
            if any(p in self.skip for p in ancestors(n)):
                continue
            if n.type in headers:
                self.skip.add(n)
            if n.type in functions[lang]:
                name, body = field(n, 'name'), field(n, 'body')
                if lang == 'csharp' and name and any(k.type == 'modifier' and text(k) == 'extern' for k in n.named_children):
                    self.skip.add(n)
                    self.foreign[n] = self.namespace + scope(n) + (text(name),)
                    continue
                if lang == 'dart':
                    body = n.next_named_sibling
                    if not body or body.type != 'function_body':
                        body = None
                if lang == 'lua' and name and name.type == 'dot_index_expression':
                    name = field(name, 'field')
                if not body:
                    body = first(n, 'function_body')
                if name and body:
                    self.define(n, name, 'function', body)
            else:
                name = storage(lang, n, self.table)
                if not name or any(p.type in functions[lang] or p.type == 'function_body' for p in ancestors(n)):
                    continue
                self.define(n, name, 'state', None)

    def site(self, n, end=None):
        return self.g.loc(self.file, n.start_byte, (end or n).end_byte)

    def define(self, n, identifier, kind, body):
        name = ident(identifier)
        if not name or not name.isidentifier():
            self.g.problem(self.site(n), 'Unsupported declaration ' + name)
            return
        container = n
        if self.lang == 'csharp' and n.type == 'variable_declarator':
            container = n.parent.parent
        if self.lang == 'php' and n.type == 'property_element':
            container = n.parent
        flags = {text(k) for k in container.named_children if 'modifier' in k.type}
        private = any('private' in s.split() or 'protected' in s.split() for s in flags)
        export = not private and not (self.lang == 'dart' and name.startswith('_'))
        if self.lang == 'lua' and kind == 'function':
            export = text(field(field(n, 'name'), 'table')) == self.table if field(n, 'name') else False
        key = self.namespace + scope(n) + (name,)
        target = self.g.symbol(self.site(container, body), name, kind, export, comment(container),
                               signature=header(n, body), node=container)
        if target and body and body.end_byte > container.end_byte:
            # Dart's function body is a sibling of its signature.
            from graph import cst_fingerprint, structural_digest
            scopes = self.g.data['scopes'][self.file]
            scopes[target] = structural_digest([scopes[target].encode(), cst_fingerprint(body).encode()])
        if target:
            self.defs.append(Definition(n, key, target, body, kind))
            self.skip.add(identifier)

    def alias(self, n, key, path, defs):
        if key in self.imports and self.imports[key] != path:
            self.g.problem(self.site(n), 'Ambiguous import ' + key)
        self.imports[key] = path
        if path in defs and isinstance(defs[path], str):
            dest = self.g.ids[defs[path]]
            self.g.add('imports', self.site(n), target=dest['file'], names=[dest['name']])

    def load(self, defs):
        """Use only names and paths available in this source snapshot."""
        for n in walk(self.root):
            if n.type == 'import' and self.lang == 'kotlin':
                self.skip.add(n)
                name = first(n, 'qualified_identifier')
                alias = first(n, 'identifier')
                path = tuple(text(name).split('.'))
                if path[0] in ('java', 'kotlin', 'kotlinx'):
                    continue
                if any(k.type == '*' for k in n.children) or not any(p[:len(path)] == path for p in defs):
                    self.g.problem(self.site(n), 'Unresolved Kotlin import ' + text(name))
                self.alias(n, text(alias) or path[-1], path, defs)
            if n.type == 'using_directive' and self.lang == 'csharp':
                self.skip.add(n)
                name = field(n, 'name')
                dest = tuple(text(n.named_children[-1]).split('.'))
                if name:
                    self.alias(n, text(name), dest, defs)
                else:
                    self.bare.append(dest)
            if n.type == 'namespace_use_declaration' and self.lang == 'php':
                self.skip.add(n)
                clauses = [c for c in n.named_children if c.type == 'namespace_use_clause']
                if not clauses or first(n, 'namespace_use_group'):
                    self.g.problem(self.site(n), 'Unsupported grouped PHP namespace import')
                for clause in clauses:
                    name = first(clause, 'qualified_name', 'name')
                    dest = tuple(text(name).lstrip('\\').split('\\'))
                    alias = text(field(clause, 'alias')) or dest[-1]
                    self.alias(n, alias.lower(), dest, defs)
            if n.type == 'import_declaration' and self.lang == 'scala':
                self.skip.add(n)
                path = tuple(text(k) for k in n.named_children if k.type == 'identifier')
                if path and path in defs:
                    self.alias(n, path[-1], path, defs)
                elif path and any(p[:len(path)] == path for p in defs):
                    self.bare.append(path)
                elif path and path[0] not in ('scala', 'java'):
                    self.g.problem(self.site(n), 'Unresolved Scala import')
            if n.type == 'import_specification' and self.lang == 'dart':
                self.skip.add(n)
                uri = next((text(k)[1:-1] for k in walk(n) if k.type == 'string_literal'), '')
                if uri.startswith('dart:'):
                    continue
                dest = self.relative(n, uri)
                key = first(n, 'identifier')
                if key:
                    self.alias(n, text(key), (dest,), defs)
                else:
                    self.bare.append((dest,))
            if self.lang == 'lua' and n.type == 'function_call' and text(field(n, 'name')) == 'require':
                if not (binding:=lua_bindings.require_binding(n)):
                    self.g.problem(self.site(n), 'Dynamic Lua module reference')
                    continue
                local,uri=binding
                self.skip.add(n.parent.parent)
                base = 'src/' + uri.replace('.', '/')
                dest = next((p for p in (base + '.lua', base + '/init.lua') if p in self.g.sources), None)
                if dest:
                    self.alias(n, text(local), (dest,), defs)
                else:
                    self.g.problem(self.site(n), 'Unresolved Lua module ' + uri)
            if self.lang == 'ruby' and n.type == 'call' and text(field(n, 'method')) == 'require_relative':
                self.skip.add(n)
                uri = next((text(k) for k in walk(n) if k.type == 'string_content'), '')
                self.relative(n, uri if uri.endswith('.rb') else uri + '.rb')
            if self.lang == 'php' and n.type in ('require_once_expression', 'require_expression', 'include_expression', 'include_once_expression'):
                self.skip.add(n)
                uri = next((text(k) for k in walk(n) if k.type == 'string_content'), '')
                self.relative(n, uri.lstrip('/'))

    def relative(self, n, uri):
        dest = posixpath.normpath(posixpath.join(posixpath.dirname(self.file), uri))
        if dest not in self.g.sources:
            self.g.problem(self.site(n), 'Unresolved module ' + uri)
        return dest
