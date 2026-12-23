"""Syntactic package binding for Java and Go. No class path, build or module download."""
from collections import Counter, defaultdict
import json
from posixpath import basename, dirname
import re
from syntax import field, first, walk, text, comment
from package_flow import Transfers, registry, interface_method, method_owner
from package_fields import JAVA_VALUES, FieldIndex, FieldUses, indexed_chain, outer, update
from package_go import STANDARD, Selection, builtin
from package_go_files import FileSlots
from package_go_generics import target as instantiated
from package_go_readers import reader_consumers
from package_java import LANG_TYPES, deferred_result, factory_origin, inherited_names, java_imports
from package_java_constructors import construct
from package_java_guards import BooleanWindows
from package_java_handoffs import ReaderHandoffs
from package_java_iteration import Iteration
from package_java_links import JavaScope
from package_java_overloads import Declarations, parameter_type
from package_java_paths import project_paths
from package_java_tasks import submitted
from package_types import COLLECTIONS, Origin, collection_effect, java_owner, modifiers, qualified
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


def expressions(n):
    if n and n.type == 'expression_list':
        return [c for c in n.named_children if 'comment' not in c.type]
    return [n]


def receiver(n):
    if n.type == 'method_invocation':
        return field(n,'object'),text(field(n,'name'))
    func = field(n,'function')
    if func.type == 'selector_expression':
        return field(func,'operand'),text(field(func,'field'))
    return None,text(func)


def java_type(n,imports):
    name = text(n)
    if name in LANG_TYPES:
        return 'java.lang.' + name
    return imports.get(name,name)


