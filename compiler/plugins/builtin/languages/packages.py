"""Syntactic package binding for Java and Go. No class path, build or module download."""
from collections import Counter, defaultdict
import json
import re
from syntax import field, first, walk, text, comment

calls = ('method_invocation','call_expression')
selectors = ('selector_expression','field_access')
literals = ('interpreted_string_literal','string_literal','raw_string_literal')
reads = {'get','getOrDefault','size','containsKey','containsValue','isEmpty','contains'}
writes = {'put','remove','putAll','clear','replace','putIfAbsent','computeIfAbsent','merge','add','set'}


def string(n):
    if not n or n.type not in literals:
        return None
    if n.type == 'raw_string_literal':
        return text(n)[1:-1]
    try:
        return json.loads(text(n))
    except ValueError:
        return None


def single(n):
    if n and n.type == 'expression_list':
        return n.named_children[0] if n.named_child_count == 1 else None
    return n


def receiver(n):
    if n.type == 'method_invocation':
        return field(n,'object'),text(field(n,'name'))
    func = field(n,'function')
    if func.type == 'selector_expression':
        return field(func,'operand'),text(field(func,'field'))
    return None,text(func)


def java_type(n,imports):
    name = text(n)
    if name in ('String','Integer','Long','Boolean','Object','Double','Float','Short','Byte','Character'):
        return 'java.lang.' + name
    return imports.get(name,name)


def function_header(n,imports):
    params = field(n,'parameters').named_children
    if n.type == 'method_declaration':
        prefix = 'static ' if 'static' in text(first(n,'modifiers')).split() else ''
        args = ','.join(java_type(field(p,'type'),imports) for p in params if 'comment' not in p.type)
        raised = first(n,'throws')
        tail = ' throws ' + ','.join(java_type(t,imports) for t in raised.named_children) if raised else ''
        return prefix+'('+args+')'+java_type(field(n,'type'),imports)+tail
    result = text(field(n,'result'))
    args = ', '.join(text(p) for p in params if 'comment' not in p.type)
    return ('func('+args+') '+result).rstrip()


def analyze(g,roots,profile,options):
    java = profile == 'java'
    definitions, containers = defaultdict(list), defaultdict(set)
    units = []
    for file,root in roots.items():
        pkg = first(root,'package_declaration','package_clause')
        package = text(pkg.named_children[-1]) if pkg else ''
        imports, wildcards, declarations = {}, [], []
        for n in walk(root):
            where = g.loc(file,n.start_byte,n.end_byte)
            if n.type == ('import_declaration' if java else 'import_spec'):
                module = text(n.named_children[0]) if java else string(field(n,'path'))
                if not module:
                    continue
                name = text(field(n,'name')) or re.split(r'[./]',module)[-1]
                if java and first(n,'asterisk'):
                    wildcards.append(module)
                else:
                    imports[name] = module
                preamble = text(n.parent.prev_named_sibling) if not java and n.parent.prev_named_sibling and \
                    n.parent.prev_named_sibling.type == 'comment' else ''
                g.anchor(where,'import',None,module=module,name=name,preamble=preamble)
                continue
            if n.type in ('method_declaration','function_declaration') and field(n,'body'):
                category = 'function'
            elif java and n.type == 'variable_declarator' and n.parent.type == 'field_declaration':
                category = 'state'
            elif not java and n.type == 'var_spec' and n.parent.parent.type == 'source_file':
                category = 'state'
            elif not java and n.type == 'const_spec' and n.parent.parent.type == 'source_file':
                for identifier in n.children_by_field_name('name'):
                    name = text(identifier)
                    if not name or name == '_':
                        continue
                    at = g.loc(file,identifier.start_byte,n.end_byte)
                    declarations.append((n,at,package,package+'.'+name,name,'value',name[0].isupper(),None,True))
                    containers[package].add(file)
                continue
            else:
                continue
            name = text(field(n,'name'))
            parent = n.parent if java and category == 'state' else n
            container = package
            modifiers = text(first(parent,'modifiers')).split()
            if java:
                cls = parent.parent.parent
                container = (package+'.' if package else '')+text(field(cls,'name'))
                if category == 'state' and 'static' not in modifiers:
                    continue
            key = container + '.' + name
            exported = 'private' not in modifiers if java else name[0].isupper()
            signature = function_header(n,imports) if category == 'function' else None
            declarations.append((n,where,container,key,name,category,exported,signature,'static' in modifiers or not java))
            containers[container].add(file)
        units.append((file,imports,wildcards,declarations))
        counts = Counter(d[4] for d in declarations)
        instances = Counter()
        for n,where,container,key,name,kind,exported,sig,static in declarations:
            instances[name] += 1
            label = name if counts[name] == 1 else name+'@'+str(instances[name])
            # Go const groups may rely on iota and implicit initializers.
            # Java field types and modifiers live on the parent declaration.
            node = n.parent if kind == 'value' or java and kind == 'state' else n
            target = g.symbol(where,name,kind,exported and counts[name] == 1,comment(n),label,signature=sig,node=node)
            if target:
                definitions[key].append((target,static))
    import_sites = defaultdict(list)
    for anchor in g.data['anchors']:
        if anchor['kind'] == 'import-anchor':
            import_sites[anchor['file']].append(anchor)
    for file,imports,wildcards,declarations in units:
        for a in import_sites[file]:
            module = a['module']
            for target in sorted(containers.get(module,containers.get(module.rpartition('.')[0],set()))):
                if target != file:
                    site = {key:a[key] for key in ('file','line','column','end')}
                    g.add('imports',site,target=target,names=[a['name']])
        for n,where,container,key,name,kind,*_ in declarations:
            if kind == 'function':
                caller = next((key for key,static in definitions[key] if g.ids[key]['file']==file and
                               g.ids[key]['line']==where['line'] and g.ids[key]['column']==where['column']),None)
                if caller:
                    inspect(g,file,n,caller,container,imports,wildcards,definitions,java)


