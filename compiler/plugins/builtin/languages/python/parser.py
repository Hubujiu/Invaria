"""Bind lexical names in the input snapshot. Emit shapes for unbound calls."""
import ast
import builtins
from copy import copy
from hashlib import sha256
from .lib.facts_python import Scope, Source, module_index, dotted, FUNCTIONS
from .lib.bindings import implementations, member_change, origin, standard
from .lib.value_flow import Transfers, discarded_results
from .lib.providers import Providers
from .lib.import_writes import ImportWrites, mutation_evidence
from .lib.queues import Queues
from .lib import branches, class_suite, descriptors, iterators, paths
from .lib.locations import Location, Protocol, collection, locations, operations, effects, replacements, returned, source_operation


def structure(node):
    # CPython encodes suite nesting, decorators and literal values in the AST.
    return sha256(ast.dump(node, include_attributes=False).encode()).hexdigest()


def declaration_structure(node, scope, parent):
    """Keep layout and signatures apart from separately indexed implementations.

    A descriptor or special method can run implicitly, e.g. on construction
    or attribute access. Retain its body even for an indirect type dependency.
    Explicit dependencies always use the full syntax digest.
    """
    shape = copy(node)
    shape.body = []
    inputs,headers = set(),[]
    for member in node.body:
        if member in scope.defs and isinstance(member, FUNCTIONS):
            header = copy(member)
            header.body = []
            headers.append(header)
            if member.decorator_list or member.name.startswith('__'):
                inputs.add(scope.defs[member]['id'])
            else:
                member = header
        elif not isinstance(member,ast.ClassDef):
            headers.append(member)
        shape.body.append(member)
    # Only read names in class-level expressions and method headers, not
    # arbitrary siblings in a method body. Keep overrides and imports open.
    for reader,expressions in ((parent,[*shape.bases,*shape.keywords,*shape.decorator_list]),(scope,headers)):
        for expr in expressions:
            for item in ast.walk(expr):
                if isinstance(item,(ast.Name,ast.Attribute)) and isinstance(item.ctx,ast.Load):
                    ref = reader.shape(item)
                    target = ref.get('target') or ref.get('aliasTarget')
                    if target:
                        inputs.add(target)
                        for step in ref.get('chain', ()):
                            name = step.get('name')
                            if not name or not name.isidentifier():
                                break
                            target += '.'+name
                            inputs.add(target)
                            if 'args' in step:
                                break
    return structure(shape), sorted(inputs)


def signature(fn):
    args = ast.unparse(fn.args)
    result = ' -> ' + ast.unparse(fn.returns) if fn.returns else ''
    return '(' + args + ')' + result