def function_header(n,imports):
    params = field(n,'parameters').named_children
    if n.type in ('method_declaration', 'constructor_declaration') and not field(n, 'receiver'):
        prefix = 'static ' if 'static' in modifiers(n) else ''
        args = ','.join(java_type(parameter_type(p),imports) + ('...' if p.type == 'spread_parameter' else '')
                        for p in params if 'comment' not in p.type)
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
    directories, exported_go = defaultdict(dict), defaultdict(dict)
    package_types, package_dirs = defaultdict(Counter), defaultdict(set)
    if java:
        fields.package_types = package_types
        fields.type_imports = {}
        fields.handoffs = ReaderHandoffs()
        fields.hidden.update(inherited_names(roots))
        for root in roots.values():
            pkg = first(root, 'package_declaration')
            package = text(pkg.named_children[-1]) if pkg else ''
            package_types[package].update(text(field(n, 'name')) for n in root.named_children
                                          if n.type.endswith('_declaration') and field(n, 'name'))
    for file,root in roots.items():
        pkg = first(root,'package_declaration','package_clause')
        package = text(pkg.named_children[-1]) if pkg else ''
        if not java:
            package_dirs[package].add(dirname(file))
        imports, wildcards, declarations, anonymous = {}, [], [], {}
        for n in walk(root):
            if not java and n.type in ('assignment_statement', 'range_clause', 'receive_statement', 'unary_expression'):
                fields.go.observe_alias_write((dirname(file), package), n)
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
                    if not java and name in imports:
                        fields.go.once.ambiguous.add((id(imports), name))
                    imports[name] = module
                preamble = text(n.parent.prev_named_sibling) if not java and n.parent.prev_named_sibling and \
                    n.parent.prev_named_sibling.type == 'comment' else ''
                g.anchor(where,'import',None,module=module,name=name,preamble=preamble)
                continue
            if n.type in ('method_declaration','function_declaration','constructor_declaration') and field(n,'body'):
                category = 'function'
            elif java and n.type == 'variable_declarator' and n.parent.type == 'field_declaration':
                category = 'state'
            elif not java and n.type in ('const_spec', 'var_spec') and (n.parent.parent.type == 'source_file' or
                    n.parent.type == 'var_spec_list' and n.parent.parent.parent.type == 'source_file'):
                category = 'state' if n.type == 'var_spec' else 'value'
                for identifier in n.children_by_field_name('name'):
                    name = text(identifier)
                    if not name or name == '_':
                        continue
                    at = g.loc(file,identifier.start_byte,n.end_byte)
                    declarations.append((n,at,package,package+'.'+name,name,category,name[0].isupper(),None,True))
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
                if cls.type == 'object_creation_expression':
                    # An anonymous body is a distinct class, even when its
                    # method happens to share an enclosing member's spelling.
                    number = anonymous.setdefault(cls, len(anonymous)+1)
                    container = file + '#<anonymous>@' + str(number)
                if category == 'state' and 'static' not in flags:
                    continue
                if n.type == 'constructor_declaration':
                    name = (java_owner(cls) or name) + '.<init>'
            owner = method_owner(n)[1] if not java else None
            key = container + '.' + (owner + '.' if owner else '') + name
            exported = 'private' not in flags and n.type != 'constructor_declaration' if java else name[0].isupper()
            if java and cls in anonymous:
                exported = False
            signature = function_header(n,imports) if category == 'function' else None
            declarations.append((n,where,container,key,name,category,exported and not owner,signature,
                                 'static' in flags if java else not owner))
            containers[container].add(file)
        if java:
            fields.type_imports[file] = java_imports(imports, wildcards, package_types[package])
        units.append((file,package,imports,wildcards,declarations))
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
                if kind == 'function':
                    fields.results[target] = n, (dirname(file), container), imports
                if not java:
                    package_key = (dirname(file), container)
                    directories[package_key].setdefault(key, []).append((target, static))
                    if exported:
                        exported_go[package_key].setdefault(key, []).append((target, static))
                    if kind in ('state', 'value'):
                        fields.globals[target] = n, package_key, imports
                    elif owner := method_owner(n)[1]:
                        fields.go.methods[*package_key, owner][name].append(Selection(target))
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
                    if n.parent.parent in anonymous:
                        fields.anonymous[n.parent.parent][name].append(target)
                    params = field(n, 'parameters')
                    arities[target] = None if first(params, 'spread_parameter') else sum(
                        'comment' not in p.type for p in params.named_children)
    if java:
        fields.conditions = BooleanWindows(fields.results)
        fields.declarations = Declarations(fields.results, fields.types)
        fields.iteration = Iteration(fields.declarations)
    else:
        fields.go.files = FileSlots(fields)
    fields.seal(g)
    import_sites = defaultdict(list)
    for anchor in g.data['anchors']:
        if anchor['kind'] == 'import-anchor':
            import_sites[anchor['file']].append(anchor)
    # A package name by itself does not identify its source directory.
    # Retain only the existing simple source-root convention and require a
    # unique matching directory. Longer import paths need a module resolver.
    local = {}
    for name, dirs in package_dirs.items():
        matches = [d for d in dirs if basename(d) == name]
        if len(matches) == 1 and name not in STANDARD:
            local[name] = matches[0]
    for file,package,imports,wildcards,declarations in units:
        bindings = definitions if java else directories[dirname(file), package]
        imported = {} if java else {alias: exported_go[local[module], module] for alias, module in imports.items()
                                    if module in local and local[module] != dirname(file)}
        for a in import_sites[file]:
            module = a['module']
            for target in sorted(containers.get(module,containers.get(module.rpartition('.')[0],set()))):
                if not java and dirname(target) != local.get(module):
                    continue
                if target != file:
                    site = {key:a[key] for key in ('file','line','column','end')}
                    g.add('imports',site,target=target,names=[a['name']])
        for n,where,container,key,name,kind,*_ in declarations:
            entry = initializers.get(n)
            if not java and kind == 'state':
                registry(g, file, n, container, bindings, string)
            if kind == 'function':
                caller = next((key for key,static in bindings[key] if g.ids[key]['file']==file and
                               g.ids[key]['line']==where['line'] and g.ids[key]['column']==where['column']),None)
                if caller:
                    entry = Scope(n, caller, java)
            if entry:
                pending = [entry]
                for scope in pending:
                    pending.extend(scope.children(g, file))
                    inspect(g, file, scope, container, imports, wildcards, bindings, arities, fields, imported)
    if java:
        fields.handoffs.seal(g, definitions)
        fields.iteration.seal(g)
        project_paths(g, fields)
    else:
        fields.go.channels.seal(g, fields.go.once)
        reader_consumers(g, fields.go.branches)
        fields.go.files.seal(g)
        fields.go.state.seal()


