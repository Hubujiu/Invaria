// Defining a bound copy can preserve a method candidate. It still changes
// an instance property and never proves which method ran at runtime.
export function methodBindings(ts,ast,{receiver,localClass,overwritten,inputs}) {
  const {unwrap,symbol,literal,member,constant,reassigned,writes,mutators} = ast
  if (![...mutators.values()].some(([target,key])=>target==='Object' && key==='defineProperty') ||
      ['Function','Object'].some(n=>ast.globals.has(n) || writes.replaced('builtin:globalThis',n)) ||
      writes.replaced('builtin:Object','defineProperty') || writes.replaced('prototype:Function','bind'))
    return ()=>false
  const K = ts.SyntaxKind
  const key = n=>ts.isPropertyAccessExpression(n) && !ts.isPrivateIdentifier(n.name) ? n.name.text :
    ts.isElementAccessExpression(n) ? literal(n.argumentExpression) : undefined
  // Writing to the function's own bind property can change the result
  // without replacing the method. Include lexical aliases and arguments.
  writes.each((node,name)=>{
    if (!member(node) || name!==undefined && !['bind','__proto__'].includes(name)) return
    const base = unwrap(node.expression)
    const cls = receiver(base)?.parent ?? (key(base)==='prototype' && localClass(base.expression))
    if (cls) overwritten(cls,key(node))
  },true)

  function sources(node,selected) {
    const name = literal(node)
    if (typeof name==='string') return name!=='__proto__' && name===key(selected) &&
      [node,...(ts.isElementAccessExpression(selected) ? [selected.argumentExpression] : [])]
    if (!ts.isElementAccessExpression(selected)) return false
    const a = unwrap(node), b = unwrap(selected.argumentExpression)
    if (!ts.isIdentifier(a) || !ts.isIdentifier(b)) return false
    const ref = symbol(a), d = ref?.valueDeclaration
    // Read the same immutable loop binding twice. Equal spelling or a
    // mutable counter is insufficient, even within one descriptor.
    if (d && constant(d) && ts.isIdentifier(d.name) && ref.declarations?.length===1 &&
      !reassigned.has(ref) && symbol(b)===ref &&
      (ts.isForOfStatement(d.parent.parent) || ts.isForInStatement(d.parent.parent)))
      return [d.parent.parent.expression]
  }
  // Preserve the lexical inputs that decide which names are bound. The
  // actual values of an iterable never establish a closed dispatch set.
  let remaining = 4096
  function remember(owner,name,expressions) {
    if (!inputs.has(owner)) {
      remaining -= owner.parent.members.length
      if (remaining<0) return false
      inputs.set(owner,new Map())
    }
    const keys = inputs.get(owner), seen = new Set(), ids = new Set(keys.get(name))
    for (const expression of expressions) {
      if (seen.has(expression)) continue
      seen.add(expression)
      ast.walk(expression,node=>{
        if (!ts.isIdentifier(node) || ids.size>64) return
        ids.add(node)
        const d = symbol(node)?.valueDeclaration
        if (d && constant(d) && d.initializer && d.pos>=owner.pos && d.end<=node.pos)
          expressions.push(d.initializer)
      })
    }
    let size = ids.size
    for (const [other,nodes] of keys) if (other!==name) size+=nodes.size
    if (size>64) return false
    keys.set(name,ids)
    return true
  }
  function payload(node) {
    const descriptor = unwrap(node)
    if (!ts.isObjectLiteralExpression(descriptor)) return
    const seen = new Set()
    let value
    for (const p of descriptor.properties) {
      if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name) && !ts.isStringLiteralLike(p.name)) return
      const name = p.name.text, field = unwrap(p.initializer)
      if (seen.has(name)) return
      seen.add(name)
      if (name==='value') value = field
      else if (!['configurable','enumerable','writable'].includes(name) ||
          ![K.TrueKeyword,K.FalseKeyword].includes(field.kind)) return
    }
    return value
  }
  return (owner,object)=>{
    if (!ts.isConstructorDeclaration(owner) || receiver(object)!==owner ||
        !ts.isClassDeclaration(owner.parent) || !ts.isSourceFile(owner.parent.parent) ||
        !owner.parent.name || localClass(owner.parent.name)!==owner.parent) return false
    const site = object.parent, syntax = mutators.get(site)
    if (syntax?.[0]!=='Object' || syntax[1]!=='defineProperty' || ts.isOptionalChain(site) ||
        site.arguments.length!==3 || site.arguments[0]!==object) return false
    const call = payload(site.arguments[2])
    if (!call || !ts.isCallExpression(call) || ts.isOptionalChain(call) || call.arguments.length!==1 ||
        receiver(call.arguments[0])!==owner) return false
    const bind = unwrap(call.expression)
    if (key(bind)!=='bind' || ts.isOptionalChain(bind)) return false
    const selected = unwrap(bind.expression)
    if (!member(selected) || ts.isOptionalChain(selected) || receiver(selected.expression)!==owner) return false
    const keys = sources(site.arguments[1],selected)
    return keys && remember(owner,literal(site.arguments[1]),keys)
  }
}