def assignment_pairs(node, initializers):
    """Preserve the shared RHS of chained stores and exact unpacking slots.

    An opaque iterable still writes every attribute on the left. Its elements
    cannot be used to prove new bindings.
    """
    def unpack(target, value):
        if isinstance(target,ast.Starred):
            yield from unpack(target.value,None)
        elif isinstance(target,(ast.Tuple,ast.List)):
            # A single-assignment tuple retains its slots. A list assigned
            # earlier could have been mutated before the unpack.
            if isinstance(value,ast.Name) and isinstance(initializers.get(value.id),ast.Tuple):
                value = initializers[value.id]
            items = value.elts if isinstance(value,(ast.Tuple,ast.List)) else []
            slots = [None]*len(target.elts)
            # Only fixed prefixes and suffixes are safe across a * spread.
            limit = min(len(items),len(slots))
            for order in (range(limit),range(-1,-limit-1,-1)):
                for i in order:
                    if isinstance(target.elts[i],ast.Starred) or isinstance(items[i],ast.Starred):
                        break
                    slots[i] = items[i]
            for dest,source in zip(target.elts,slots):
                yield from unpack(dest,source)
        else:
            yield target,value
    for target in [node.target] if isinstance(node,ast.AnnAssign) else node.targets:
        yield from unpack(target,node.value)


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
    module_aliases = {}
    instance_methods = {}
    keyword_slots = {}
    providers = Providers()
    queues = Queues(file,providers,module_aliases)
    out['syntax'] = dict(scopes=scopes, dependencies={})
    transfers = []
    discarded = set(discarded_results(tree))

    # A nested writer can invalidate a binding in its enclosing scope.
    outer_writes = {name for n in ast.walk(tree) if isinstance(n,(ast.Global,ast.Nonlocal)) for name in n.names}

    def at(n):
        prefix = src.lines[n.lineno-1][:n.col_offset].decode()
        return dict(file=file, line=n.lineno, column=len(prefix.encode('utf-16-le'))//2+1, end=n.end_lineno)

    def anchor(n, kind, caller, **values):
        ident = f'{file}:{n.lineno}.{n.col_offset}:{kind}:{len(out["anchors"])}'
        out['anchors'].append({**at(n), 'kind':kind+'-anchor','id':ident,'from':caller,**values})
        return out['anchors'][-1]

    def problem(n, caller, kind, summary, target=None, effect='may-call', alternatives=None):
        category = 'symbol' if kind=='callback-escape' else 'access' if effect!='may-call' else 'call'
        subject = dict(kind=category, effectBound=effect)
        if target:
            subject['targetSymbol'] = target
        if alternatives:
            subject['possibleTargets'] = alternatives
        out['uncertainties'].append(dict(site=at(n), enclosing=caller, kind=kind, subject=subject,
            reason=dict(code=kind.upper().replace('-','_'), summary=summary, expression=src.expr(n)[:360]),
            evidence=dict(candidates=[], candidateSetClosed=False)))
        return out['uncertainties'][-1]

    def declare(n, name, kind, export):
        ident = file + '#' + name
        item = dict(**at(n), id=ident, name=name, kind=kind)
        scopes[ident] = structure(n)
        if isinstance(n, (*FUNCTIONS, ast.ClassDef)):
            item['doc'] = ast.get_docstring(n) or ''
        if isinstance(n, FUNCTIONS):
            item['signature'] = signature(n)
            if not n.decorator_list:
                keyword_slots[ident] = branches.keyword_slots(n.args)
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

    import_writes = ImportWrites(file,imported)

    def edge(n, caller, ref, kind, method='', **metadata):
        loc = {**at(n), 'from':caller}
        if kind=='write' and method in returned and n not in discarded:
            loc['resultUsed'] = True
        if ref.get('targetFile'):
            out['consumers'].append(dict(**loc,key='source:'+ref['target'],targetFile=ref['targetFile'],kind=kind,method=method,**metadata))
        elif kind == 'call':
            out['calls'].append(dict(**loc,to=ref['target']))
        elif kind == 'reference':
            out['references'].append(dict(**loc,to=ref['target'],context='callback'))
        else:
            out['accesses'].append(dict(**loc,binding=ref['target'],kind=kind,method=method,
                                        **({'previous':metadata['previous']} if 'previous' in metadata else {})))

    class Inspect(ast.NodeVisitor):
        def __init__(self, node, caller, parent=None, prefix=''):
            self.flow = Transfers(self, node, at, transfers, outer_writes, out['syntax'])
            self.flow.discarded = discarded
            self.keyword_slots = keyword_slots
            self.caller = self.parameter_owner = caller
            self.prefix, self.anonymous = prefix, {}
            self.parent = parent
            self.scope = Scope(src,node)
            self.providers = providers
            if self.scope.member_changes:
                providers.scopes.append(self)
            self.is_class = isinstance(node,ast.ClassDef)
            self.method_scopes = {}
            self.context_bindings = set()
            self.unresolved_resumes = set()
            self.class_owner = self.class_receiver = self.returned_call = None
            self.none_defaults = set()
            self.parameter_defaults = {}
            self.bindings, self.initializers, self.defs = {}, {}, {}
            self.import_sites = {}
            self.dict_sources = {}
            self.receiver_names = {}
            self.member_aliases, self.member_writes = {}, set()
            self.masked = set()
            # Keep both arms of a local dispatch visible to reviewers. These
            # are candidates only, never synthetic calls or a closed set.
            self.alternatives = {}
            self.receiver_branches = {}
            if isinstance(node,FUNCTIONS):
                self.positions = {a.arg:i for i,a in enumerate(node.args.posonlyargs + node.args.args)}
                def named_assignments(body):
                    assignments = {}
                    for stmt in body:
                        if isinstance(stmt,ast.AnnAssign):
                            target = stmt.target
                        elif isinstance(stmt,ast.Assign) and len(stmt.targets)==1:
                            target = stmt.targets[0]
                        else:
                            continue
                        if isinstance(target,ast.Name):
                            assignments[target.id] = stmt
                    return assignments
                defaults = named_assignments(node.body)
                for statement in node.body:
                    if not isinstance(statement,ast.If):
                        continue
                    yes, no = named_assignments(statement.body), named_assignments(statement.orelse)
                    for key in yes.keys() | no.keys():
                        # Only a straight-line default followed by one if
                        # may supply a missing arm. Account for every store
                        # in this scope, including deletes and parameters.
                        default = defaults.get(key)
                        if key in outer_writes or (default and default.lineno>=statement.lineno):
                            continue
                        count = (key in yes) + (key in no) + (default is not None)
                        if len(self.scope.names[key])!=count:
                            continue
                        arms = yes.get(key,default),no.get(key,default)
                        self.receiver_branches[key] = (statement.end_lineno,*(s.value if s else None for s in arms))
                        if not default and all(isinstance(s,ast.Assign) and isinstance(s.value,ast.Name) for s in arms):
                            self.alternatives[key] = (statement.end_lineno,yes[key].value.id,no[key].value.id)
            counts = {k:len(v) for k,v in self.scope.names.items()}
            # A dictionary union writes through the old value even though
            # the augmented assignment also binds the variable again.
            sources = counts.copy()
            for stmt in node.body:
                if isinstance(stmt,ast.AugAssign) and isinstance(stmt.op,ast.BitOr) and isinstance(stmt.target,ast.Name):
                    sources[stmt.target.id] -= 1
            occurrences = {}
            for n in node.body:
                if isinstance(n,(ast.Import,ast.ImportFrom)):
                    for alias in n.names:
                        self.import_sites[alias.asname or alias.name.partition('.')[0]] = n
                if isinstance(n, (*FUNCTIONS,ast.ClassDef)):
                    occurrences[n.name] = occurrences.get(n.name, 0) + 1
                    exposed = not parent and not n.name.startswith('_')
                    name = prefix + n.name + ('@'+str(occurrences[n.name]) if counts[n.name] > 1 else '')
                    kind = 'function' if isinstance(n,FUNCTIONS) else 'type'
                    item = self.defs[n] = declare(n,name,kind,exposed and counts[n.name]==1 and not n.decorator_list and n.name not in outer_writes)
                    if counts[n.name] == 1 and not n.decorator_list:
                        self.bindings[n.name] = dict(target=item['id'],kind=kind)
                if not isinstance(n,(ast.Assign,ast.AnnAssign)) or n.value is None:
                    continue
                for name,value in assignment_pairs(n,self.initializers):
                    if value is None or not isinstance(name,ast.Name) or name.id in outer_writes:
                        continue
                    if not self.scope.star and sources[name.id]==1 and isinstance(value,(ast.Name,ast.Attribute,ast.Call)):
                        self.dict_sources[name.id] = value
                    if counts[name.id] != 1:
                        continue
                    self.initializers[name.id] = value
                    # a = b = build() evaluates build() once. Separate calls,
                    # even with identical spelling, have distinct AST nodes.
                    owner = self.receiver_names.setdefault(value,name.id)
                    if not parent:
                        # An importer can use any exported alias for a factory
                        # whose methods were replaced through another name.
                        group = module_aliases.get(file+'#'+value.id) if isinstance(value,ast.Name) else None
                        if group is None:
                            group = module_aliases.setdefault(file+'#'+owner,[])
                        group.append(file+'#'+name.id)
                        module_aliases[file+'#'+name.id] = group
                        protocol = {ast.Dict:'dict',ast.List:'list',ast.Set:'set',
                                    ast.DictComp:'dict',ast.ListComp:'list',ast.SetComp:'set'}.get(type(value))
                        if isinstance(value,ast.Call) and isinstance(value.func,ast.Name):
                            if (value.func.id in ('dict','list','set') and not self.scope.names.get(value.func.id)
                                    and standard(self,value.func)=='builtins.'+value.func.id):
                                protocol = value.func.id
                        export = not name.id.startswith('_')
                        item = declare(n,name.id,'state' if protocol else 'value',export)
                        if protocol:
                            item.update(protocol=protocol,operations=operations[protocol])
                            if export:
                                out['providers'][-1].update(protocol=protocol,operations=operations[protocol])
                            self.bindings[name.id] = dict(target=file+'#'+owner,kind='state',protocol=protocol)
                            self.flow.uses.containers[name.id] = Location(file+'#'+owner,name,Protocol(protocol),direct=True)
                        elif isinstance(value,ast.Call) and (factory:=collection(self,value)):
                            # The exported value does not promise a static
                            # source-linker contract for an imported factory.
                            # Open observations can use the declaration.
                            item.update(kind='state',protocol=factory.name,operations=operations[factory.name])
                            self.flow.uses.containers[name.id] = Location(file+'#'+owner,name,factory)
                        if not self.scope.star:
                            kind = 'collection' if item.get('protocol') else paths.value_kind(self,value)
                            if kind:
                                item['valueKind'] = kind
            self.implementations = implementations(self)
            self.contexts = iterators.contexts(self)

        def resolve(self, name, depth):
            if name in self.masked:
                return dict(root=name,local=True,chain=[])
            if name in outer_writes or self.scope.star or len(self.scope.names.get(name,())) > 1:
                return dict(root=name,dynamic=True,chain=[])
            if name in self.bindings:
                return dict(root=name,chain=[],**self.bindings[name])
            if name in self.initializers and name not in self.scope.parameters:
                initial = self.initializers[name]
                value = {**self.shape(initial,depth+1),'alias':name}
                if not self.parent:
                    value['aliasTarget'] = file+'#'+name
                # A plain copy shares its receiver. A subsequent call may
                # refer both to an earlier alias and to its own return value.
                if value.get('target') and value['chain']:
                    bindings = value.setdefault('receiverBindings',[])
                    if not bindings or not isinstance(initial,ast.Name):
                        bindings.append(self.caller+':'+self.receiver_names.get(initial,name))
                return value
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
            result = dict(kind='dynamic',expr=src.expr(n)[:200])
            if isinstance(n,ast.Starred):
                result['spread'] = True
            if (depth<12 and isinstance(n,ast.BoolOp) and isinstance(n.op,ast.Or)
                    and isinstance(n.values[-1],ast.Attribute)):
                # A fallback is a possible input, not the resolved value.
                fallback = self.shape(n.values[-1],depth+1)
                if fallback.get('module') and not fallback.get('targetFile'):
                    result['fallback'] = fallback
                    first = n.values[0]
                    if (len(n.values)==2 and isinstance(first,ast.Name) and first.id in self.none_defaults
                            and self.resolve(first.id,depth+1).get('parameter')):
                        result['fallbackParameter'] = first.id
            return result

        def shape(self,n,depth=0):
            if depth > 14:
                return dict(root='?',chain=[],dynamic=True)
            if isinstance(n,ast.Name):
                value = self.resolve(n.id,depth)
                # A direct local assignment or import cannot supply an
                # earlier read. A closure may run after the outer binding.
                initial = self.initializers.get(n.id) or self.import_sites.get(n.id)
                if (initial and hasattr(n,'lineno') and
                        (initial.lineno,initial.col_offset)>=(n.lineno,n.col_offset)):
                    value['beforeBinding'] = True
                return value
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
                # Count receiver.method(...) as one step. Counting the call
                # and the attribute twice truncates ordinary aliased chains.
                value = self.shape(n.func,depth if isinstance(n.func,ast.Attribute) else depth+1)
                chain = value['chain']
                if not chain or 'args' in chain[-1]:
                    op = dict(name='()' if chain else value.get('imported',value['root']).split('.')[-1])
                    if not chain:
                        op['rootCall'] = True
                    chain.append(op)
                chain[-1].update(args=[self.argument(a,depth+1) for a in n.args],
                                 kwargs={k.arg or '**': self.argument(k.value,depth+1) for k in n.keywords})
                if len(chain[-1]['kwargs']) < len(n.keywords):
                    chain[-1]['repeatedKeywords'] = True
                return value
            if isinstance(n,ast.Await):
                return {**self.shape(n.value,depth+1),'awaitedReceiver':True}
            return dict(root=src.expr(n)[:160],chain=[],dynamic=True)

        def receiver_returns(self,n):
            # Distinguish the type of a normal return from the side effects
            # of calling a method. No inference from annotations or names.
            args = n.args.posonlyargs + n.args.args
            if (not args or n.decorator_list or isinstance(n,ast.AsyncFunctionDef) or
                    not isinstance(n.body[-1],ast.Return)):
                return
            receiver = args[0].arg
            if len(self.scope.names[receiver]) != 1 or receiver in outer_writes:
                return
            paths = []
            for stmt in ast.walk(n):
                if stmt is not n and isinstance(stmt,(*FUNCTIONS,ast.ClassDef,ast.Yield,ast.YieldFrom)):
                    return
                # A comprehension binds a named expression in the outer
                # scope, unlike the iteration variable.
                if isinstance(stmt,ast.NamedExpr) and dotted(stmt.target)==receiver:
                    return
                if isinstance(stmt,ast.Attribute) and not isinstance(stmt.ctx,ast.Load) and dotted(stmt).startswith(receiver+'.'):
                    return
                if not isinstance(stmt,ast.Return):
                    continue
                value = stmt.value
                if isinstance(value,ast.Call) and len(value.args)==2 and not value.keywords:
                    fn = self.shape(value.func)
                    if (fn.get('module')=='typing' and not fn.get('targetFile') and
                        (fn.get('imported'),fn['chain']) in [('cast',[]),('typing',[dict(name='cast')])]):
                        value = value.args[1]
                # A literal result is a terminal value, even if computing
                # its elements had side effects. [] as a path means self.
                if value is None or isinstance(value,(ast.Constant,ast.Dict,ast.List,ast.Tuple,ast.Set)):
                    paths.append(None)
                    continue
                chain = []
                while isinstance(value,ast.Call) and isinstance(value.func,ast.Attribute):
                    chain.append(value.func.attr)
                    value = value.func.value
                if not isinstance(value,ast.Name) or value.id != receiver:
                    return
                paths.append(chain[::-1])
            return paths

        def direct_return(self,n):
            # A zero-argument call enters this body without a supplied
            # parameter. Only the outer returned call gets the marker.
            args = n.args.posonlyargs + n.args.args + n.args.kwonlyargs
            defaults = n.args.defaults + n.args.kw_defaults
            body = n.body[1:] if ast.get_docstring(n) is not None else n.body
            if (not isinstance(n,ast.FunctionDef) or n.decorator_list or len(args)!=len(defaults)
                    or None in defaults or len(body)!=1 or not isinstance(body[0],ast.Return)
                    or not isinstance(body[0].value,ast.Call)
                    or any(isinstance(x,(ast.Yield,ast.YieldFrom,ast.NamedExpr)) for x in ast.walk(body[0]))):
                return
            self.returned_call = body[0].value
            self.none_defaults = {arg.arg for arg,default in zip(args,defaults)
                                  if isinstance(default,ast.Constant) and default.value is None}

        def bind_class_receiver(self,n,child):
            # Only the built-in descriptor supplies the first parameter.
            # It can receive a subclass, so this is not a lexical target.
            args = n.args.posonlyargs + n.args.args
            if not args or len(n.decorator_list)!=1 or len(self.scope.names[n.name])!=1:
                return
            ref = self.shape(n.decorator_list[0])
            builtin = (ref.get('module')=='builtins' and not ref.get('targetFile') and not ref.get('alias')
                       and (ref.get('imported'),ref['chain']) in
                       [('classmethod',[]),('builtins',[dict(name='classmethod')])])
            if not builtin and ref!=dict(root='classmethod',chain=[]):
                return
            receiver = args[0].arg
            if len(child.scope.names[receiver])!=1 or receiver in outer_writes:
                return
            changed = set()
            for node in ast.walk(n):
                # Assignment expressions inside comprehensions bind outside.
                if isinstance(node,ast.NamedExpr) and dotted(node.target)==receiver:
                    return
                if isinstance(node,ast.Attribute) and not isinstance(node.ctx,ast.Load):
                    path = dotted(node).split('.')
                    if path[0]==receiver:
                        changed.add(path[1])
                if isinstance(node,ast.Call) and len(node.args)>=2:
                    path = dotted(node.args[0]).split('.')
                    if path[0]==receiver and child.attribute_mutator(node):
                        if len(path)>1:
                            changed.add(path[1])
                            continue
                        name = node.args[1]
                        if not isinstance(name,ast.Constant) or not isinstance(name.value,str):
                            return
                        changed.add(name.value)
            child.class_receiver = receiver,self.class_owner,changed

        def mark_class_receiver(self,n,ref):
            if not (self.class_receiver and ref.get('parameter') and isinstance(n,ast.Call)
                    and isinstance(n.func,ast.Attribute)):
                return
            name,owner,changed = self.class_receiver
            base = n.func.value
            while isinstance(base,ast.Call) and isinstance(base.func,ast.Attribute):
                base = base.func.value
            if (isinstance(base,ast.Attribute) and isinstance(base.value,ast.Name)
                    and base.value.id==name and base.attr not in changed):
                ref['classReceiver'] = owner

        def initializes_receiver(self,n):
            # A simple synchronous instance method may initialize one member
            # from a factory call. Record the assignment, not a return type.
            args = n.args.posonlyargs + n.args.args
            if (not isinstance(n,ast.FunctionDef) or n.decorator_list or len(args)!=1 or
                    n.args.vararg or n.args.kwarg or n.args.kwonlyargs or n.args.defaults):
                return
            receiver = args[0].arg
            if len(self.scope.names[receiver])!=1 or receiver in outer_writes:
                return
            body = n.body[1:] if ast.get_docstring(n) is not None else n.body
            if not body or not isinstance(body[-1],(ast.Assign,ast.AnnAssign)):
                return
            # Permit straight-line local setup, not conditional, delegated
            # or nested writes, early exits, yields or replacement receivers.
            if any(not isinstance(s,ast.Assign) or len(s.targets)!=1 or not isinstance(s.targets[0],ast.Name)
                   for s in body[:-1]) or any(isinstance(s,(ast.Yield,ast.YieldFrom)) for s in ast.walk(n)):
                return
            stmt = body[-1]
            targets = stmt.targets if isinstance(stmt,ast.Assign) else [stmt.target]
            if isinstance(stmt.value,ast.Call) and isinstance(stmt.value.func,ast.Name):
                name = stmt.value.func.id
                if name in vars(builtins) and self.resolve(name,0)==dict(root=name,chain=[]):
                    return
            if (len(targets)==1 and isinstance(targets[0],ast.Attribute) and
                    isinstance(targets[0].value,ast.Name) and targets[0].value.id==receiver and
                    isinstance(stmt.value,ast.Call) and isinstance(stmt.value.func,(ast.Name,ast.Attribute,ast.Call))):
                return targets[0].attr

        def function_scope(self,n):
            decl = self.defs[n]
            return Inspect(n,decl['id'],self.parent if self.is_class else self,decl['name']+'.')

        def visit_FunctionDef(self,n):
            if n not in self.defs:
                problem(n,self.caller,'dynamic-dispatch','Conditional declaration')
                return
            decl = self.defs[n]
            child = self.method_scopes.pop(n,None) or self.function_scope(n)
            if isinstance(n,ast.AsyncFunctionDef) and not child.scope.generator:
                # Calling the declaration prepares a coroutine. Its existing
                # symbol remains the owner of the suite when execution resumes.
                decl['execution'] = 'await'
            if self.is_class:
                child.flow.receiver(self)
                self.bind_class_receiver(n,child)
            elif not self.parent and n.name in self.bindings:
                child.direct_return(n)
            paths = child.receiver_returns(n) if self.is_class else None
            initialized = child.initializes_receiver(n) if self.is_class else None
            row = anchor(n,'decl',self.caller,name=n.name,symbolId=decl['id'],annotations=[src.expr(a) for a in n.decorator_list],
                         **({'initializedAttribute':initialized} if initialized else {}),
                         **({'receiverReturns':paths} if paths else {}))
            for decorator in n.decorator_list:
                import_writes.patch(self,decorator)
                if standard(self,decorator) not in ('builtins.staticmethod','builtins.classmethod','builtins.property'):
                    problem(decorator,self.caller,'framework-lifecycle','Decorator can replace this declaration')
            # A default is evaluated in the defining scope. Preserve only
            # named origins for parameter receivers, never an inferred value.
            positional = n.args.posonlyargs + n.args.args
            self.flow.declaration(n,decl['id'],positional)
            params = positional[len(positional)-len(n.args.defaults):] + n.args.kwonlyargs
            for arg,default in zip(params,n.args.defaults+n.args.kw_defaults):
                if default is not None:
                    if isinstance(default,(ast.Name,ast.Attribute)):
                        ref = self.shape(default)
                        if ref.get('target') or ref.get('aliasTarget'):
                            child.parameter_defaults[arg.arg] = ref
                    self.visit(default)
            iterators.defer(child,decl,declare,dependencies,self.contexts.get(n.name))
            for stmt in n.body:
                child.visit(stmt)
            import_writes.function(self,n,child,row)
            if child.member_writes:
                row['memberWrites'] = sorted(child.member_writes)
                # Aliases, setattr and dictionary stores can replace a method
                # on a returned receiver. A literal result remains terminal.
                if paths and any(path is not None for path in paths):
                    row.pop('receiverReturns')

        visit_AsyncFunctionDef = visit_FunctionDef

        def visit_ClassDef(self,n):
            if n not in self.defs:
                class_suite.local_suite(self,n,None,problem)
                return
            decl = self.defs[n]
            child = Inspect(n,self.caller,self,decl['name']+'.')
            child.class_owner = decl['id']
            decl['declarationDigest'],inputs = declaration_structure(n, child, self)
            if inputs:
                decl['declarationInputs'] = inputs
            child.slots = {}
            if not child.scope.star:
                # Resolve replacements through the same lexical scopes that
                # will later describe the methods' operations.
                child.method_scopes = {f:child.function_scope(f) for f in child.defs if isinstance(f,FUNCTIONS)}
                descriptors.prepare(child,n)
                stores = replacements(child.method_scopes)
                child.static_methods = {k:v for k,v in child.static_methods.items() if k not in stores and None not in stores}
                child.methods = instance_methods[decl['id']] = {
                    name:child.defs[f]['id'] for name,f in child.implementations.items()
                    if (not f.decorator_list or name in child.contexts and child.method_scopes[f].flow.bound_decorator)
                    and None not in stores and name not in stores}
                init = child.implementations.get('__init__')
                if (isinstance(init,ast.FunctionDef) and not init.decorator_list and
                        not child.method_scopes[init].scope.generator):
                    child.slots = locations(decl['name'],child,child.method_scopes[init],stores,declare)
                providers.register(decl['id'],n,child,stores)
                queues.register(child,n,stores)
            # Keep class-local rebindings and method overrides visible to
            # consumers of this declaration, including in other modules.
            attrs = {}
            for stmt in n.body:
                if not isinstance(stmt,(ast.Assign,ast.AnnAssign)) or stmt.value is None:
                    continue
                for target,value in assignment_pairs(stmt,child.initializers):
                    if value is not None and isinstance(target,ast.Name) and len(child.scope.names[target.id]) == 1:
                        attrs[target.id] = child.argument(value,0)
                        if isinstance(stmt,ast.Assign) and len(stmt.targets)>1:
                            attrs[target.id]['sharedValue'] = True
            bases = []
            for b in n.bases:
                base = self.shape(b)
                if isinstance(b,ast.Subscript):
                    base['genericOrigin'] = self.shape(b.value)
                bases.append(base)
            anchor(n,'decl',self.caller,name=n.name,symbolId=decl['id'],bases=bases,attributes=attrs,
                   members=sorted(child.scope.names),dynamicClass=bool(n.keywords or n.decorator_list or
                       n.name not in self.bindings or n.name in outer_writes or self.scope.star),
                   annotations=[src.expr(d) for d in n.decorator_list])
            evaluated = class_suite.local_suite(self,n,child,problem)
            for stmt in n.body:
                if isinstance(stmt,FUNCTIONS):
                    child.visit(stmt)
                elif not evaluated:
                    child.class_body_writes(stmt)
            if child.slots:
                constructor = child.defs[init]['id']
                for slot in child.slots.values():
                    dependencies[slot.ident] = {constructor, *dependencies.get(constructor,())}

        def class_body_writes(self,n):
            # Class bodies run in their own namespace. Keep possible patches
            # of other declarations without lifting every field initializer
            # into the caller or treating nested method bodies as executed.
            pending = [n]
            while pending:
                node = pending.pop()
                if isinstance(node,(*FUNCTIONS,ast.Lambda,ast.ClassDef)):
                    continue
                if isinstance(node,ast.Attribute) and not isinstance(node.ctx,ast.Load):
                    self.mutation(node,self.attribute_writes(node))
                elif isinstance(node,ast.AugAssign):
                    self.dict_union(node)
                elif isinstance(node,ast.Call):
                    self.call_write(node)
                elif isinstance(node,ast.Subscript) and not isinstance(node.ctx,ast.Load):
                    self.subscript_write(node,self.shape(node.value))
                pending.extend(ast.iter_child_nodes(node))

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

        @staticmethod
        def attribute_key(key):
            return key.value if isinstance(key,ast.Constant) and isinstance(key.value,str) and key.value.isidentifier() else '*'

        def attribute_dict(self,node):
            # Resolve direct aliases where they were bound. The writer's
            # local names can shadow the original dictionary owner.
            scope = self
            for _ in range(14):
                if not isinstance(node,ast.Name):
                    break
                while (scope.parent and node.id not in scope.scope.names and
                        node.id not in scope.masked and not scope.scope.star):
                    scope = scope.parent
                value = scope.dict_sources.get(node.id)
                if (node.id in scope.masked or value is None or
                        (value.lineno,value.col_offset)>=(node.lineno,node.col_offset)):
                    return
                node = value
            if isinstance(node,ast.Attribute) and node.attr=='__dict__':
                return scope,node.value
            if isinstance(node,ast.Call) and len(node.args)==1 and not node.keywords and scope.builtin_call(node,('vars',)):
                return scope,node.args[0]
            if (isinstance(node,ast.Call) and not node.args and not node.keywords and
                    scope.builtin_call(node,('globals',) if scope.parent else ('globals','locals','vars'))):
                return scope,node

        def member_paths(self,node,depth=0):
            """Bounded attribute suffixes for review only. No receiver or call is inferred."""
            if depth>12:
                return {()}
            if isinstance(node,ast.Name) and node.id not in self.masked:
                return self.member_aliases.get(node.id,{()})
            if isinstance(node,(ast.IfExp,ast.BoolOp)):
                paths = set()
                values = (node.body,node.orelse) if isinstance(node,ast.IfExp) else node.values
                for value in values:
                    paths.update(self.member_paths(value,depth+1))
                    if len(paths)>16:
                        return {('*','*')}
                return paths
            scope = self
            if isinstance(node,ast.Attribute):
                base, name = node.value,node.attr
            elif isinstance(node,ast.Call) and len(node.args) in (2,3) and self.builtin_call(node,('getattr',)):
                base, name = node.args[0],self.attribute_key(node.args[1])
            elif isinstance(node,ast.Subscript) and (source:=self.attribute_dict(node.value)):
                scope, base = source
                name = self.attribute_key(node.slice)
            else:
                return {()}
            paths = {(*p[-3:],name) for p in scope.member_paths(base,depth+1)}
            if isinstance(node,ast.Call) and len(node.args)==3:
                paths.update(self.member_paths(node.args[2],depth+1))
            return paths if len(paths)<=16 else {('*','*')}

        def attribute_writes(self,target):
            if not isinstance(target,ast.Attribute):
                return []
            if self.parent and not self.is_class:
                self.member_writes.update(self.member_paths(target))
            writes = []
            # This normalization is restricted to potential mutations. It
            # never proves a binding on the read side of a reflective lookup.
            def mutation_path(node,scope=self,depth=0):
                if depth>=14:
                    return scope,node
                if isinstance(node,ast.Attribute):
                    obj, name = node.value,node.attr
                elif isinstance(node,ast.Call) and len(node.args) in (2,3) and scope.builtin_call(node,('getattr',)):
                    obj, name = node.args[0],self.attribute_key(node.args[1])
                elif isinstance(node,ast.Subscript) and (source:=scope.attribute_dict(node.value)):
                    scope, obj = source
                    name = self.attribute_key(node.slice)
                else:
                    return scope,node
                scope, base = mutation_path(obj,scope,depth+1)
                return scope,ast.Attribute(value=base,attr=name,ctx=getattr(node,'ctx',ast.Load()))
            scope, path = mutation_path(target)
            ref = scope.shape(path)
            writes.extend(import_writes.member(scope,path,ref))
            if ref.get('receiverBindings'):
                writes.append(ref['receiverBindings'][-1])
            if ref.get('aliasTarget'):
                writes.extend(module_aliases.get(ref['aliasTarget'],[ref['aliasTarget']]))
            if not any('args' in part for part in ref['chain']):
                if ref.get('target'):
                    writes.append(ref['target'])
                if ref.get('module'):
                    path = [] if ref['imported']==ref['module'] else [ref['imported']]
                    path.extend(part['name'] for part in ref['chain'])
                    if not ref.get('targetFile'):
                        writes.append('import:'+ref['module']+'#'+'.'.join(path))
                    # Plain 'import pkg.sub' binds pkg, including when it
                    # is a namespace package. Resolve a write through the
                    # full path as well as the package-level binding.
                    if len(path)>1:
                        symbol = imported('.'.join([ref['module'],*path])).get('target')
                        if symbol and symbol not in writes:
                            writes.append(symbol)
            elif ref.get('target'):
                # The result of a method may itself expose mutable state.
                # Keep this path separate from a replacement of its owner.
                parts = []
                for step in ref['chain']:
                    parts.append(step['name'])
                    if 'args' in step:
                        if len(parts)>1 and not ref['chain'][0].get('rootCall'):
                            writes.append(ref['target']+'.'+'.'.join(parts)+'()')
                        break
            return writes

        def builtin_call(self,n,names):
            return self.builtin(n.func,names)

        def builtin(self,node,names):
            if isinstance(node,ast.Name):
                ref = self.resolve(node.id,0)
                if ref.get('root') in names and not ref['chain'] and set(ref)<={
                        'root','chain','alias','aliasTarget'}:
                    return True
                return (ref.get('module')=='builtins' and not ref.get('targetFile')
                        and ref.get('imported') in names and not ref['chain'])
            if isinstance(node,ast.Attribute) and node.attr in names:
                ref = self.shape(node.value)
                return (ref.get('module')=='builtins' and not ref.get('targetFile')
                        and ref.get('imported')=='builtins' and not ref['chain'])
            return False

        def attribute_mutator(self,n):
            return self.builtin_call(n,('setattr','delattr'))

        def mutation(self,n,writes,**metadata):
            # Imported framework inputs include declaration anchors only.
            # This metadata is neither a new symbol nor a review location.
            if writes or metadata:
                anchor(n,'decl',self.caller,name='<attribute-write>',mutationOnly=True,
                       **mutation_evidence(writes),**metadata)

        def visit_Delete(self,n):
            if isinstance(n,ast.AugAssign):
                self.flow.uses.augmented[n.target] = n
                self.dict_union(n)
                if isinstance(n.target,ast.Attribute):
                    self.flow.assignments[n.target] = (n,None)
            targets = (a for a in ast.walk(n) if isinstance(a,ast.Attribute) and isinstance(a.ctx,ast.Del))
            for target in [n.target] if isinstance(n,ast.AugAssign) else targets:
                self.mutation(target,self.attribute_writes(target))
            self.generic_visit(n)

        visit_AugAssign = visit_Delete

        def visit_Assign(self,n):
            if isinstance(n,ast.Assign) and any(isinstance(t,(ast.Tuple,ast.List)) for t in n.targets):
                iterators.consume(self.flow,n.value)
            for target,value in assignment_pairs(n,self.initializers):
                if isinstance(target,ast.Attribute):
                    self.flow.assignments[target] = (n,value)
                self.flow.store(target,value)
                if n.value is None or not isinstance(target,(ast.Name,ast.Attribute)):
                    continue
                if value is None and isinstance(target,ast.Name):
                    continue
                if self.parent and not self.is_class and isinstance(target,ast.Name):
                    # A later rebind can erase the exact receiver. Preserve
                    # earlier possibilities without selecting one branch.
                    paths = self.member_paths(value) - {()}
                    if paths:
                        choices = self.member_aliases.setdefault(target.id,set())
                        choices.update(paths)
                        if len(choices)>16:
                            self.member_aliases[target.id] = {('*','*')}
                name = dotted(target)
                writes = self.attribute_writes(target)
                binding = {}
                if not self.parent and isinstance(target,ast.Name):
                    # Account for deletes, augmented stores and other forms
                    # of rebinding not represented by initializer anchors.
                    if len(self.scope.names[name])>1:
                        binding['bindingCount'] = len(self.scope.names[name])
                    if name in outer_writes:
                        binding['outerWrite'] = True
                if not self.parent and not self.scope.star and value is not None and self.initializers.get(name) is value:
                    binding['moduleBinding'] = True
                    if isinstance(n,ast.Assign) and len(n.targets)>1:
                        binding['sharedValue'] = True
                    # Retain resolved, non-executable annotations. A type
                    # hint is declaration evidence, never a runtime type.
                    if isinstance(n,ast.AnnAssign) and isinstance(n.annotation,(ast.Name,ast.Attribute)):
                        binding['declaredType'] = self.shape(n.annotation)
                anchor(n,'decl',self.caller,name=name,symbolId=file+'#'+name,
                       value=self.argument(value,0),expression=src.expr(n)[:360],
                       **binding,**mutation_evidence(writes))
            self.generic_visit(n)

        visit_AnnAssign = visit_Assign

        def visit_With(self,n):
            for item in n.items:
                import_writes.patch(self,item.context_expr)
                iterators.enter(self.flow,item.context_expr,isinstance(n,ast.AsyncWith))
                if isinstance(item.optional_vars,ast.Name):
                    self.context_bindings.add(item.optional_vars.id)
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
            if current is not self and current.parent and current.caller != self.caller:
                dependencies.setdefault(self.caller,set()).add(current.caller)
            if not current.parent and n.id in current.initializers:
                target = file+'#'+n.id
            else:
                ref = current.resolve(n.id,0)
                target = ref.get('target')
                if not target and ref.get('module'):
                    target = 'import:'+ref['module']+'#'+ref.get('imported','*')
            if target and target != self.caller:
                dependencies.setdefault(self.caller,set()).add(target)

        def attribute_module(self,value):
            if isinstance(value,ast.Name):
                return self.resolve(value.id,0)
            # A bare import of pkg.sub binds pkg. Only record a dependency
            # on pkg.sub.member when this exact submodule was imported in
            # the visible binding scope. Do not infer a call or an access.
            path = dotted(value)
            root = path.partition('.')[0]
            current = self
            while current and root and root not in outer_writes:
                if root in current.masked or current.scope.star:
                    break
                bindings = current.scope.names.get(root)
                if bindings:
                    if any(binding!=('import',root) for binding in bindings):
                        break
                    if not hasattr(current,'dotted_imports'):
                        current.dotted_imports = {a.name for stmt in current.scope.direct if isinstance(stmt,ast.Import)
                                                  for a in stmt.names if not a.asname and '.' in a.name}
                    if path in current.dotted_imports:
                        return imported(path)
                    break
                current = current.parent
            return {}

        def visit_Attribute(self,n):
            if not descriptors.evaluate(self.flow,n,problem):
                self.flow.uses.attribute(n)
            if isinstance(n.ctx,ast.Load):
                ref = self.attribute_module(n.value)
                if ref.get('namespace') and ref.get('targetFile'):
                    dependencies.setdefault(self.caller,set()).add(ref['targetFile']+'#'+n.attr)
            self.generic_visit(n)

        # A builder and its eventual evaluation need separate sites. Only
        # frameworks that can prove the receiver may turn these into effects.
        def evaluation(self,n,operation):
            if not isinstance(n,(ast.Name,ast.Attribute,ast.Call)):
                return
            ref = self.shape(n)
            self.mark_class_receiver(n,ref)
            if not (ref.get('target') or ref.get('classReceiver')) or not ref['chain']:
                return
            ref.pop('kind',None)
            anchor(n,'access',self.caller,evaluation=operation,effect='read',expression=src.expr(n)[:360],**ref)

        def visit_For(self,n):
            self.evaluation(n.iter,'__aiter__' if isinstance(n,ast.AsyncFor) else '__iter__')
            iterators.consume(self.flow,n.iter,asynchronous=isinstance(n,ast.AsyncFor))
            self.generic_visit(n)

        visit_AsyncFor = visit_For

        def visit_YieldFrom(self,n):
            iterators.consume(self.flow,n.value,site=n)
            self.generic_visit(n)

        def visit_Starred(self,n):
            if isinstance(n.ctx,ast.Load):
                iterators.consume(self.flow,n.value,site=n)
            self.generic_visit(n)

        def unresolved_resume(self, site):
            # Awaiting an iterator advance can expose both unresolved steps
            # at the same operation. Leave one independent review location.
            if site not in self.unresolved_resumes:
                self.unresolved_resumes.add(site)
                row = problem(site,self.caller,'dynamic-dispatch','The consumed value has no unique producer')
                row['reason']['code'] = 'UNRESOLVED_RESUME'

        def visit_Await(self,n):
            self.flow.awaited(n)
            iterators.awaited(self.flow,n)
            self.generic_visit(n)

        def truth(self,n):
            # A short-circuit expression returns its last operand unchanged
            # unless the surrounding construct also needs a truth value.
            if isinstance(n,ast.BoolOp):
                self.truth(n.values[-1])
            elif isinstance(n,ast.IfExp):
                self.truth(n.body)
                self.truth(n.orelse)
            else:
                self.evaluation(n,'__bool__')

        def visit_If(self,n):
            branches.inspect(self,n)
            self.truth(n.test)
            self.generic_visit(n)

        visit_Assert = visit_IfExp = visit_While = visit_If

        def visit_UnaryOp(self,n):
            if isinstance(n.op,ast.Not):
                self.truth(n.operand)
            self.generic_visit(n)

        def visit_BoolOp(self,n):
            for value in n.values[:-1]:
                self.truth(value)
            self.generic_visit(n)

        def receiver_options(self,value):
            # A local copy may retain a choice made before the copy. Never
            # follow a name into an enclosing function or past a shadow.
            for _ in range(14):
                if isinstance(value,ast.IfExp):
                    return value.body,value.orelse
                if not isinstance(value,ast.Name) or value.id in self.masked:
                    break
                branch = self.receiver_branches.get(value.id)
                if branch and value.lineno>branch[0]:
                    return branch[1:]
                value = self.initializers.get(value.id)
            return ()

        def visit_Return(self,n):
            if isinstance(n.value,(ast.Name,ast.Attribute)):
                import_writes.returns[self.caller].append((self,n.value))
            self.flow.result(n)
            self.generic_visit(n)

        def visit_Call(self,n):
            start = len(transfers)
            self.flow.call(n)
            iterators.call(self.flow,n)
            data = self.shape(n)
            import_writes.call(self,n,data)
            if (data.get('kind')=='type' and data.get('target') and len(data['chain'])==1
                    and data['chain'][0].get('rootCall')):
                providers.constructors.append((self,n,data['target'],transfers[start:]))
            if n in providers.pending:
                providers.invocations.append((n,providers.pending.pop(n),transfers[start:]))
            # A conditional choice is never a resolved receiver. Retain
            # named alternatives for review without joining their methods.
            if (data.get('dynamic') or data.get('local')) and isinstance(n.func,ast.Attribute):
                choices = set()
                for branch in self.receiver_options(n.func.value):
                    if not isinstance(branch,(ast.Name,ast.Attribute)):
                        continue
                    candidate = self.shape(branch)
                    if not candidate['chain'] and candidate.get('target'):
                        choices.add(candidate['target'])
                    if isinstance(branch,ast.Name) and candidate.get('aliasTarget'):
                        choices.add(candidate['aliasTarget'])
                if choices:
                    data['receiverChoices'] = sorted(choices)
            if self.parent and not self.is_class:
                if data.get('parameter') and data['root'] in self.positions:
                    data['parameterIndex'] = self.positions[data['root']]
                if data.get('parameter') and data['root'] in self.parameter_defaults:
                    data['parameterDefault'] = self.parameter_defaults[data['root']]
                chain = tuple(step['name'] for step in data['chain'])
                alternatives = sorted(p for p in self.member_paths(n.func) if p and chain[-len(p):]!=p)
                if alternatives:
                    data['memberAlternatives'] = alternatives
            self.mark_class_receiver(n,data)
            if n is self.returned_call and data.get('module') and not data.get('targetFile'):
                data['returned'] = True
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
            if (isinstance(n.func,ast.Name) and n.func.id==root and n.args and
                root in ('list','tuple','set','len','bool','iter','sum','min','max','enumerate','sorted') and
                not any(data.get(k) for k in ('local','target','module','alias','dynamic'))):
                if root=='bool' and isinstance(n.args[0],(ast.BoolOp,ast.IfExp)):
                    self.truth(n.args[0])
                else:
                    self.evaluation(n.args[0],root)
            direct = len(data['chain']) == 1 and (isinstance(n.func,ast.Name) or data.get('imported') == method)
            self.call_write(n)
            if isinstance(n.func,ast.Lambda) and not any(isinstance(s,(ast.Yield,ast.YieldFrom)) for s in ast.walk(n.func.body)):
                edge(n,self.caller,dict(target=self.anonymous_decl(n.func)[1]['id']),'call')
            elif not target and not data.get('local') and root in ('getattr','setattr','delattr','eval','exec','__import__','globals','locals','vars','hasattr'):
                if isinstance(n.func,ast.Name):
                    subject = self.shape(n.args[0]).get('target') if n.args else None
                    problem(n.args[0] if n.args else n,self.caller,'reflection','Runtime attribute or code lookup',
                            subject,'may-write' if subject else 'may-call')
            elif data.get('dynamic'):
                choices = []
                branch = self.alternatives.get(root)
                if branch and isinstance(n.func,ast.Name) and n.func.id==root and n.lineno>branch[0]:
                    for name in branch[1:]:
                        ref = self.resolve(name,0)
                        if ref.get('kind')=='function' and not ref.get('chain') and ref.get('target'):
                            choices.append(ref['target'])
                problem(n,self.caller,'dynamic-key' if isinstance(n.func,ast.Subscript) else 'dynamic-dispatch',
                        'Runtime callable selection',target,alternatives=sorted(set(choices)))
            elif target and direct and (data.get('targetFile') or data.get('kind') == 'function'):
                edge(n,self.caller,data,'call')
            elif (target and len(data['chain']) == 1 and isinstance(n.func,ast.Attribute) and method in effects and
                  (support:=source_operation(n,method,data))):
                edge(n,self.caller,data,effects[method],method,expression=src.expr(n)[:360],**support)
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
                    ident = self.anonymous_decl(arg)[1]['id']
                    edge(arg,self.caller,dict(target=ident),'reference')
                    problem(arg,self.caller,'callback-escape','Anonymous callback is passed as a value',ident,'may-escape')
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
            site = anchor(n,'call',self.caller,expression=src.expr(n)[:360],**data)
            queues.call(self,n,site)
            self.generic_visit(n)

        def call_write(self,n,arguments=None):
            # An immediately invoked lambda may apply a mutator directly to
            # its argument. Match the actual parameter slot before masking
            # lambda locals. The operation alone cannot prove a target.
            if (arguments is None and isinstance(n.func,ast.Lambda) and isinstance(n.func.body,ast.Call)
                    and not any(isinstance(a,ast.Starred) for a in n.args)):
                params = n.func.args
                actuals = {p.arg:v for p,v in zip(params.posonlyargs+params.args,n.args)}
                actuals.update({kw.arg:kw.value for kw in n.keywords if kw.arg})
                self.call_write(n.func.body,actuals)
                return
            mutation = None
            if len(n.args)>=2 and self.attribute_mutator(n):
                mutation = n.args[:2]
            elif isinstance(n.func,ast.Attribute) and n.func.attr in ('__setattr__','__delattr__'):
                size = 2 if n.func.attr=='__setattr__' else 1
                if len(n.args)==size:
                    mutation = n.func.value,n.args[0]
                elif len(n.args)==size+1:
                    mutation = n.args[:2]
            if mutation:
                obj, key = mutation
                if arguments is not None:
                    if not isinstance(obj,ast.Name) or obj.id not in arguments:
                        return
                    obj = arguments[obj.id]
                self.mutation(n,self.attribute_writes(ast.Attribute(value=obj,attr=self.attribute_key(key),ctx=ast.Store())))
            elif isinstance(n.func,ast.Attribute) and n.func.attr in (
                    'update','__ior__','__init__','setdefault','pop','popitem','clear','__setitem__','__delitem__'):
                receiver, args = n.func.value,n.args
                if args and self.builtin(receiver,('dict',)):
                    receiver, args = args[0],args[1:]
                if arguments is not None and isinstance(receiver,ast.Name):
                    source = self.attribute_dict(arguments.get(receiver.id))
                else:
                    source = self.attribute_dict(receiver)
                    if source and arguments is not None:
                        obj = source[1]
                        source = (self,arguments[obj.id]) if isinstance(obj,ast.Name) and obj.id in arguments else None
                if not source:
                    return
                if n.func.attr in ('update','__ior__','__init__'):
                    keys = [name for arg in args for name in self.update_keys(arg)]
                    for kw in n.keywords:
                        keys.extend([kw.arg] if kw.arg else self.update_keys(kw.value))
                elif n.func.attr in ('clear','popitem'):
                    keys = ['*']
                else:
                    keys = [self.attribute_key(args[0])] if args else []
                self.dict_write(n,source,keys)

        def update_keys(self,value):
            # Preserve exact keys on module namespaces and field objects.
            # An opaque mapping or iterable may replace any attribute.
            if isinstance(value,ast.Dict):
                return [self.attribute_key(k) for k in value.keys]
            if isinstance(value,(ast.List,ast.Tuple)):
                return [self.attribute_key(p.elts[0]) if isinstance(p,(ast.List,ast.Tuple)) and len(p.elts)==2
                        else '*' for p in value.elts]
            return ['*']

        def dict_union(self,n):
            if isinstance(n.op,ast.BitOr) and (source:=self.attribute_dict(n.target)):
                self.dict_write(n,source,self.update_keys(n.value))

        def dict_write(self,n,source,keys):
            scope, obj = source
            writes = []
            for name in dict.fromkeys(keys):
                writes.extend(scope.attribute_writes(ast.Attribute(value=obj,attr=name,ctx=ast.Store())))
            self.mutation(n,list(dict.fromkeys(writes)))

        def subscript_write(self,n,data):
            if source:=self.attribute_dict(n.value):
                self.dict_write(n,source,[self.attribute_key(n.slice)])
            elif data.get('module') and not data.get('targetFile'):
                target = ast.Attribute(value=n.value,attr=self.attribute_key(n.slice),ctx=n.ctx)
                writes = self.attribute_writes(target)
                if target.attr!='*' and standard(self,n.value)=='sys.modules':
                    writes.append('import:'+target.attr+'#*')
                self.mutation(n,writes)

        def instance_method(self,receiver,method):
            owner = self.flow.uses.receiver(receiver)
            if owner:
                return owner.methods.get(method) or owner.static_methods.get(method)
            scope, value = origin(self,receiver)
            if isinstance(value,ast.Name) and self.providers.static:
                ref = scope.shape(value)
                if ref.get('kind')=='type' and not ref.get('chain'):
                    return self.providers.static_methods.get(ref.get('target'),{}).get(method)
            if isinstance(value,ast.Call):
                ref = scope.shape(value.func)
                if ref.get('kind')=='type' and not ref.get('chain'):
                    owner = ref.get('target')
                    ident = (instance_methods.get(owner,{}).get(method) or
                             self.providers.static_methods.get(owner,{}).get(method))
                    if ident:
                        current = self
                        while current:
                            for patch in current.scope.member_changes:
                                base, member = member_change(current,patch)
                                if member not in (method,None):
                                    continue
                                binding, target = origin(current,base)
                                if target is value or (isinstance(target,ast.Name) and
                                        binding.bindings.get(target.id,{}).get('target')==ref.get('target')):
                                    return
                            current = current.parent
                        return ident

        def implicit(self,site,receiver,method):
            ident = self.instance_method(receiver,method)
            if not ident:
                return False
            problem(site,self.caller,'dynamic-dispatch','Implicit dispatch through '+method)
            self.flow.emit(site,'invoke',dict(symbol=ident,declared=True))
            return True

        def visit_Compare(self,n):
            for op,receiver in zip(n.ops,n.comparators):
                if isinstance(op,(ast.In,ast.NotIn)):
                    site = n if len(n.ops)==1 else receiver
                    if not self.implicit(site,receiver,'__contains__'):
                        iterators.consume(self.flow,receiver,site=site)
            self.generic_visit(n)

        def visit_Subscript(self,n):
            method = '__getitem__' if isinstance(n.ctx,ast.Load) else '__delitem__' if isinstance(n.ctx,ast.Del) else '__setitem__'
            if not self.implicit(n,n.value,method):
                self.flow.uses.subscript(n)
            data = self.shape(n.value)
            if not isinstance(n.ctx,ast.Load):
                self.subscript_write(n,data)
            if isinstance(n.ctx,ast.Load) and (not isinstance(n.slice,ast.Slice) or n.slice.step):
                self.evaluation(n.value,'__getitem__')
            if data.get('target') and (data.get('targetFile') or data.get('kind')=='state') and not data['chain']:
                edge(n,self.caller,data,'read' if isinstance(n.ctx,ast.Load) else 'write','[]',
                     **({'previous':at(n)} if n in self.flow.uses.augmented else {}))
            elif data.get('module') and data.get('alias'):
                data.pop('kind',None)
                anchor(n,'access',self.caller,effect='read' if isinstance(n.ctx,ast.Load) else 'write',
                       expression=src.expr(n)[:360],boundary={},**data)
            self.generic_visit(n)

        def anonymous_decl(self,n):
            # Use a function-shaped scope for CPython's expression bodies.
            # Never bind the synthetic name into the enclosing namespace.
            if n not in self.anonymous:
                if isinstance(n,ast.Lambda):
                    name, args = '<lambda>', n.args
                    body = ast.copy_location(ast.Return(value=n.body),n.body)
                else:
                    name = '<generator>'
                    args = ast.arguments(posonlyargs=[],args=[],kwonlyargs=[],kw_defaults=[],defaults=[])
                    body = ast.copy_location(ast.Expr(value=n),n)
                fn = ast.copy_location(ast.FunctionDef(name=name,args=args,body=[body],decorator_list=[],
                                                       returns=None,type_comment=None,type_params=[]),n)
                symbol = declare(fn,self.prefix+name+'@'+str(len(self.anonymous)+1),'function',False)
                symbol['inlineIn'] = self.caller
                dependencies.setdefault(self.caller,set()).add(symbol['id'])
                scopes[symbol['id']] = structure(n)
                self.anonymous[n] = fn,symbol
            return self.anonymous[n]

        def visit_Lambda(self,n):
            fn,decl = self.anonymous_decl(n)
            self.flow.declaration(fn,decl['id'],n.args.posonlyargs+n.args.args)
            for default in [*n.args.defaults,*n.args.kw_defaults]:
                if default is not None:
                    self.visit(default)
            child = Inspect(fn,decl['id'],self.parent if self.is_class else self,decl['name']+'.')
            child.visit(fn.body[0])

        def visit_GeneratorExp(self,n):
            # Only the outermost iterable is evaluated at creation. Guards,
            # subsequent iterables and element production run on iteration.
            first = n.generators[0]
            self.evaluation(first.iter,'__aiter__' if first.is_async else '__iter__')
            self.visit(first.iter)
            fn,decl = self.anonymous_decl(n)
            child = Inspect(fn,decl['id'],self.parent if self.is_class else self,decl['name']+'.')
            child.visit_ListComp(n,deferred=True)

        def visit_ListComp(self,n,deferred=False):
            previous = self.masked
            for i,generator in enumerate(n.generators):
                iterators.consume(self.flow,generator.iter,asynchronous=bool(generator.is_async))
                if i or not deferred:
                    self.evaluation(generator.iter,'__aiter__' if generator.is_async else '__iter__')
                    self.visit(generator.iter)
                self.masked = self.masked | {x.id for x in ast.walk(generator.target) if isinstance(x,ast.Name)}
                for condition in generator.ifs:
                    self.truth(condition)
                    self.visit(condition)
            if isinstance(n,ast.DictComp):
                self.visit(n.key)
                self.visit(n.value)
            else:
                self.visit(n.elt)
            self.masked = previous

        visit_SetComp = visit_DictComp = visit_ListComp

    visitor = Inspect(tree,module)
    visitor.visit(tree)
    import_writes.finish()
    providers.finish(dependencies,transfers)
    queues.finish(out,problem,dependencies)
    # A module consisting exclusively of star imports can supply possible
    # declaration sources. Keep each ambiguous import and never put a name
    # in exports based on this hint. A mixed or unresolved module stays open.
    body = tree.body[1:] if ast.get_docstring(tree) is not None else tree.body
    if 0 < len(body) <= 16 and all(isinstance(n,ast.ImportFrom) and n.module and
            n.level <= len(src.package) and len(n.names)==1 and n.names[0].name=='*' for n in body):
        sources = []
        for n in body:
            prefix = src.package[:len(src.package)+1-n.level] if n.level else ()
            entry = imported('.'.join((*prefix,n.module)))
            if not entry.get('namespace') or entry.get('targetFile')==file:
                break
            sources.append(entry['targetFile'])
        else:
            anchor(body[0],'decl',module,name='*',starSources=sources)
    out['syntax']['dependencies'] = {key: sorted(ids) for key, ids in dependencies.items()}
    if transfers:
        out['syntax']['flow'] = transfers
    out['dependencies'] = sorted(set(out['dependencies']))
    return out
