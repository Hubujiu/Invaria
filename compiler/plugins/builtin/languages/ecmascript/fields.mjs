import { hash, position } from '../../../../core/util.mjs'

export const privateName = name=>'private:'+name.text.slice(1)

// A slot describes one lexical instance declaration, never a particular
// runtime object. Only an ECMAScript private name has a non-overridable brand.
// TS private/readonly and a class name on a public property do not suffice.
export function instanceFields(ts,source,ast,classes,location,reassigned,ids) {
  const {unwrap,outer,fn,constant,member,symbol,write} = ast
  const K = ts.SyntaxKind
  const declarations = new Map(), scopes = new Map(), slots = [], rows = []
  const initialized = new Set()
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
          !symbol(n.expression)?.declarations?.length) return 'collection'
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
      for (const statement of ctor.body.statements) {
        // Only unconditional assignments in the straight-line prefix can
        // introduce a slot. Never suppress a later conditional update.
        if (ts.isVariableStatement(statement) || ts.isEmptyStatement(statement)) continue
        if (!ts.isExpressionStatement(statement)) break
        const assign = unwrap(statement.expression)
        if (!ts.isBinaryExpression(assign) || assign.operatorToken.kind!==K.EqualsToken) continue
        const left = unwrap(assign.left)
        if (!member(left) || unwrap(left.expression).kind!==K.ThisKeyword) continue
        const name = fieldName(left)
        if (!name || firstWrites.get(name)!==left) continue
        if (!candidates.has(name) && !derived && !name.startsWith('private:')) add(name,{decl:assign})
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
      const {decl,initial,assignment} = item, kind = category(decl,initial)
      const scope = {id,kind,...((assignment || item.parameter) && {ctor})}
      ids.add(id)
      scopes.set(decl,scope)
      if (assignment) {
        initialized.add(assignment)
        scopes.set(assignment,scope)
      }
      slots.push({...location(decl),id,name,kind:'state',slot:{owner,member,kind}})
      fields.set(member,{id,branded})
    }
    if (fields.size) declarations.set(node,fields)
  }
  const owners = new Map()
  for (const node of classes) {
    const owner = ownerOf(node)
    if (owner) owners.set(owner,owners.has(owner)?null:node)
  }
  for (const [owner,node] of owners) if (node) describe(node,owner)

  function context(n) {
    let arrow = false
    for (let p=n;p.parent;p=p.parent) {
      if (ts.isDecorator(p) || ts.isComputedPropertyName(p)) return
      if (ts.isClassLike(p.parent)) {
        if (unavailable(p) || !fn(p) && !(arrow && ts.isPropertyDeclaration(p)) ||
            p.parameters?.[0]?.name.text==='this') return
        return p
      }
      if (ts.isArrowFunction(p)) arrow = true
      else if (fn(p)) return
    }
  }
  const receivers = new Map(), receiverNames = new Set()
  function receiver(node) {
    const n = unwrap(node)
    if (n.kind===K.ThisKeyword) return context(n)
    if (!ts.isIdentifier(n) || !receiverNames.has(n.text)) return
    const owner = receivers.get(symbol(n))
    if (owner && context(n)===owner) return owner
  }
  function emit(n,from,slot,operation) {
    const expression = n.getText(source).slice(0,360)
    rows.push({...location(n),from,kind:'receiver',value:{symbol:slot.id,declared:true},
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
    const n = unwrap(node)
    let slot
    if (member(n)) {
      const owner = receiver(n.expression)
      if (owner) slot = declarations.get(owner.parent)?.get(fieldName(n))
    } else if (ts.isIdentifier(n) && aliasNames.has(n.text)) slot = aliases.get(symbol(n))?.slot
    if (slot) return {symbol:slot.id,declared:true}
  }
  function visit(n,from) {
    let alias, slot
    if (constant(n) && n.initializer && ts.isIdentifier(n.name)) {
      const owner = receiver(n.initializer)
      if (!owner) return
      const ref = symbol(n.name)
      if (ref?.declarations?.length===1 && !reassigned.has(ref)) {
        receivers.set(ref,owner)
        receiverNames.add(n.name.text)
      }
      return
    }
    if (member(n)) {
      const owner = receiver(n.expression)
      if (owner) slot = declarations.get(owner.parent)?.get(fieldName(n))
    }
    else if (ts.isIdentifier(n) && aliasNames.has(n.text) && !ts.isDeclarationName(n)) {
      alias = aliases.get(symbol(n))
      slot = alias?.slot
    }
    if (!slot) return
    let node = outer(n)
    const d = node.parent
    if (constant(d) && d.initializer===node && ts.isIdentifier(d.name)) {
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
    if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression===node ||
        ts.isTaggedTemplateExpression(p) && p.tag===node) {
      if (alias) alias.receiver = true
      emit(p,from,slot)
      return
    }
    if (alias) {
      if (!nested) { alias.used = true; return }
      alias.receiver = true
    }
    if (initialized.has(p) && p.left===node) return
    const action = write(node)
    if (action) emit(action.site,from,slot,{kind:'write',method:action.method,
      certainty:slot.branded && !nested && action.method!=='delete'?'direct':'open'})
    else read(node,from,slot,!nested)
  }
  function finish() {
    for (const root of roots) if (root.used || !root.receiver) read(root.node,root.from,root.slot,true)
    return roots.length ? rows.sort(position) : rows
  }
  return {slots,scopes,visit,finish,reference}
}
