"""Potential mutations of imported names. These never establish calls or reads."""
import ast
from collections import defaultdict
from .bindings import origin, standard


FUNCTION_STATE = {'__code__', '__defaults__', '__kwdefaults__'}


def mutation_evidence(writes):
    """Keep member details separate from the original declaration identities."""
    if not writes:
        return {}
    evidence = dict(mutates=[w for w in writes if isinstance(w,str)])
    members = [w for w in writes if isinstance(w,tuple)]
    # Changing the body or argument defaults affects the original callable.
    # Keep the exact write as well, including for a string patch target.
    for write in writes:
        name = write if isinstance(write,str) else '.'.join((write[0],*write[1]))
        owner,_,field = name.rpartition('.')
        if field in FUNCTION_STATE and '#' in owner:
            root,_,method = owner.rpartition('.')
            if '#' in root:
                members.append((root,(method,)))
            elif owner not in evidence['mutates']:
                evidence['mutates'].append(owner)
    if members:
        evidence['memberMutations'] = members
    return evidence


def imported_member(ref, suffix):
    if ref.get('kind')=='type' and ref.get('target') and not ref['chain'] and not ref.get('beforeBinding'):
        return '.'.join([ref['target'],*suffix])
    if not ref.get('module') or any('args' in part for part in ref['chain']):
        return
    tail = [part['name'] for part in ref['chain']] + list(suffix)
    if ref.get('targetFile'):
        if ref.get('target'):
            return '.'.join([ref['target'], *tail])
        return ref['targetFile']+'#'+'.'.join(tail)
    if ref['imported'] != ref['module']:
        tail.insert(0,ref['imported'])
    return 'import:'+ref['module']+'#'+'.'.join(tail)


def actuals(node):
    values = []
    for arg in node.args:
        if isinstance(arg,ast.Starred) and isinstance(arg.value,(ast.List,ast.Tuple)):
            values.extend(arg.value.elts)
        else:
            values.append(arg)
    return {**dict(enumerate(values)),**{kw.arg:kw.value for kw in node.keywords if kw.arg}}


def conditional_calls(scope):
    """Only a preceding import in the same possible arm can supply a helper."""
    for stmt in scope.flow.node.body:
        if isinstance(stmt,(ast.Return,ast.Raise)):
            break
        if not isinstance(stmt,ast.If):
            continue
        for truth,arm in ((True,stmt.body),(False,stmt.orelse)):
            if isinstance(stmt.test,ast.Constant) and bool(stmt.test.value)!=truth:
                continue
            names = set()
            for part in arm:
                if isinstance(part,ast.ImportFrom) and part.level<=len(scope.scope.src.package):
                    names.update(a.asname or a.name for a in part.names)
                elif (isinstance(part,ast.Expr) and isinstance(part.value,ast.Call) and
                      isinstance(part.value.func,ast.Name) and part.value.func.id in names):
                    yield part.value
                elif isinstance(part,(ast.Return,ast.Raise)):
                    break