def inspect(g, file, scope, container, imports, wildcards, definitions, arities, fields, imported):
    java, body, caller = scope.java, scope.body, scope.caller
    binding_at = scope.lookup

    def local(name,node):
        row = binding_at(name,node)
        return (True,row.shape or dict(local=True)) if row else (False,None)

    def canonical(name):
        root,dot,tail = name.partition('.')
        if java and not dot and (container+'.'+root in definitions or container+'.'+root in fields.declarations.incomplete):
            return container+'.'+root
        if root in imports:
            return imports[root]+dot+tail
        # A source type in the compilation unit's package takes precedence
        # over a wildcard, even when the desired member does not exist.
        if java and dot and root in fields.package_types[uses.java_scope.package]:
            return qualified(uses.java_scope.package, name)
        if java and len(wildcards)==1 and root[:1].isupper():
            return wildcards[0]+'.'+name
        if not dot:
            return container+'.'+root
        if java:
            same_package = container.rpartition('.')[0]+'.'+name
            if same_package in definitions:
                return same_package
        return name

    def lookup(name):
        # A Go selector uses its import's directory even when package names coincide.
        table = imported.get(name.partition('.')[0], {}) if not java and '.' in name else definitions
        key = canonical(name)
        if java:
            owner = key.rpartition('.')[0]
            namespace, _, simple = owner.rpartition('.')
            if key in fields.declarations.incomplete or fields.package_types.get(namespace, {}).get(simple, 0) > 1 \
                    or owner in fields.types and not uses.java_scope.known(owner):
                return ()
            if '.' in name and (name.partition('.')[0] in uses.hidden or
                                uses.java_scope.package and not namespace):
                return ()  # Hidden types and inaccessible unnamed-package declarations.
        matches = table.get(key, ())
        if java and matches and key == imports.get(name) and uses.java_scope.shadows_import(name, definitions):
            # Fields and methods have separate namespaces in Java.
            return [(target, static) for target, static in matches if target not in fields.declarations.functions]
        return matches

    def raw_binding(name):
        matches = lookup(name)
        if len(matches)==1:
            target,static = matches[0]
            return dict(target=target,static=static)

    uses = FieldUses(g, fields, file, scope, container, imports, raw_binding)
    if java:
        uses.java_scope = JavaScope(uses, scope, fields, container)
    scope.parameters(imports, uses)
    if not java:
        uses.go.branches.register(uses, scope)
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
        matches = lookup(name)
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
            names = expressions(field(n,'left'))
            values = expressions(field(n,'right'))
        else:
            names = n.children_by_field_name('name')
            values = expressions(field(n,'value'))
        if not java:
            values = uses.go.files.align(uses, names, values)
        block = n.parent
        while block != body and block.type not in ('block','try_with_resources_statement','if_statement','for_statement',
                'type_switch_statement', 'expression_switch_statement', 'communication_case', 'type_case',
                'expression_case', 'default_case'):
            block = block.parent
        for i,key in enumerate(names):
            val = values[i] if i < len(values) else None
            value = shape(val) if val else None
            method = interface_method(n.parent, imports) if java else None
            receiver_alias = bool(uses.receiver(val))
            source = flow.value(val)
            origin = uses.alias(val)
            anonymous = uses.anonymous_object(val)
            if not java:
                uses.go.state.declare(uses, block, text(key), n, val)
                uses.go.local_declaration(uses, block, text(key), n, val)
            scope.bind(text(key), Binding(block, n.end_byte, value, source, method, receiver_alias, origin, anonymous,
                                          flow.alternatives(val)))

    def declared_method(n, obj, method):
        # A receiver declaration is a candidate, not a static invocation.
        if not java and obj:
            selected = uses.selection(obj, method)
            member = selected[0] if selected else uses.go.local_member(uses, obj, method)
            if member and g.ids[member]['kind'] == 'function':
                return member
        elif java:
            return uses.java_scope.candidate(n, obj, method, definitions, arities, lookup)

    def call_result(n, depth=0):
        if not java:
            generic = instantiated(uses, n)
            if generic in fields.results:
                result = fields.results[generic]
                return Origin(dict(result=generic), result, producer=(uses, n) if result[0] in COLLECTIONS else None)
            if generic or n.type == 'type_conversion_expression' or field(n, 'type_arguments'):
                return
        obj, method = receiver(n)
        static = flow.static_target(n, obj, method)
        target = static or declared_method(n, obj, method)
        if java and target in fields.factories:
            return factory_origin(uses, target, n, depth)
        if not java and (result := uses.go.files.result(uses, n, target)):
            return result
        if target in fields.results:
            result = fields.results[target]
            producer = (uses, n) if static and result[0] in COLLECTIONS else None
            return Origin(dict(result=target), result, producer=producer)

    uses.call_result = call_result

    def invoke(n,at):
        obj,method = receiver(n)
        declared = declared_method(n, obj, method)
        launch = not java and n.parent.type == 'go_statement'
        if launch and not declared:
            declared = flow.static_target(n, obj, method)
        if not java and method == 'Do' and not declared and uses.go.once.observe(uses, scope, n, obj, at):
            uses.go.channels.waits[caller] = uses
            return
        operation, fingerprint, scheduled = flow.invoke(n, at, obj, method, declared)
        if java and not declared and not fingerprint and submitted(uses, scope, n, obj, method, arities, at):
            return
        at = {**at, 'from':caller, **(dict(expressionHash=fingerprint) if fingerprint else {})}
        if launch:
            # Evaluation of arguments belongs to the caller, execution of
            # the outer invocation belongs to a separately scheduled task.
            uses.go.channels.launches.append((at, scheduled))
            return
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
            if effect and uses.collection(n, obj, Origin(dict(symbol=target), fields.shapes[target]), effect, method, True):
                return
            g.ref(at,caller,target,'unknown',method)
            return
        name = (text(obj)+'.' if obj else '') + method
        shadowed = obj and uses.bound_root(obj, n)
        items = lookup(name) if not shadowed and not receiver_info.get('local') else []
        # A declared static method may itself be named invoke. Name-only
        # reflection heuristics must not override an in-scope declaration.
        if java and not declared and (method in ('getMethod','getDeclaredMethod','getField','invoke','invokeExact','forName') and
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
        if len(items)==1 and items[0][1] and not (java and declared) and g.ids[items[0][0]]['kind']=='function':
            dest = items[0][0]
            param_count = sum('comment' not in arg.type for arg in field(n,'arguments').named_children)
            if java and arities[dest] != param_count:
                g.problem(at,'Unmatched method signature '+canonical(name))
            else:
                g.ref(at,caller,dest,'call')
                if not java:
                    return dest
        elif java and declared and fingerprint and not operation and \
                (proof := fields.conditions.proof(g, caller, declared, n)):
            g.problem({**at, 'proof': proof}, 'Conditional method dispatch ' + method, 'dynamic-dispatch')
        elif items:
            g.problem(at,'Overloaded or virtual call '+canonical(name),'dynamic-dispatch')
        elif receiver_info.get('module') and not (java and declared):
            g.anchor(at,'call',caller,**shape(n),boundary=dict(summary='External method '+method))
        elif obj or not java and field(n,'function').type != 'identifier':
            if not java or not fields.iteration.pending(scope, n, at, method):
                g.problem(at,'Runtime method receiver '+method,'dynamic-dispatch')
        elif java or method not in ('len','cap','make','new','append','copy','panic','recover','print','println',
                                    'clear','close','delete'):
            g.problem(at,'Unknown callable '+method,'dynamic-dispatch')
        elif not java and builtin(uses, method, n):
            return False  # A built-in has no user-defined body to inspect.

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
        base = outer(n)
        # A field's own name is normally a shadowing root in Java. Only
        # bypass that check for the exact static declaration, never an alias.
        rank = None
        if java and data.get('static') and not binding_at(text(n).partition('.')[0], n) and (
                n.type == 'identifier' and (target, True) in definitions.get(container+'.'+text(n), ()) or
                n.type == 'field_access' and not uses.bound_root(n, n)):
            rank = fields.static_rank.get(target)
        if rank == 0:
            contract = dict(basis='field', role='receiver')
            _, site, op = update(base)
            if op:
                loc = g.loc(file, site.start_byte, site.end_byte)
                if op != '=':
                    loc['previous'] = g.loc(file, base.start_byte, base.end_byte)
                g.ref({**loc,'contract':contract},caller,target,'write',op)
            elif site.type in JAVA_VALUES:
                g.ref({**at,'contract':contract},caller,target,'read','.')
            return
        if parent.type in selectors or parent.type in calls or parent.type in ('class_literal','variable_declarator','resource'):
            return
        if parent.type == 'expression_list' and parent.parent.type=='short_var_declaration':
            return
        operand, depth = indexed_chain(base)
        if depth:
            if uses.bound_root(n, n) and rank is None:
                return  # A local alias or copied array cannot confer a static package access.
            _, container_node, op = update(operand)
            if depth > 1:
                # Reading the outer container does not prove ownership of
                # its selected element. Keep the deeper write independently open.
                effect = 'read'
                shape = fields.shapes.get(target, ())
                layers = ('slice', 'array', 'pointer_array', 'map')
                valid = rank is not None and rank >= depth if java else \
                    len(shape) >= depth and all(category in layers for category in shape[:depth])
                if op and valid:
                    uses.send(operand, Origin(dict(symbol=target), shape), 'write', '[]'+op, False,
                              container_node, previous=operand if op != '=' else None,
                              contract=dict(basis='index', role='receiver'))
            elif op:
                effect = 'write'
                if op != '=':
                    at = g.loc(file,container_node.start_byte,container_node.end_byte)
                    at['previous'] = g.loc(file,operand.start_byte,operand.end_byte)
            elif container_node.type in ('unary_expression','address_of_expression'):
                effect = 'unknown'
            else:
                effect = 'read'
        elif parent.type == 'argument_list':
            if java and n in uses.operation_args:
                return
            effect = 'unknown'
        else:
            return
        if target:
            if g.ids[target]['kind'] == 'state':
                if depth and effect != 'unknown':
                    at = {**at, 'contract': dict(basis='index', role='receiver')}
                g.ref(at,caller,target,effect,'[]' if effect!='unknown' else 'argument')
            elif g.ids[target]['kind'] == 'function':
                g.add('references',at,**{'from':caller},to=target)
        elif data.get('chain'):
            g.anchor(at,'access',caller,effect=effect,**data,boundary=dict(summary='External access'))

    if scope.fn.type == 'lambda_expression' and body.type != 'block':
        flow.send(g.loc(file, body.start_byte, body.end_byte), 'result', flow.value(body))
    for n in scope.nodes():
        at = g.loc(file,n.start_byte,n.end_byte)
        if java:
            if n.type in ('explicit_constructor_invocation', 'object_creation_expression'):
                construct(scope, n, flow)
            fields.iteration.observe(scope, n)
            if n.type == 'return_statement':
                deferred_result(uses, n)
        if not java:
            if n.type in ('assignment_statement', 'keyed_element', 'unary_expression', 'range_clause',
                          'receive_statement', 'return_statement'):
                uses.go.files.observe(uses, n, at)
            if n.type in ('type_spec', 'type_alias'):
                uses.hidden.add(text(field(n, 'name')))
            elif n.type in ('send_statement', 'unary_expression', 'range_clause', 'return_statement',
                             'receive_statement', 'assignment_statement', 'select_statement',
                             'call_expression', 'go_statement'):
                uses.go.channels.observe(uses, n, at, builtin)
        if n.type in ('variable_declarator','resource','short_var_declaration','var_spec','const_spec') or n.type in LOCAL_TYPES:
            bind(n)
        elif n.type in SHADOWS:
            scope.shadow(n)
        elif not java and n.type == 'keyed_element':
            flow.struct_callback(n, at)
        elif n.type in ('assignment_expression','assignment_statement'):
            flow.assignment(n,at)
            names = expressions(field(n, 'left'))
            values = expressions(field(n, 'right')) if text(field(n, 'operator')) == '=' else []
            if not java:
                values = uses.go.files.align(uses, names, values)
            for i, name in enumerate(names):
                if not java and name.type == 'selector_expression':
                    uses.substitute(name, n)
                if name.type != 'identifier':
                    continue
                row = binding_at(text(name), n)
                if row:
                    val = values[i] if i < len(values) else None
                    scope.replace(text(name), n, row, Binding(row.block, n.end_byte, value=flow.assigned(val),
                                  method=row.method, receiver_alias=bool(uses.receiver(val)), origin=uses.alias(val),
                                  anonymous=uses.anonymous_object(val), alternatives=flow.alternatives(val)))
        elif not java and n.type in ('call_expression', 'type_conversion_expression') and flow.generic_call(n, at):
            continue
        elif n.type == 'type_conversion_expression' and not java:
            flow.indexed_conversion(n,at)
        elif java and n.type == 'return_statement' and caller in fields.iteration.returns:
            fields.iteration.returned(scope, n, at, flow)
        elif not java and n.type == 'return_statement' and (projection := uses.go.files.return_projection(uses, n)):
            value, site = projection
            flow.send(site, 'result', value, singleReturn=True)
        elif n.type == 'return_statement' and n.named_child_count == 1:
            expression = n.named_children[0]
            value = flow.value(expression)
            proof = {}
            if value and (value.get('owner') == caller and value.get('stable') or value.get('result')):
                parent = n.parent
                if (parent == body or parent.type == 'statement_list' and parent.parent == body) and \
                        [c for c in parent.named_children if 'comment' not in c.type] == [n]:
                    if value.get('result'):
                        returned = uses.operand(expression)
                        site = returned and returned.value == value and uses.producer_site(returned)
                        if site:
                            at, proof = site['producerSite'], {'singleReturn': True}
                    else:
                        proof['singleReturn'] = True
            flow.send(at,'result',value,**proof)
        elif n.type == 'return_statement' and not n.named_child_count and len(scope.results) == 1:
            row = binding_at(scope.results[0], n)
            if row and row.block == body:
                flow.send(at, 'result', row.value)
        elif n.type in calls:
            target = invoke(n,at)
            # A subscript on a returned collection is an operation on the
            # supplied value, independent of the call that produced it.
            if indexed_chain(outer(n))[1] and (returned := uses.operand(n)) and returned.value.get('result'):
                uses.access(n)
            if not java and target is not False:
                uses.go.state.calls[caller].append((n, target))
        elif n.type in selectors or n.type == 'identifier':
            if not java and uses.go.state.access(uses, n, at):
                continue  # A scalar copy cannot also escape the package slot.
            uses.access(n)
            access(n,at)
