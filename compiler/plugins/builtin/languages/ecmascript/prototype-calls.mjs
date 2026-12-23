// Resolve a direct prototype lookup separately from an instance lookup.
// The receiver argument does not occupy a formal parameter of the method.
// Only the local declared implementation becomes a candidate. External
// patches and the host's Function prototype still preclude a static edge.
export function prototypeCalls(ts,ast,{fields,declarations}) {
  if (!fields) return ()=>{}
  const {symbol,member,unwrap,literal,reassigned,writes,constant} = ast
  const stat = node=>node.modifiers?.some(m=>m.kind===ts.SyntaxKind.StaticKeyword)
  const key = n=>ts.isElementAccessExpression(n) ? literal(n.argumentExpression) :
    ts.isPropertyAccessExpression(n) && !ts.isPrivateIdentifier(n.name) ? n.name.text : undefined

  function origin(expr,depth=0) {
    const node = unwrap(expr)
    if (!ts.isIdentifier(node) || depth>=12) return node
    const ref = symbol(node), d = ref?.valueDeclaration
    return d && ref.declarations?.length===1 && constant(d) && d.initializer && ts.isIdentifier(d.name) &&
      d.end<=node.pos && !reassigned.has(ref) ? origin(d.initializer,depth+1) : node
  }
  function prototype(node) {
    const n = origin(node)
    if (key(n)==='prototype') return fields.localClass(n.expression)
  }
  const blocked = new Map()
  function replace(cls,name,operator) {
    if (!cls) return
    if (!blocked.has(cls)) blocked.set(cls,[])
    blocked.get(cls).push({name:name==='__proto__' ? undefined : name,operator})
  }
  writes.each((object,prop)=>{
    const node = origin(object)
    replace(prototype(node),prop)
    if (member(node) && (prop==='call' || prop==='apply' || prop===undefined || prop==='__proto__'))
      replace(prototype(node.expression),key(node),prop==='__proto__' ? undefined : prop)
  },true)

  function implementation(cls,name) {
    let method
    for (const m of cls.members) {
      if (!m.name || stat(m) || ts.isPrivateIdentifier(m.name)) continue
      const k = ts.isComputedPropertyName(m.name) ? literal(m.name.expression) : m.name.text
      if (k===undefined) return
      if (String(k)!==name) continue
      if (method || !ts.isMethodDeclaration(m) || !m.body || m.asteriskToken ||
          ts.getDecorators(m)?.length || m.parameters.some(p=>ts.getDecorators(p)?.length)) return
      method = m
    }
    return declarations.get(method)?.id
  }
  return n=>{
    if (ts.isOptionalChain(n) || !n.arguments.length) return
    const chain = unwrap(n.expression), operator = key(chain)
    if (operator!=='call' && operator!=='apply') return
    const target = origin(chain.expression), name = key(target)
    if (typeof name!=='string' || !name.trim() || name==='constructor') return
    const cls = prototype(target.expression), receiver = fields.receiver(n.arguments[0])
    if (!cls || receiver?.parent!==cls || stat(receiver) ||
        writes.replaced('prototype:Function',operator) ||
        blocked.get(cls)?.some(b=>(b.name===undefined || b.name===name) &&
          (b.operator===undefined || b.operator===operator))) return
    const to = implementation(cls,name)
    if (!to) return
    let args = n.arguments.slice(1)
    if (operator==='apply' && args.length) {
      const list = unwrap(args[0])
      if (!ts.isArrayLiteralExpression(list)) return
      args = list.elements
    }
    const owner = declarations.get(cls)
    const guards = [{owner:to,protocol:'Function',members:[operator]}]
    if (owner?.kind==='type') guards.push({owner:owner.id,members:[name],operator})
    return {to,args,guards}
  }
}
