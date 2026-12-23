"""Syntactic package binding for Java and Go. No class path, build or module download."""
from collections import Counter, defaultdict
import json
import re
from syntax import field, first, walk, text, comment
from package_flow import Transfers, registry, interface_method, method_owner
from package_fields import FieldIndex, FieldUses
from package_types import collection_effect, collection_imports, java_owner, modifiers, qualified
from package_scopes import Binding, LOCAL_TYPES, SHADOWS, Scope, initialized_closure

calls = ('method_invocation','call_expression')
selectors = ('selector_expression','field_access')
literals = ('interpreted_string_literal','string_literal','raw_string_literal')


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
    if n.type in ('method_declaration', 'constructor_declaration') and not field(n, 'receiver'):
        prefix = 'static ' if 'static' in modifiers(n) else ''
        args = ','.join(java_type(field(p,'type'),imports) for p in params if 'comment' not in p.type)
        raised = first(n,'throws')
        tail = ' throws ' + ','.join(java_type(t,imports) for t in raised.named_children) if raised else ''
        return prefix+'('+args+')'+java_type(field(n,'type'),imports)+tail
    result = text(field(n,'result'))
    args = ', '.join(text(p) for p in params if 'comment' not in p.type)
    return ('func('+args+') '+result).rstrip()


def analyze(g,roots,profile,options):
    java = profile == 'java'
    fields = FieldIndex(java)
    initializers = {}
    definitions, containers, arities = defaultdict(list), defaultdict(set), {}
    units = []
    package_types = defaultdict(set)
    if java:
        for root in roots.values():
            pkg = first(root, 'package_declaration')
            package = text(pkg.named_children[-1]) if pkg else ''
            package_types[package].update(text(field(n, 'name')) for n in root.named_children
                                          if n.type.endswith('_declaration') and field(n, 'name'))
    for file,root in roots.items():
        pkg = first(root,'package_declaration','package_clause')
        package = text(pkg.named_children[-1]) if pkg else ''
        imports, wildcards, declarations = {}, [], []
        for n in walk(root):
            if n.type in (('class_declaration',) if java else ('type_spec', 'type_alias')):
                fields.declare(file, package, n, imports)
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
            if n.type in ('method_declaration','function_declaration','constructor_declaration') and field(n,'body'):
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
            flags = modifiers(parent)
            if java:
                cls = parent.parent.parent
                container = qualified(package, java_owner(cls) or text(field(cls, 'name')))
                if category == 'state' and 'static' not in flags:
                    continue
                if n.type == 'constructor_declaration':
                    name = (java_owner(cls) or name) + '.<init>'
            owner = method_owner(n)[1] if not java else None
            key = container + '.' + (owner + '.' if owner else '') + name
            exported = 'private' not in flags and n.type != 'constructor_declaration' if java else name[0].isupper()
            signature = function_header(n,imports) if category == 'function' else None
            declarations.append((n,where,container,key,name,category,exported and not owner,signature,
                                 'static' in flags if java else not owner))
            containers[container].add(file)
        if java:
            collection_imports(imports, wildcards, package_types[package])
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
                if kind == 'state':
                    if java:
                        fields.static(target, n, container, imports)
                    literal = initialized_closure(g, file, n, target, java)
                    if literal:
                        initializers[n] = literal
                    method = interface_method(n.parent, imports) if java else None
                    typ = field(n, 'type')
                    if literal or method or not java and typ and typ.type == 'function_type':
                        fields.callables[target] = method
                if java and kind=='function':
                    arities[target] = sum('comment' not in p.type for p in field(n,'parameters').named_children)
    fields.seal(g)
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
            entry = initializers.get(n)
            if not java and kind == 'state':
                registry(g, file, n, container, definitions, string)
            if kind == 'function':
                caller = next((key for key,static in definitions[key] if g.ids[key]['file']==file and
                               g.ids[key]['line']==where['line'] and g.ids[key]['column']==where['column']),None)
                if caller:
                    entry = Scope(n, caller, java)
            if entry:
                pending = [entry]
                for scope in pending:
                    pending.extend(scope.children(g, file))
                    inspect(g, file, scope, container, imports, wildcards, definitions, arities, fields)


