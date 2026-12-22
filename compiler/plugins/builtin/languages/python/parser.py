"""Bind lexical names in the input snapshot. Emit shapes for unbound calls."""
import ast
from hashlib import sha256
from .lib.facts_python import Scope, Source, module_index, dotted, FUNCTIONS, parameters


def structure(node):
    # CPython encodes suite nesting, decorators and literal values in the AST.
    return sha256(ast.dump(node, include_attributes=False).encode()).hexdigest()


def signature(fn):
    args = ast.unparse(fn.args)
    result = ' -> ' + ast.unparse(fn.returns) if fn.returns else ''
    return '(' + args + ')' + result


def parse(data, _name):
    aliases, ambiguous, roots = module_index(data['paths'], data['roots'])
    modules = {name: file for file, names in aliases.items() for name in names}
    return {'byFile': {file: analyze(file, body, aliases[file], modules, ambiguous, roots)
                       for file, body in data['files'].items()}}


def analyze(file, body, aliases, modules, ambiguous, roots):
    src = Source(file, body, aliases)
    module = file + '#<module>'
    out = dict(engine='CPython AST', symbols=[], exports={}, imports=[], reexports=[], anchors=[], providers=[],
               consumers=[], parseErrors=[], uncertainties=[], dependencies=[], calls=[], accesses=[], references=[])
    try:
        tree = ast.parse(body, filename=file)
    except (ValueError, SyntaxError, RecursionError) as exc:
        line = min(len(src.lines), max(1, getattr(exc, 'lineno', 1) or 1))
        offset = max(0, (getattr(exc, 'offset', 1) or 1)-1)
        col = len(src.lines[line-1].decode()[:offset].encode('utf-16-le'))//2 + 1
        out['parseErrors'].append(dict(site=dict(file=file,line=line,column=col), code='SYNTAX', message=str(exc)))
        return out

    scopes = {module: structure(tree)}
    dependencies = {}
    out['syntax'] = dict(scopes=scopes, dependencies={})

    # A nested writer can invalidate a binding in its enclosing scope.
    outer_writes = {name for n in ast.walk(tree) if isinstance(n,(ast.Global,ast.Nonlocal)) for name in n.names}

    def at(n):
        prefix = src.lines[n.lineno-1][:n.col_offset].decode()
        return dict(file=file, line=n.lineno, column=len(prefix.encode('utf-16-le'))//2+1, end=n.end_lineno)

    def anchor(n, kind, caller, **values):
        ident = f'{file}:{n.lineno}.{n.col_offset}:{kind}:{len(out["anchors"])}'
        out['anchors'].append({**at(n), 'kind':kind+'-anchor','id':ident,'from':caller,**values})

    def problem(n, caller, kind, summary, target=None, effect='may-call'):
        category = 'symbol' if kind=='callback-escape' else 'access' if effect!='may-call' else 'call'
        subject = dict(kind=category, effectBound=effect)
        if target:
            subject['targetSymbol'] = target
        out['uncertainties'].append(dict(site=at(n), enclosing=caller, kind=kind, subject=subject,
            reason=dict(code=kind.upper().replace('-','_'), summary=summary, expression=src.expr(n)[:360]),
            evidence=dict(candidates=[], candidateSetClosed=False)))

    def declare(n, name, kind, export):
        ident = file + '#' + name
        item = dict(**at(n), id=ident, name=name, kind=kind)
        scopes[ident] = structure(n)
        if isinstance(n, (*FUNCTIONS, ast.ClassDef)):
            item['doc'] = ast.get_docstring(n) or ''
        if isinstance(n, FUNCTIONS):
            item['signature'] = signature(n)
        out['symbols'].append(item)
        if export:
            out['exports'][ident] = ident
            out['providers'].append(dict(**item, key='source:'+ident))
        return item

    def imported(path):
        words = path.split('.')
        # A previously absent package or a shadowing module can change an
        # import even if the old provider's own file is byte-identical.
        match = None
        for i in range(1, len(words)+1):
            key = '.'.join(words[:i])
            for root in roots:
                base = (root+'/' if root!='.' else '') + '/'.join(words[:i])
                out['dependencies'].extend([base+'.py',base+'/__init__.py',base+'/'])
            if key in ambiguous:
                return dict(ambiguous=True,dynamic=True)
            if key in modules:
                match = key,modules[key],i
        if match:
            key,target,i = match
            if i == len(words):
                return dict(module=key,targetFile=target,namespace=True)
            return dict(module=key,targetFile=target,target=target+'#'+words[i], imported=words[i])
        return dict(module=words[0],imported='.'.join(words[1:]) or words[0])

    def edge(n, caller, ref, kind, method=''):
        loc = {**at(n), 'from':caller}
        if ref.get('targetFile'):
            out['consumers'].append(dict(**loc,key='source:'+ref['target'],targetFile=ref['targetFile'],kind=kind,method=method))
        elif kind == 'call':
            out['calls'].append(dict(**loc,to=ref['target']))
        elif kind == 'reference':
            out['references'].append(dict(**loc,to=ref['target'],context='callback'))
        else:
            out['accesses'].append(dict(**loc,binding=ref['target'],kind=kind,method=method))

    class Inspect(ast.NodeVisitor):
        def __init__(self, node, caller, parent=None, prefix=''):
            self.caller = caller
            self.parent = parent
            self.scope = Scope(src,node)
            self.is_class = isinstance(node,ast.ClassDef)
            self.bindings, self.initializers, self.defs = {}, {}, {}
            self.masked = set()
            counts = {k:len(v) for k,v in self.scope.names.items()}
            occurrences = {}
            for n in node.body:
                if isinstance(n, (*FUNCTIONS,ast.ClassDef)):
                    occurrences[n.name] = occurrences.get(n.name, 0) + 1
                    exposed = not parent and not n.name.startswith('_')
                    name = prefix + n.name + ('@'+str(occurrences[n.name]) if counts[n.name] > 1 else '')
                    kind = 'function' if isinstance(n,FUNCTIONS) else 'type'
                    item = self.defs[n] = declare(n,name,kind,exposed and counts[n.name]==1 and not n.decorator_list and n.name not in outer_writes)
                    if counts[n.name] == 1 and not n.decorator_list:
                        self.bindings[n.name] = dict(target=item['id'],kind=kind)
                if isinstance(n,(ast.Assign,ast.AnnAssign)) and n.value:
                    name = n.target if isinstance(n,ast.AnnAssign) else n.targets[0]
                    if not isinstance(name,ast.Name) or counts[name.id] != 1 or name.id in outer_writes:
                        continue
                    self.initializers[name.id] = n.value
                    if not parent:
                        state = isinstance(n.value,(ast.Dict,ast.List,ast.Set)) or (
                            isinstance(n.value,ast.Call) and dotted(n.value.func) in ('dict','set','list')
                            and not self.scope.names.get(dotted(n.value.func)))
                        item = declare(n,name.id,'state' if state else 'value',not name.id.startswith('_'))
                        if state:
                            self.bindings[name.id] = dict(target=item['id'],kind='state')

        def resolve(self, name, depth):
            if name in self.masked:
                return dict(root=name,local=True,chain=[])
            if name in outer_writes or self.scope.star or len(self.scope.names.get(name,())) > 1:
                return dict(root=name,dynamic=True,chain=[])
            if name in self.bindings:
                return dict(root=name,chain=[],**self.bindings[name])
            if name in self.initializers and name not in self.scope.parameters:
                return {**self.shape(self.initializers[name],depth+1),'alias':name}
            if name in self.scope.names:
                origin, key = self.scope.names[name][0]
                if origin == 'import':
                    return dict(root=name,chain=[],**imported(key))
                if name in self.scope.parameters:
                    return dict(root=name,local=True,parameter=True,chain=[])
                return dict(root=name,local=True,chain=[])
            if self.parent:
                return self.parent.resolve(name,depth)
            return dict(root=name,chain=[])

        def argument(self,n,depth):
            if isinstance(n,ast.Constant) and isinstance(n.value,(str,int,bool)):
                return dict(kind='literal',value=n.value)
            if isinstance(n,(ast.List,ast.Tuple)) and depth<5:
                return dict(kind='list',items=[self.argument(x,depth+1) for x in n.elts])
            if isinstance(n,(ast.Attribute,ast.Name,ast.Call)) and depth<12:
                return {**self.shape(n,depth+1),'kind':'binding'}
            return dict(kind='dynamic',expr=src.expr(n)[:200])

        def shape(self,n,depth=0):
            if depth > 14:
                return dict(root='?',chain=[],dynamic=True)
            if isinstance(n,ast.Name):
                return self.resolve(n.id,depth)
            if isinstance(n,ast.BinOp) and isinstance(n.op,ast.Mult):
                value = self.shape(n.left,depth+1)
                value['chain'].append(dict(name='*',args=[self.argument(n.right,depth+1)]))
                return value
            if isinstance(n,ast.Attribute):
                value = self.shape(n.value,depth+1)
                if value.pop('namespace',False):
                    value.update(target=value['targetFile']+'#'+n.attr,imported=n.attr)
                else:
                    value['chain'].append(dict(name=n.attr))
                return value
            if isinstance(n,ast.Call):
                value = self.shape(n.func,depth+1)
                chain = value['chain']
                if not chain or 'args' in chain[-1]:
                    chain.append(dict(name='()' if chain else value.get('imported',value['root']).split('.')[-1]))
                chain[-1].update(args=[self.argument(a,depth+1) for a in n.args],
                                 kwargs={k.arg or '**': self.argument(k.value,depth+1) for k in n.keywords})
                return value
            if isinstance(n,ast.Await):
                return self.shape(n.value,depth+1)
            return dict(root=src.expr(n)[:160],chain=[],dynamic=True)

        def visit_FunctionDef(self,n):
            if n not in self.defs:
                problem(n,self.caller,'dynamic-dispatch','Conditional declaration')
                return
            decl = self.defs[n]
            anchor(n,'decl',self.caller,name=n.name,symbolId=decl['id'],annotations=[src.expr(a) for a in n.decorator_list])
            for decorator in n.decorator_list:
                if dotted(decorator) not in ('staticmethod','classmethod','property'):
                    problem(decorator,self.caller,'framework-lifecycle','Decorator can replace this declaration')
            for default in [*n.args.defaults,*n.args.kw_defaults]:
                if default is not None:
                    self.visit(default)
            child = Inspect(n,decl['id'],self.parent if self.is_class else self,decl['name']+'.')
            for stmt in n.body:
                child.visit(stmt)

        visit_AsyncFunctionDef = visit_FunctionDef

        def visit_ClassDef(self,n):
            if n not in self.defs:
                return
            decl = self.defs[n]
            attrs = {stmt.targets[0].id: self.argument(stmt.value,0) for stmt in n.body
                     if isinstance(stmt,ast.Assign) and isinstance(stmt.targets[0],ast.Name)}
            bases = [self.shape(b) for b in n.bases]
            anchor(n,'decl',self.caller,name=n.name,symbolId=decl['id'],bases=bases,attributes=attrs,
                   annotations=[src.expr(d) for d in n.decorator_list])
            child = Inspect(n,self.caller,self,decl['name']+'.')
            for stmt in n.body:
                if isinstance(stmt,FUNCTIONS):
                    child.visit(stmt)

        def visit_Import(self,n):
            for alias in n.names:
                name = alias.asname or alias.name.partition('.')[0]
                data = self.resolve(name,0)
                anchor(n,'import',self.caller,module=alias.name,local=name)
                if data.get('targetFile'):
                    if not self.parent and data.get('target') and (alias.asname or file.endswith('/__init__.py')):
                        out['reexports'].append(dict(**at(n),target=data['targetFile'],imported=data['imported'],name=name))
                    out['imports'].append(dict(**at(n),target=data['targetFile'],names=[data.get('imported','*')]))
                elif alias.name=='*' or data.get('ambiguous'):
                    problem(n,self.caller,'ambiguous-link',
                            'Wildcard import' if alias.name=='*' else 'Conflicting module or package identities')

        visit_ImportFrom = visit_Import

        def visit_Assign(self,n):
            target = n.target if isinstance(n,ast.AnnAssign) else n.targets[0]
            if n.value is not None and isinstance(target,(ast.Name,ast.Attribute)):
                name = dotted(target)
                anchor(n,'decl',self.caller,name=name,symbolId=file+'#'+name,
                       value=self.argument(n.value,0),expression=src.expr(n)[:360])
            self.generic_visit(n)

        visit_AnnAssign = visit_Assign

        def visit_With(self,n):
            for item in n.items:
                if isinstance(item.optional_vars,ast.Name):
                    self.initializers[item.optional_vars.id] = item.context_expr
            self.generic_visit(n)

        visit_AsyncWith = visit_With

        def visit_Name(self,n):
            # Resolve a lexical read in the same scope as the analyzer. A
            # shadowing parameter must not bind to a module constant.
            if not isinstance(n.ctx,ast.Load) or n.id in self.masked:
                return
            current = self
            while current and n.id not in current.scope.names:
                current = current.parent
            if not current:
                return
            if not current.parent and n.id in current.initializers:
                target = file+'#'+n.id
            else:
                ref = current.resolve(n.id,0)
                target = ref.get('target')
                if not target and ref.get('module'):
                    target = 'import:'+ref['module']+'#'+ref.get('imported','*')
            if target and target != self.caller:
                dependencies.setdefault(self.caller,set()).add(target)

        def visit_Attribute(self,n):
            if isinstance(n.value,ast.Name) and isinstance(n.ctx,ast.Load):
                ref = self.resolve(n.value.id,0)
                if ref.get('namespace') and ref.get('targetFile'):
                    dependencies.setdefault(self.caller,set()).add(ref['targetFile']+'#'+n.attr)
            self.generic_visit(n)

        def visit_Call(self,n):
            data = self.shape(n)
            if isinstance(n.func,ast.Attribute):
                suffix = n.func.attr.encode()
                end = n.func.end_col_offset
                line = n.func.end_lineno
                prefix = src.lines[line-1][:end]
                if prefix.endswith(suffix):
                    data['memberSite'] = dict(file=file,line=line,end=line,
                        column=len(prefix[:-len(suffix)].decode().encode('utf-16-le'))//2+1)
            method = data['chain'][-1]['name']
            target = data.get('target')
            root = data['root']
            direct = len(data['chain']) == 1 and (isinstance(n.func,ast.Name) or data.get('imported') == method)
            if not target and not data.get('local') and root in ('getattr','setattr','delattr','eval','exec','__import__','globals','locals','vars','hasattr'):
                if isinstance(n.func,ast.Name):
                    subject = self.shape(n.args[0]).get('target') if n.args else None
                    problem(n.args[0] if n.args else n,self.caller,'reflection','Runtime attribute or code lookup',
                            subject,'may-write' if subject else 'may-call')
            elif data.get('dynamic'):
                problem(n,self.caller,'dynamic-key' if isinstance(n.func,ast.Subscript) else 'dynamic-dispatch',
                        'Runtime callable selection',target)
            elif target and direct and (data.get('targetFile') or data.get('kind') == 'function'):
                edge(n,self.caller,data,'call')
            elif target and (data.get('targetFile') or data.get('kind')=='state') and len(data['chain']) == 1 and method in ('get','items','keys','values','update','pop','clear','append','add','setdefault'):
                edge(n,self.caller,data,'read' if method in ('get','items','keys','values') else 'write',method)
            elif data.get('module') or data.get('local') or data.get('alias') or target or isinstance(n.func,ast.Attribute):
                subject = dict(kind='call',effectBound='may-call')
                if target:
                    subject['targetSymbol'] = target
                if data.get('parameter'):
                    subject['parameter'] = True
                data['boundary'] = dict(kind='dynamic-dispatch' if data.get('local') or data.get('kind')=='function' or method=='()' else 'unmodeled-boundary',
                    subject=subject)
            elif root not in ('int','str','dict','list','set','tuple','type','memoryview','len','print','bool','range','max','min','sum','isinstance','super','enumerate','zip','float','Exception','ValueError','RuntimeError','object','bytes'):
                data['boundary'] = dict(kind='dynamic-dispatch')
            for arg in [*n.args,*(kw.value for kw in n.keywords)]:
                ref = self.shape(arg) if isinstance(arg,(ast.Name,ast.Attribute)) else {}
                if isinstance(arg,ast.Lambda):
                    problem(arg,self.caller,'callback-escape','Anonymous callback is passed as a value',effect='may-escape')
                if ref.get('targetFile') and ref.get('target') and not ref['chain'] and root not in ('getattr','setattr','delattr'):
                    edge(arg,self.caller,ref,'escape')
                elif ref.get('kind') == 'function' and not ref.get('chain'):
                    edge(arg,self.caller,ref,'reference')
                    problem(arg,self.caller,'callback-escape','Callback is passed as a value',ref['target'],'may-escape')
                if ref.get('kind') == 'state' and not ref.get('chain') and root not in ('getattr','setattr','delattr'):
                    problem(arg,self.caller,'mutable-alias','Mutable object passed as a value',ref['target'],'may-escape')
                if ref.get('module') and ref.get('alias') and ref.get('chain'):
                    ref.pop('kind',None)
                    anchor(arg,'access',self.caller,effect='unknown',expression=src.expr(arg)[:360],**ref)
            data.pop('kind',None)
            anchor(n,'call',self.caller,expression=src.expr(n)[:360],**data)
            self.generic_visit(n)

        def visit_Subscript(self,n):
            data = self.shape(n.value)
            if data.get('target') and (data.get('targetFile') or data.get('kind')=='state') and not data['chain']:
                edge(n,self.caller,data,'read' if isinstance(n.ctx,ast.Load) else 'write','[]')
            elif data.get('module') and data.get('alias'):
                data.pop('kind',None)
                anchor(n,'access',self.caller,effect='read' if isinstance(n.ctx,ast.Load) else 'write',
                       expression=src.expr(n)[:360],boundary={},**data)
            self.generic_visit(n)

        def visit_Lambda(self,n):
            previous = self.masked
            self.masked = previous | {a.arg for a in parameters(n)}
            self.visit(n.body)
            self.masked = previous

        def visit_ListComp(self,n):
            previous = self.masked
            for generator in n.generators:
                self.visit(generator.iter)
                self.masked = self.masked | {x.id for x in ast.walk(generator.target) if isinstance(x,ast.Name)}
                for condition in generator.ifs:
                    self.visit(condition)
            if isinstance(n,ast.DictComp):
                self.visit(n.key)
                self.visit(n.value)
            else:
                self.visit(n.elt)
            self.masked = previous

        visit_SetComp = visit_DictComp = visit_GeneratorExp = visit_ListComp

    visitor = Inspect(tree,module)
    visitor.visit(tree)
    out['syntax']['dependencies'] = {key: sorted(ids) for key, ids in dependencies.items()}
    out['dependencies'] = sorted(set(out['dependencies']))
    return out
