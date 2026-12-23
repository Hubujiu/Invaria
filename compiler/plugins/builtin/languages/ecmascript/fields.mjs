import { hash, position } from '../../../../core/util.mjs'
import { containerType, containerOperation, operationsFor, resultUse } from './collections.mjs'
import { projectedWrites, selections } from './projections.mjs'
import { privateRebindings } from './rebindings.mjs'
import { methodBindings } from './method-bindings.mjs'

export const privateName = name=>'private:'+name.text.slice(1)
const wellKnown = new Set(['asyncDispose','asyncIterator','dispose','hasInstance','isConcatSpreadable',
  'iterator','match','matchAll','replace','search','species','split','toPrimitive','toStringTag','unscopables'])

// A slot describes one lexical instance declaration, never a particular
// runtime object. Only an ECMAScript private name has a non-overridable brand.
// TS private/readonly and a class name on a public property do not suffice.
export function instanceFields(ts,source,ast,classes,location,reassigned,ids,shape) {
  const {unwrap,outer,fn,constant,member,symbol,write} = ast
  const K = ts.SyntaxKind
  const select = selections(ts,ast)
  const declarations = new Map(), scopes = new Map(), slots = [], rows = []
  const initialized = new Set(), initializers = new Map(), invoked = new WeakSet(), addresses = new WeakSet()
  const decorated = n=>!!ts.getDecorators(n)?.length
  const unavailable = n=>decorated(n) || n.modifiers?.some(m=>
    [K.StaticKeyword,K.DeclareKeyword,K.AbstractKeyword,K.AccessorKeyword].includes(m.kind))
  const visible = n=>ts.isIdentifier(n) && !n.text.includes('#')
  function ownerOf(node) {
    let name = node.name
    if (ts.isClassExpression(node)) {
      const variable = node.parent
      if (!constant(variable) || !ts.isIdentifier(variable.name) || reassigned.has(symbol(variable.name))) return
      name = variable.name
    }
    if (!name || !visible(name)) return
    const names = [name.text]
    for (let p=node.parent;p && p!==source;p=p.parent) {
      if (ts.isModuleDeclaration(p) || ts.isClassLike(p) || fn(p)) {
        if (!p.name || !visible(p.name)) return
        names.unshift(p.name.text)
      }
    }
    return names.join('.')
  }
  function key(name) {
    if (ts.isComputedPropertyName(name)) {
      name = unwrap(name.expression)
      if (!ts.isStringLiteralLike(name)) return
    }
    if (ts.isPrivateIdentifier(name)) return privateName(name)
    if (ts.isIdentifier(name)) return name.text
    if (ts.isStringLiteralLike(name) && ts.isIdentifierText(name.text,ts.ScriptTarget.Latest)) return name.text
  }
  function fieldName(n) {
    if (ts.isPropertyAccessExpression(n)) return key(n.name)
    const arg = unwrap(n.argumentExpression)
    if (ts.isStringLiteralLike(arg)) return key(arg)
  }
  const collections = new Set(['Array','Set','Map','WeakSet','WeakMap'])
  function category(decl,value) {
    const type = decl.type
    if (value) {
      const n = unwrap(value)
      if (ts.isArrayLiteralExpression(n)) return 'collection'
      if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && collections.has(n.expression.text) &&
          !ast.globals.has(n.expression.text) && !symbol(n.expression)?.declarations?.length) return 'collection'
    }
    if (type && (ts.isArrayTypeNode(type) || ts.isTupleTypeNode(type))) return 'collection'
    if (type && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
      const name = type.typeName, defs = symbol(name)?.declarations
      if (!defs?.length && collections.has(name.text)) return 'collection'
      const d = defs?.length===1 && defs[0]
      if (d && ts.isImportSpecifier(d) && (d.propertyName ?? d.name).text==='FileHandle' &&
          d.parent.parent.parent.moduleSpecifier?.text==='node:fs/promises') return 'file'
    }
    return 'value'
  }
  // A literal can hold several independent collections. Keep the lexical
  // owner, use the full path for identity, and locate each leaf at the
  // property which actually creates it. A wrapper is not a native receiver.
  function children(parent,value,depth=0) {
    if (!ts.isObjectLiteralExpression(value) || depth>=12) return
    const properties = new Map()
    for (const p of value.properties) {
      if (!p.name) return
      const name = select.key(p.name)
      if (!name || name==='__proto__') return
      properties.set(name,properties.has(name) ? null : p)
    }
    for (const [member,decl] of properties) {
      if (!decl || !ts.isPropertyAssignment(decl) || !ts.isIdentifierText(member,ts.ScriptTarget.Latest)) continue
      const initial = unwrap(decl.initializer), protocol = containerType(ts,ast,initial)
      if (!protocol) continue
      const name = parent.data.name+'.'+member, id = source.fileName+'#'+name
      if (ids.has(id)) continue
      const slot = {owner:parent.data.slot.owner,member,kind:'collection'}
      const data = {...location(decl),id,name,kind:'state',slot}
      const child = {id,data,protocol,decl,parent}
      if (protocol==='Object') {
        children(child,initial,depth+1)
        if (!child.children) continue
      }
      ids.add(id)
      parent.children ??= new Map()
      parent.children.set(member,child)
      scopes.set(decl,{id,kind:slot.kind,parent:parent.id})
      slots.push(data)
      initializers.set(decl,{slot:child,initial})
    }
  }
  // A straight-line allocation after super() is a possible instance slot.
  // An external base can still intercept the assignment or return a proxy.
  // Keep that distinction visible and exclude conflicting local descriptors.
  function allocation(node,name,value) {
    if (!collections.has(containerType(ts,ast,value))) return
    const inputs = [], seen = new Set()
    for (let cls=node;cls;) {
      if (seen.has(cls) || seen.size>=32) return
      seen.add(cls)
      inputs.push(cls)
      const base = cls.heritageClauses?.find(c=>c.token===K.ExtendsKeyword)?.types[0]?.expression
      if (!base) break
      const target = unwrap(base)
      if (!ts.isIdentifier(target)) return
      cls = localClass(target)
      if (!cls) {
        const provider = shape(target)
        if (!provider.module || provider.dynamic || provider.chain.length) return
        inputs.push(provider.target ?? 'import:'+provider.module+'#'+provider.imported)
        break
      }
      for (const m of cls.members) {
        if (ts.isConstructorDeclaration(m) && m.body && changesInstance(m.body)) return
        if (m.name && !m.modifiers?.some(t=>t.kind===K.StaticKeyword) &&
            (ts.isComputedPropertyName(m.name) || key(m.name)===name)) return
      }
    }
    return inputs
  }
  function describe(node,owner) {
    if (decorated(node) || node.flags & ts.NodeFlags.Ambient) return
    const candidates = new Map()
    const add = (name,decl)=>{
      if (name) candidates.set(name,candidates.has(name) ? null : decl)
    }
    let dynamic = false
    for (const m of node.members) {
      if (!m.name) continue
      const name = key(m.name)
      if (!name && ts.isComputedPropertyName(m.name)) dynamic = true
      // Accessors, methods, decorated properties and duplicate declarations
      // block the name, including subsequent constructor inference.
      add(name,ts.isPropertyDeclaration(m) && !unavailable(m) && !ts.isComputedPropertyName(m.name) ?
        {decl:m,initial:m.initializer} : null)
    }
    const constructors = node.members.filter(m=>ts.isConstructorDeclaration(m) && m.body)
    const ctor = constructors.length===1 && constructors[0]
    if (ctor && !decorated(ctor)) {
      for (const p of ctor.parameters) if (ts.isParameterPropertyDeclaration(p,ctor) && ts.isIdentifier(p.name))
        add(p.name.text,unavailable(p) ? null : {decl:p,initial:p.initializer,parameter:true})
      const derived = node.heritageClauses?.some(h=>h.token===K.ExtendsKeyword)
      const inferAllocation = derived && !changesInstance(ctor.body)
      const firstWrites = new Map()
      function record(n) {
        if (fn(n) || ts.isClassLike(n)) return
        if (member(n) && unwrap(n.expression).kind===K.ThisKeyword && ts.isAssignmentTarget(outer(n))) {
          const name = fieldName(n)
          if (name && !firstWrites.has(name)) firstWrites.set(name,n)
        }
        ts.forEachChild(n,record)
      }
      record(ctor.body)
      let initializedBase = false
      for (const statement of ctor.body.statements) {
        // Only unconditional assignments in the straight-line prefix can
        // introduce a slot. Never suppress a later conditional update.
        if (ts.isVariableStatement(statement) || ts.isEmptyStatement(statement)) continue
        if (!ts.isExpressionStatement(statement)) break
        const assign = unwrap(statement.expression)
        if (ts.isCallExpression(assign) && assign.expression.kind===K.SuperKeyword) {
          if (initializedBase) break
          initializedBase = true
          continue
        }
        if (!ts.isBinaryExpression(assign) || assign.operatorToken.kind!==K.EqualsToken) continue
        const left = unwrap(assign.left)
        if (!member(left) || unwrap(left.expression).kind!==K.ThisKeyword) continue
        const name = fieldName(left)
        if (!name || firstWrites.get(name)!==left) continue
        if (!candidates.has(name) && !name.startsWith('private:')) {
          if (!derived) add(name,{decl:assign})
          else if (initializedBase && inferAllocation) {
            const lineage = allocation(node,name,assign.right)
            if (lineage) add(name,{decl:assign,lineage})
          }
        }
        const item = candidates.get(name)
        if (!item || item.initial || item.parameter) continue
        item.initial = assign.right
        item.assignment = assign
      }
    }
    const fields = new Map()
    for (const [member,item] of candidates) {
      if (!item || member==='__proto__' || member==='constructor') continue
      const branded = member.startsWith('private:')
      if (dynamic && !branded) continue
      const name = owner+'.'+member, id = source.fileName+'#'+name
      if (ids.has(id)) continue
      const {decl,initial,assignment} = item
      const protocol = !item.parameter && containerType(ts,ast,initial)
      const kind = protocol ? 'collection' : category(decl,initial)
      const scope = {id,kind,...((assignment || item.parameter) && {ctor}),lineage:item.lineage}
      ids.add(id)
      scopes.set(decl,scope)
      if (assignment) {
        initialized.add(assignment)
        scopes.set(assignment,scope)
      }
      const data = {...location(decl),id,name,kind:'state',slot:{owner,member,kind}}
      if (item.lineage) data.slot.provisional = true
      const slot = {id,branded,data,protocol,decl}
      slots.push(data)
      fields.set(member,slot)
      if (initial && !item.parameter) {
        initializers.set(assignment ?? decl,{slot,initial:unwrap(initial)})
        if (protocol==='Object') children(slot,unwrap(initial))
      }
    }
    if (fields.size) declarations.set(node,fields)
  }
  const owners = new Map()
  for (const node of classes) {
    const owner = ownerOf(node)
    if (owner) owners.set(owner,owners.has(owner)?null:node)
  }
  const unique = new Set([...owners.values()].filter(Boolean))
  for (const [owner,node] of owners) if (node) describe(node,owner)

  function context(n,includeStatic=false) {
    let child
    for (let p=n;p.parent;child=p,p=p.parent) {
      if (ts.isDecorator(p) || ts.isComputedPropertyName(p)) return
      if (ts.isClassLike(p.parent)) {
        if (!includeStatic && unavailable(p) || !fn(p) && !(ts.isPropertyDeclaration(p) && p.initializer===child) ||
            p.parameters?.[0]?.name.text==='this') return
        return p
      }
      if (fn(p) && !ts.isArrowFunction(p)) return
    }
  }
  function aliasOf(n) {
    if (!ts.isIdentifier(n)) return
    const ref = symbol(n), d = ref?.valueDeclaration
    if (ref?.declarations?.length===1 && d && constant(d) && d.end<=n.pos &&
        ts.isIdentifier(d.name) && !reassigned.has(ref)) return d.initializer
  }
  function receiver(node,depth=0,includeStatic=false) {
    if (!node || depth>12) return
    const n = unwrap(node)
    if (n.kind===K.ThisKeyword) return context(n,includeStatic)
    const owner = receiver(aliasOf(n),depth+1,includeStatic)
    if (owner && context(n,includeStatic)===owner) return owner
  }
  // A symbol key and a string key cannot shadow each other. This does
  // not resolve the symbol or make an instance method a static call.
  function symbolKey(name) {
    if (!ts.isComputedPropertyName(name) || ast.globals.has('Symbol') ||
        ast.writes.replaced('builtin:globalThis','Symbol')) return false
    const intrinsic=n=>ts.isIdentifier(n) && n.text==='Symbol' && !symbol(n)?.declarations?.length
    let expr=unwrap(name.expression)
    for (let i=0;i<12;i++) {
      const alias=aliasOf(expr)
      if (!alias) break
      expr=unwrap(alias)
    }
    const invoked=ts.isCallExpression(expr)
    const target=invoked ? unwrap(expr.expression) : expr
    if (invoked && intrinsic(target)) return true
    if (!member(target) || !intrinsic(unwrap(target.expression))) return false
    const key=fieldName(target)
    return (invoked ? key==='for' : wellKnown.has(key)) && !ast.writes.replaced('builtin:Symbol',key)
  }
  function field(n) {
    if (member(n)) {
      const owner = receiver(n.expression)
      if (owner) return declarations.get(owner.parent)?.get(fieldName(n))
    }
  }
  const resolved = new WeakMap()
  function lookup(node) {
    if (!node || resolved.has(node)) return resolved.get(node)
    const origin = select.source(node,field)
    let slot = origin?.direct
    if (slot) for (const name of origin.path) slot = slot?.children?.get(name)
    resolved.set(node,slot)
    return slot
  }

  // Invalidate a protocol or delegate when its field is replaced. A write
  // through an alias, descriptor or prototype can invalidate a single method.
  const changed = new Map(), methodWrites = new Map(), bindings = new Map()
  function record(table,target,key) {
    if (!table.has(target)) table.set(target,new Set())
    table.get(target).add(key==='__proto__' ? undefined : key)
  }
  function replace(target,key,bound=false) {
    if (!target) return
    record(changed,target,key)
    if (ts.isClassLike(target)) record(bound ? bindings : methodWrites,target,key)
  }
  function replaced(target,key,branded=false) {
    const keys = changed.get(target)
    // A computed property write or descriptor cannot overwrite a private
    // field. A literal string spelling its internal ID is not a private name.
    return keys?.has(key) || !branded && keys?.has(undefined)
  }
  function localClass(node,depth=0) {
    const n = unwrap(node)
    if (depth>12 || !ts.isIdentifier(n)) return
    const ref = symbol(n)
    if (reassigned.has(ref)) return
    const decl = ref?.declarations?.length===1 ? ref.declarations[0] : ast.singleClass(ref)
    if (!decl) return
    const candidate = constant(decl) && decl.initializer ? unwrap(decl.initializer) : decl
    if (candidate!==decl && ts.isIdentifier(candidate)) return localClass(candidate,depth+1)
    if (unique.has(candidate) && !decorated(candidate) && !(candidate.flags & ts.NodeFlags.Ambient))
      return candidate
  }
  const overwritten = new Map(), bindingInputs = new Map()
  const binds = methodBindings(ts,ast,{receiver,localClass,inputs:bindingInputs,
    overwritten:(cls,name)=>record(overwritten,cls,name)})
  ast.writes.each((node,name,assignment,object)=>{
    if (assignment && initialized.has(outer(assignment).parent)) return
    const n = unwrap(node), owner = receiver(n)
    if (owner) {
      if (assignment && ts.isPropertyAccessExpression(assignment) && ts.isPrivateIdentifier(assignment.name))
        name = privateName(assignment.name)
      else if (typeof name==='string' && name.startsWith('private:')) return
      // An assignment to a declared accessor invokes its setter. It does
      // not install an own data property over the class descriptor.
      if (!assignment || !name || !owner.parent.members.some(m=>
          (ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) &&
          !m.modifiers?.some(t=>t.kind===K.StaticKeyword) && key(m.name)===name))
        replace(owner.parent,name,!assignment && binds(owner,object))
    }
    if (member(n) && fieldName(n)==='prototype') replace(localClass(n.expression),name)
    replace(lookup(n),name)
  })
  const blocked = projectedWrites(ts,ast,{source:select.source,lookup,context,replace})
  const rebindings = privateRebindings(ts,ast,{declarations,initialized,scopes,context,lookup,changed})
  const delegates = new Map(), constructors = new Map(), shadows = new Map(), bases = new Map()
  function changesInstance(node) {
    if (fn(node) || ts.isClassLike(node)) return false
    if (ts.isReturnStatement(node)) return !!node.expression && unwrap(node.expression).kind!==K.ThisKeyword
    return ts.forEachChild(node,changesInstance)
  }
  // new Derived() can return an unrelated object. A base constructor may
  // also install an own property which shadows Derived.prototype's method.
  // Retain constructor dependencies even for an inherited default constructor.
  function construction(target) {
    const inputs = new Set(), lineage = new Set(), own = new Set()
    for (let cls=target;cls;) {
      if (lineage.has(cls) || lineage.size>=32) return
      lineage.add(cls)
      const ctors = cls.members.filter(m=>ts.isConstructorDeclaration(m) && m.body)
      if (ctors.length>1) return
      const [ctor] = ctors
      if (ctor) {
        if (decorated(ctor) || changesInstance(ctor.body)) return
        inputs.add(ctor)
      }
      for (const name of declarations.get(cls)?.keys() ?? []) own.add(name)
      for (const m of cls.members) if (ts.isPropertyDeclaration(m) && !unavailable(m)) {
        const name = key(m.name)
        if (!name && ts.isComputedPropertyName(m.name) && !symbolKey(m.name)) return
        if (name) own.add(name)
      }
      const base = cls.heritageClauses?.find(c=>c.token===K.ExtendsKeyword)?.types[0]?.expression
      if (!base) break
      const ctorName = unwrap(base)
      if (ts.isIdentifier(ctorName) && collections.has(ctorName.text) &&
          !ast.globals.has(ctorName.text) && !symbol(ctorName)?.declarations?.length) {
        if (ctorName.text==='Array') own.add('length')
        break
      }
      cls = localClass(base)
      if (!cls) {
        const provider = shape(base)
        if (!provider.targetFile || !provider.target || provider.dynamic || provider.chain.length) return
        inputs.add(provider.target)
      }
    }
    for (const cls of lineage) {
      for (const key of methodWrites.get(cls) ?? []) own.add(key)
      const bound = bindings.get(cls), altered = overwritten.get(cls)
      if (bound && cls!==target) for (const key of bound) own.add(key)
      if (bound && altered) for (const key of bound.has(undefined) ? altered : bound)
        if (altered.has(undefined) || altered.has(key)) own.add(key)
    }
    return {inputs,own,shadowed:name=>own.has(name) || own.has(undefined)}
  }
  function methods(target) {
    if (!unique.has(target) || decorated(target) || target.flags & ts.NodeFlags.Ambient) return
    if (delegates.has(target)) return delegates.get(target)
    const members = new Map()
    delegates.set(target,members)
    const instance = construction(target)
    // An importing subclass must also see a hidden method or a constructor
    // returning a different receiver, including when it declares no methods.
    shadows.set(target,instance?.own ?? new Set([undefined]))
    if (!instance) return members
    for (const m of target.members) {
      if (!m.name || m.modifiers?.some(t=>t.kind===K.StaticKeyword) || ast.overloads.erased.has(m)) continue
      const name = key(m.name)
      if (!name && ts.isComputedPropertyName(m.name) && !symbolKey(m.name)) { members.clear(); return members }
      if (!name || name.startsWith('private:')) continue
      members.set(name,!members.has(name) && ts.isMethodDeclaration(m) && m.body &&
        !unavailable(m) && !ast.overloads.invalid.has(m) && !m.parameters.some(decorated) &&
        !instance.shadowed(name) ? m : undefined)
    }
    if (instance.inputs.size) for (const m of members.values()) if (m) constructors.set(m,instance.inputs)
    const site = target.heritageClauses?.find(c=>c.token===K.ExtendsKeyword)?.types[0]?.expression
    if (site && !instance.shadowed(undefined)) {
      const base = localClass(site) ?? [...instance.inputs].find(input=>typeof input==='string')
      if (base) {
        const slots = [...(declarations.get(target)?.values() ?? [])].filter(s=>s.data.slot.provisional).map(s=>s.id)
        bases.set(target,{site,base,except:[...members.keys()].sort(),...(slots.length && {slots})})
      }
    }
    return members
  }
  for (const [site,{slot,initial}] of initializers) {
    const owner = slot.parent ?? (ts.isPropertyDeclaration(site) ? site.parent : context(site)?.parent)
    if (rebindings.invalid.has(slot) ||
        replaced(owner,slot.data.slot.member,slot.branded) && !rebindings.stable.has(slot)) continue
    // Nested initializers are indexed inside out, so check the path up to
    // the root even when the parent's protocol has not been assigned yet.
    if (slot.parent) {
      let valid = true
      for (let p=slot.parent;p;p=p.parent) if (replaced(p.parent,p.data.slot.member) || !p.parent && !p.initial)
        valid = false
      if (!valid) continue
    }
    slot.initial = initial
    if (slot.protocol) {
      slot.data.protocol = slot.protocol
      slot.data.operations = operationsFor(ast,slot.protocol,name=>replaced(slot,name))
    } else if (ts.isNewExpression(initial)) {
      slot.ctor = localClass(initial.expression)
      slot.delegate = methods(slot.ctor)
    }
  }
  function delegate(node) {
    const slot = lookup(node.expression), name = fieldName(node)
    if (!slot?.initial || !name || name.startsWith('private:') || replaced(slot,name) || blocked(slot,name,node)) return
    if (slot.delegate) {
      if (!slot.delegate.has(name) && bases.has(slot.ctor)) return {derived:slot.ctor,name}
      return {method:slot.delegate.get(name)}
    }
    if (!slot.protocol && ts.isNewExpression(slot.initial)) return {ctor:slot.initial.expression,name}
  }
  function collection(node) {
    const slot = lookup(node), item = slot?.data
    if (!item?.protocol || blocked(slot,undefined,node)) return
    if (item.operations.some(op=>blocked(slot,op.method,node)))
      return {...item,operations:item.operations.filter(op=>!blocked(slot,op.method,node))}
    return item
  }
  function emit(n,from,slot,operation,method) {
    const expression = n.getText(source).slice(0,360)
    rows.push({...location(n),from,kind:'receiver',value:{symbol:slot.id,declared:true},
      ...(method && {method,...resultUse(ts,ast,n,method)}),
      ...(operation ? {operation:{...operation,expression}} : {expressionHash:hash(expression)})})
  }
  function read(n,from,slot,direct) {
    emit(n,from,slot,{kind:'read',method:ts.isElementAccessExpression(unwrap(n))?'[]':'.',
      certainty:direct && slot.branded?'direct':'open'})
  }
  const aliases = new Map(), aliasNames = new Set(), roots = []
  // The same lexical slot may travel as an argument or a result. Its
  // declaration is an open origin, never a proof about the next receiver.
  function reference(node) {
    const slot = lookup(node)
    if (slot && !blocked(slot,undefined,node)) return {symbol:slot.id,declared:true}
  }
  function visit(n,from) {
    let alias, slot
    if (member(n)) slot = field(n)
    else if (ts.isIdentifier(n) && aliasNames.has(n.text) && !ts.isDeclarationName(n)) {
      alias = aliases.get(symbol(n))
      slot = alias?.slot
    }
    if (addresses.has(n)) {
      if (alias) alias.receiver = true
      return
    }
    if (!slot && (member(n) || ts.isIdentifier(n) && !ts.isDeclarationName(n) && !ts.isPartOfTypeNode(n))) {
      const selected = lookup(n)
      if (selected?.parent || selected?.children) slot = selected
    }
    if (!slot) return
    let node = outer(n)
    const d = node.parent
    const composite = slot.parent || slot.children
    if (slot.children && member(d) && d.expression===node && lookup(d)?.parent===slot) return
    if (!composite && constant(d) && d.initializer===node && ts.isIdentifier(d.name)) {
      const ref = symbol(d.name)
      if (ref?.declarations?.length===1 && !reassigned.has(ref)) {
        if (!alias) {
          alias = {slot,from,node}
          roots.push(alias)
        }
        aliases.set(ref,alias)
        aliasNames.add(d.name.text)
        return
      }
    }
    // Consume the whole receiver chain once. Looking up the object of an
    // unknown method is neither proof of a resource read nor of mutation.
    let nested = false
    while (member(node.parent) && node.parent.expression===node) {
      nested = true
      node = outer(node.parent)
    }
    const p = node.parent
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression!==node) {
      // Passing a container to a constructor helper can change its methods
      // without editing this field declaration or the eventual caller.
      const owner = context(node)
      if (owner && ts.isConstructorDeclaration(owner)) scopes.get(slot.decl).ctor = owner
    }
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression===node ||
        ts.isTaggedTemplateExpression(p) && p.tag===node) {
      if (alias) alias.receiver = true
      if (!invoked.has(p)) emit(p,from,slot,undefined,containerOperation(ts,ast,p,collection)?.method)
      return
    }
    if (alias) {
      if (!nested) { alias.used = true; return }
      alias.receiver = true
    }
    if (initialized.has(p) && p.left===node) return
    const action = write(node)
    if (composite) {
      if (blocked(slot,undefined,node)) return
      // Passing a wrapper or a collection reference, returning it and
      // extracting a method are all distinct from inspecting its contents.
      const protocol = slot.data.protocol
      if (!nested && !action) {
        if (['Map','Set','Array'].includes(protocol) &&
            (ts.isSpreadElement(p) || ts.isForOfStatement(p) && p.expression===node))
          emit(ts.isSpreadElement(p)?p:node,from,slot,{kind:'read',method:'iterate',certainty:'open'})
        return
      }
      if (nested && (slot.children || !protocol)) return
      if (nested && protocol!=='Array') {
        if (action || !['Map','Set'].includes(protocol) || fieldName(d)!=='size' ||
            replaced(slot,'size') || blocked(slot,'size',node) || ast.writes.replaced('prototype:'+protocol,'size')) return
      }
    }
    if (action) emit(action.site,from,slot,{kind:'write',method:action.method,
      ...(action.previous && {previous:{...location(node),expression:node.getText(source).slice(0,360)}}),
      certainty:slot.branded && !nested && action.method!=='delete'?'direct':'open'})
    else read(node,from,slot,!nested)
  }
  function finish() {
    for (const root of roots) if (root.used || !root.receiver) read(root.node,root.from,root.slot,true)
    return roots.length ? rows.sort(position) : rows
  }
  return {slots,scopes,visit,finish,reference,delegate,methods,constructors,shadows,bases,bindings,bindingInputs,collection,initializers,invoked,addresses,lookup,blocked,
    receiver:node=>receiver(node,0,true),localClass}
}