def inspect(g, file, scope, container, imports, wildcards, definitions, arities, fields):
    java, body, caller = scope.java, scope.body, scope.caller
    owner = scope.owner
    locals, binding_at = scope.locals, scope.lookup

    def local(name,node):
        row = binding_at(name,node)
        return (True,row.shape or dict(local=True)) if row else (False,None)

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

    def raw_binding(name):
        matches = definitions.get(canonical(name),())
        if len(matches)==1:
            target,static = matches[0]
            return dict(target=target,static=static)

    uses = FieldUses(g, fields, file, scope, container, imports)
    scope.parameters(imports, uses)
    flow = Transfers(g, scope, raw_binding, string, arities)

    def ref(n):
        if not n:
            return {}
        if uses.member(n):
            return dict(local=True)
        name = text(n)
        root,dot,tail = name.partition('.')
        bound,alias = local(root,n)
        if bound:
            return alias if not dot else dict(local=True)
        if dot and java and root in uses.names:
            return dict(local=True)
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
            if base.get('target') and collection_effect(fields.families.get(base['target']), method, n) == 'read':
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
        while block != body and block.type not in ('block','try_with_resources_statement','if_statement','for_statement',
                'type_switch_statement', 'expression_switch_statement', 'communication_case', 'type_case',
                'expression_case', 'default_case'):
            block = block.parent
        for i,key in enumerate(names):
            value = shape(val) if val and i == 0 else None
            method = interface_method(n.parent, imports) if java else None
            receiver_alias = not i and bool(uses.receiver(val))
            source = flow.value(val) if not i else None
            locals[text(key)].append(Binding(block, n.end_byte, value, source, method, receiver_alias))

    def invoke(n,at):
        obj,method = receiver(n)
        operation = flow.invoke(n,at,obj,method)
        at = {**at, 'from':caller}
        receiver_info = shape(obj) if obj else {}
        target = receiver_info.get('target')
        if target and g.ids[target]['kind']=='state':
            if operation:
                return
            if java and fields.callables.get(target) == method:
                g.problem(at, 'Call through a function-valued field', 'dynamic-dispatch')
                return
            # Only a direct, typed Java collection supports a static contract.
            # Results of calls and local aliases do not preserve this proof.
            effect = None
            if java and not receiver_info.get('chain') and not binding_at(text(obj).partition('.')[0], n):
                effect = collection_effect(fields.families.get(target), method, n)
            g.ref(at,caller,target,effect or 'unknown',method)
            return
        key = canonical((text(obj)+'.' if obj else '') + method)
        shadowed = obj and uses.bound_root(obj, n)
        items = definitions.get(key,[]) if not shadowed and not receiver_info.get('local') else []
        # An instance declaration is useful evidence for dynamic dispatch;
        # it cannot prove the effective implementation or a runtime call.
        member = None
        if owner and obj and uses.receiver(obj, True):
            member = container+'.'+owner+'.'+method
        elif java and (uses.receiver(obj) or not obj and not local(method,n)[0]):
            member = container+'.'+method
        if member and len(definitions.get(member,()))==1:
            ident,static = definitions[member][0]
            if not static and g.ids[ident]['kind']=='function':
                flow.send(at,'invoke',dict(symbol=ident,declared=True))
        # A declared static method may itself be named invoke. Name-only
        # reflection heuristics must not override an in-scope declaration.
        if java and (method in ('getMethod','getDeclaredMethod','getField','invoke','invokeExact','forName') and
                (receiver_info.get('className') or text(obj)=='Class' or not items and method.startswith('invoke'))):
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
        if len(items)==1 and items[0][1] and g.ids[items[0][0]]['kind']=='function':
            dest = items[0][0]
            param_count = sum('comment' not in arg.type for arg in field(n,'arguments').named_children)
            if java and arities[dest] != param_count:
                g.problem(at,'Unmatched method signature '+key)
            else:
                g.ref(at,caller,dest,'call')
        elif items:
            g.problem(at,'Overloaded or virtual call '+key,'dynamic-dispatch')
        elif receiver_info.get('module'):
            g.anchor(at,'call',caller,**shape(n),boundary=dict(summary='External method '+method))
        elif obj or not java and field(n,'function').type != 'identifier':
            g.problem(at,'Runtime method receiver '+method,'dynamic-dispatch')
        elif method not in ('len','cap','make','new','append','copy','panic','recover','print','println','clear','close') \
                and (java or method != 'delete'):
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
            if container_node.type in ('assignment_statement','assignment_expression','range_clause','receive_statement') \
                    and field(container_node,'left') == operand \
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

    if scope.fn.type == 'lambda_expression' and body.type != 'block':
        flow.send(g.loc(file, body.start_byte, body.end_byte), 'result', flow.value(body))
    for n in scope.nodes():
        at = g.loc(file,n.start_byte,n.end_byte)
        if n.type in ('variable_declarator','resource','short_var_declaration','var_spec','const_spec') or n.type in LOCAL_TYPES:
            bind(n)
        elif n.type in SHADOWS:
            scope.shadow(n)
        elif n.type in ('assignment_expression','assignment_statement'):
            flow.assignment(n,at)
            left = field(n,'left')
            names = left.named_children if left.type == 'expression_list' else (left,)
            for name in names:
                if name.type != 'identifier':
                    continue
                row = binding_at(text(name), n)
                if row:
                    alias = flow.assigned(n) if len(names) == 1 else None
                    direct = len(names) == 1 and text(field(n, 'operator')) == '='
                    receiver_alias = direct and bool(uses.receiver(field(n, 'right')))
                    locals[text(name)].append(Binding(row.block, n.end_byte, value=alias,
                                                      method=row.method, receiver_alias=receiver_alias))
        elif n.type == 'type_conversion_expression' and not java:
            flow.indexed_conversion(n,at)
        elif n.type == 'return_statement' and n.named_child_count == 1:
            flow.send(at,'result',flow.value(n.named_children[0]))
        elif n.type == 'return_statement' and not n.named_child_count and len(scope.results) == 1:
            row = binding_at(scope.results[0], n)
            if row and row.block == body:
                flow.send(at, 'result', row.value)
        elif n.type in calls:
            invoke(n,at)
        elif n.type in selectors or n.type == 'identifier':
            uses.access(n)
            access(n,at)