class ImportWrites:
    def __init__(self, file, imported):
        self.file = file
        self.imported = imported
        self.parameters = defaultdict(set)
        self.inputs = {}
        self.calls = defaultdict(list)
        self.conditional = {}
        self.returns = defaultdict(list)
        self.results = []

    def member(self, scope, path, ref):
        """Reuse the resolver's normalized attribute, including setattr and vars."""
        chain = ref['chain']
        if not any('args' in part for part in chain):
            if ref.get('parameter') and ref['root'] in scope.scope.parameters:
                suffix = tuple(p['name'] for p in chain)
                self.parameters[scope.caller].add((ref['root'],suffix))
                if len(suffix)>1 and suffix[-1] in FUNCTION_STATE:
                    self.parameters[scope.caller].add((ref['root'],suffix[:-1]))
            if (ref.get('targetFile') or ref.get('kind')=='type') and ref.get('target') and chain:
                yield ref['target'],tuple(p['name'] for p in chain)
        elif (ref.get('target') and chain[0].get('rootCall') and len(chain)>1 and
                not any('args' in part for part in chain[1:])):
            self.results.append((ref['target'],tuple(p['name'] for p in chain[1:])))
        if not (ref.get('dynamic') or chain and chain[0].get('rootCall')):
            return
        source, obj = origin(scope,path.value)
        if (isinstance(obj,ast.Call) and not obj.args and not obj.keywords and
                source.builtin_call(obj,('globals',) if source.parent else ('globals','locals','vars'))):
            yield self.file+'#'+path.attr
        tail = [path.attr]
        while isinstance(obj,ast.Attribute) and len(tail)<12:
            tail.insert(0,obj.attr)
            source, obj = origin(source,obj.value)
        if isinstance(obj,ast.Subscript) and standard(source,obj.value)=='sys.modules':
            key = scope.attribute_key(obj.slice)
            if key != '*':
                yield 'import:'+key+'#'+'.'.join(tail)

    def function(self, scope, node, child, row):
        if scope.is_class:
            return
        args = node.args
        names = [p.arg for p in args.posonlyargs+args.args]
        defaults = dict(zip(names[len(names)-len(args.defaults):],args.defaults))
        defaults.update((p.arg,v) for p,v in zip(args.kwonlyargs,args.kw_defaults) if v)
        self.inputs[child.caller] = (scope,names,defaults,row)

    def conditional_target(self, scope, node):
        # Scope adds a dynamic marker for a non-top-level import. Preserve
        # that uncertainty everywhere, even for a constant true condition.
        name = node.func.id
        bindings = scope.scope.names.get(name,())
        if (scope.masked or scope.scope.star or name in scope.flow.outer_writes or len(bindings)!=2 or
                bindings[0][0]!='import' or bindings[1]!=('dynamic','') or name in scope.import_sites):
            return
        if scope not in self.conditional:
            self.conditional[scope] = set(conditional_calls(scope))
        if node in self.conditional[scope]:
            path = bindings[0][1]
            ref = self.imported(path)
            if ref.get('target') and path==ref['module']+'.'+ref['imported']:
                return ref['target']

    def call(self, scope, node, ref):
        helper = None
        if ref.get('target') and len(ref['chain'])==1 and ref['chain'][0].get('rootCall'):
            if ref.get('targetFile'):
                helper = ref['target']
            else:
                self.calls[ref['target']].append((scope,node,actuals(node)))
        elif ref.get('dynamic') and isinstance(node.func,ast.Name):
            helper = self.conditional_target(scope,node)
        if helper:
            origins = [(slot,key) for slot,value in actuals(node).items()
                       if (key:=imported_member(scope.shape(value),()))]
            if origins:
                scope.mutation(node,[],forwardedImports=dict(target=helper,origins=origins))
        if isinstance(node.func,ast.Attribute) and node.func.attr=='start':
            self.patch(scope,node.func.value)

    def patch_keys(self, name):
        """A dotted patch path can name a local module or a member of a class.

        Resolve the parent using the same roots and ambiguity checks as an
        import. The resolver also tracks missing and shadowing module files.
        """
        words = name.split('.')
        if len(words)<2 or not all(word.isidentifier() for word in words[:-1]) or not (
                words[-1].isidentifier() or words[-1]=='*'):
            return []
        keys = ['import:'+words[0]+'#'+'.'.join(words[1:])]
        ref = self.imported('.'.join(words[:-1]))
        if ref.get('targetFile'):
            members = words[len(ref['module'].split('.')):]
            keys.append(ref['targetFile']+'#'+'.'.join(members))
        return keys

    @staticmethod
    def multiple_keys(scope, node):
        for kw in node.keywords:
            if kw.arg in ('target','spec','create','spec_set','autospec','new_callable'):
                continue
            if kw.arg is None and isinstance(kw.value,ast.Dict):
                for key in kw.value.keys:
                    yield scope.attribute_key(key)
            else:
                yield kw.arg or '*'

    def patch(self, scope, expr):
        """A bare patcher is inert until used as a decorator, context or started."""
        source, node = origin(scope,expr)
        if not isinstance(node,ast.Call):
            return
        name = standard(source,node.func)
        if name not in ('unittest.mock.patch','unittest.mock.patch.object','unittest.mock.patch.multiple'):
            return
        keywords = {kw.arg:kw.value for kw in node.keywords}
        obj = node.args[0] if node.args else keywords.get('target')
        if name.endswith(('.object','.multiple')) and obj:
            keys = [scope.attribute_key(node.args[1] if len(node.args)>1 else keywords.get('attribute'))]
            if name.endswith('.multiple'):
                keys = self.multiple_keys(source,node)
            for key in keys:
                if name.endswith('.multiple') and isinstance(obj,ast.Constant) and isinstance(obj.value,str):
                    scope.mutation(expr,self.patch_keys(obj.value+'.'+key))
                else:
                    target = ast.Attribute(value=obj,attr=key,ctx=ast.Store())
                    scope.mutation(expr,source.attribute_writes(target))
        elif isinstance(obj,ast.Constant) and isinstance(obj.value,str):
            scope.mutation(expr,self.patch_keys(obj.value))

    def finish(self):
        # Forward only a bare parameter between directly linked functions.
        # Each (function, slot, suffix) is visited once, including on cycles.
        queue = [(target,*pair) for target,pairs in self.parameters.items() for pair in sorted(pairs)]
        for target,name,suffix in queue:
            if target not in self.inputs:
                continue
            owner,names,defaults,row = self.inputs[target]
            index = names.index(name) if name in names else None
            if not owner.parent:
                row.setdefault('parameterWrites',[]).append(dict(name=name,index=index,path=suffix))
            for scope,node,values in self.calls.get(target,()):
                value = values.get(index,values.get(name))
                source,value = (scope,value) if value else (owner,defaults.get(name))
                if not value:
                    continue
                ref = source.shape(value)
                if key:=imported_member(ref,suffix):
                    scope.mutation(node,[key])
                elif ref.get('parameter') and not ref['chain']:
                    pair = ref['root'],suffix
                    if pair not in self.parameters[source.caller]:
                        self.parameters[source.caller].add(pair)
                        queue.append((source.caller,*pair))
        for target,suffix in self.results:
            for source,node in self.returns.get(target,()):
                if key:=imported_member(source.shape(node),suffix):
                    source.mutation(node,[key])