def inspect(g,file,fn,caller,container,imports,wildcards,definitions,java):
    body = field(fn,'body')
    locals = defaultdict(list)
    for p in field(fn,'parameters').named_children:
        for name in p.children_by_field_name('name'):
            locals[text(name)].append((body,0,None))

    def local(name,node):
        for block,offset,shape in reversed(locals.get(name,())):
            if offset <= node.start_byte and block.start_byte <= node.start_byte < block.end_byte:
                return True,shape or dict(local=True)
        return False,None

    def canonical(name):
        root,dot,tail = name.partition('.')
        if root in imports:
            return imports[root]+dot+tail
        if java and len(wildcards)==1 and root[:1].isupper():
            return wildcards[0]+'.'+name
        if not dot:
            return container+'.'+root
        if java:
            same_package = container.rpartition('.')[0]+'.'+name
            if same_package in definitions:
                return same_package
        return name

    def ref(n):
        if not n:
            return {}
        name = text(n)
        root,dot,tail = name.partition('.')
        bound,alias = local(root,n)
        if bound:
            return alias if not dot else dict(local=True)
        key = canonical(name)
        matches = definitions.get(key,())
        if len(matches) == 1:
            target,static = matches[0]
            return dict(target=target,static=static)
        if matches:
            return dict(ambiguous=True)
        if root in imports or java and wildcards and root[:1].isupper():
            return dict(module=canonical(root),chain=[dict(name=t) for t in tail.split('.') if t])
        return {}

    def shape(n,depth=0):
        if n is None or depth > 12:
            return dict(kind='dynamic')
        if n.type in literals:
            return dict(kind='literal',value=string(n))
        if n.type == 'binary_expression' and text(field(n,'operator')) == '+':
            a,b = [shape(field(n,k),depth+1).get('value') for k in ('left','right')]
            if isinstance(a,str) and isinstance(b,str):
                return dict(kind='literal',value=a+b)
        if n.type == 'identifier' or n.type in selectors:
            return ref(n)
        if n.type in calls:
            obj,method = receiver(n)
            base = shape(obj,depth+1) if obj else {}
            if base.get('target') and method in reads:
                return dict(kind='value')
            args = [shape(arg,depth+1) for arg in field(n,'arguments').named_children]
            return {**base,'chain':base.get('chain',[])+[dict(name=method,args=args)]}
        if n.type == 'class_literal':
            return dict(className=canonical(text(n.named_children[0])))
        return dict(kind='dynamic')

    def bind(n):
        if n.type == 'short_var_declaration':
            names = field(n,'left').named_children
            val = single(field(n,'right'))
        else:
            names = n.children_by_field_name('name')
            val = single(field(n,'value'))
        block = n.parent
        while block != body and block.type not in ('block','try_with_resources_statement','if_statement','for_statement'):
            block = block.parent
        for i,key in enumerate(names):
            value = shape(val) if val and i == 0 else None
            locals[text(key)].append((block,n.end_byte,value))

    def invoke(n,at):
        obj,method = receiver(n)
        receiver_info = shape(obj) if obj else {}
        target = receiver_info.get('target')
        if target and g.ids[target]['kind']=='state':
            effect = 'read' if method in reads else 'write' if method in writes else 'unknown'
            g.ref(at,caller,target,effect,method)
            return
        if java and (method in ('getMethod','getDeclaredMethod','getField','invoke','invokeExact','forName') and
                (receiver_info.get('className') or text(obj)=='Class' or method.startswith('invoke'))):
            class_name = receiver_info.get('className')
            candidates = []
            if class_name:
                for key,items in definitions.items():
                    if key.rpartition('.')[0] == class_name:
                        for ident,_ in items:
                            sym = g.ids[ident]
                            candidates.append({k:sym[k] for k in ('file','line','column','end','name')})
            g.problem({**at,'proof':dict(candidates=candidates)},'Reflective target requires review','reflection')
            return
        if not java and receiver_info.get('module')=='reflect':
            g.problem(at,'Runtime reflection','reflection')
            return
        if not obj and local(method,n)[0]:
            g.problem(at,'Call through a local value','dynamic-dispatch')
            return
        key = canonical((text(obj)+'.' if obj else '') + method)
        items = definitions.get(key,[]) if not receiver_info.get('local') else []
        if len(items)==1 and items[0][1] and g.ids[items[0][0]]['kind']=='function':
            dest = items[0][0]
            param_count = len(field(n,'arguments').named_children)
            if java and g.ids[dest]['signature'].split('(')[1].split(')')[0].count(',') + \
                    int('()' not in g.ids[dest]['signature']) != param_count:
                g.problem(at,'Unmatched method signature '+key)
            else:
                g.ref(at,caller,dest,'call')
        elif items:
            g.problem(at,'Overloaded or virtual call '+key,'dynamic-dispatch')
        elif receiver_info.get('module'):
            g.anchor(at,'call',caller,**shape(n),boundary=dict(summary='External method '+method))
        elif obj or not java and field(n,'function').type != 'identifier':
            g.problem(at,'Runtime method receiver '+method,'dynamic-dispatch')
        elif method not in ('len','cap','make','new','append','copy','panic','recover','print','println','clear','close'):
            g.problem(at,'Unknown callable '+method,'dynamic-dispatch')

    def access(n,at):
        data = ref(n)
        target = data.get('target')
        if not target and not data.get('module'):
            return
        parent = n.parent
        if n in parent.children_by_field_name('name') or parent.type == 'expression_list' and \
                parent.parent.type == 'short_var_declaration' and parent == field(parent.parent, 'left'):
            return
        if target and g.ids[target]['kind'] in ('state','value') and parent.type not in selectors:
            g.depend(caller, target)
        if parent.type in selectors or parent.type in calls or parent.type in ('class_literal','variable_declarator','resource'):
            return
        if parent.type == 'expression_list' and parent.parent.type=='short_var_declaration':
            return
        if parent.type in ('index_expression','array_access') and parent.named_children[0] == n:
            container_node = parent.parent
            operand = parent
            if container_node.type == 'expression_list':
                operand,container_node = container_node,container_node.parent
            if container_node.type in ('assignment_statement','assignment_expression') and field(container_node,'left') == operand \
                    or container_node.type in ('inc_statement','dec_statement','update_expression'):
                effect = 'write'
            elif container_node.type in ('unary_expression','address_of_expression'):
                effect = 'unknown'
            else:
                effect = 'read'
        elif parent.type == 'argument_list':
            effect = 'unknown'
        else:
            return
        if target:
            if g.ids[target]['kind'] == 'state':
                g.ref(at,caller,target,effect,'[]' if effect!='unknown' else 'argument')
            elif g.ids[target]['kind'] == 'function':
                g.add('references',at,**{'from':caller},to=target)
        elif data.get('chain'):
            g.anchor(at,'access',caller,effect=effect,**data,boundary=dict(summary='External access'))

    for n in walk(body):
        at = g.loc(file,n.start_byte,n.end_byte)
        if n.type in ('variable_declarator','resource','short_var_declaration','var_spec','const_spec'):
            bind(n)
        elif n.type in ('assignment_expression','assignment_statement'):
            name = single(field(n,'left'))
            if name and name.type == 'identifier':
                locals[text(name)].append((body,n.end_byte,None))
        elif n.type in calls:
            invoke(n,at)
        elif n.type in selectors or n.type == 'identifier':
            access(n,at)
