import { containerType, operationsFor } from './collections.mjs'

// A fresh container local to one invocation is usually a temporary. A
// nested function capturing that binding gives it a lexical owner we can
// report, without treating different invocations as one runtime object.
export function capturedContainers(ts,source,ast,locals,declarations,bindings,location,ids) {
  const {constant,fn,reassigned,symbol,unwrap,walk,writes} = ast
  const candidates = new Map(), owners = new Map()
  function scope(node) {
    for (let p=node.parent;p;p=p.parent) if (fn(p)) return p
  }
  function register(d,initial,guard) {
    const protocol = containerType(ts,ast,initial)
    if (!protocol || ts.isParameter(d) && protocol==='Object') return
    const ref = symbol(d.name), factory = scope(d), owner = declarations.get(factory)
    if (!owner || ref?.declarations?.length!==1 || !guard && reassigned.has(ref)) return
    const id = owner.id+'.'+d.name.text
    if (ids.has(id)) return
    const item = {factory,d,guard,ref,id,owner:owner.id.slice(source.fileName.length+1),protocol,changed:new Set()}
    owners.set(id,owners.has(id) ? null : item)
    candidates.set(ref,item)
  }
  for (const d of locals) register(d,d.initializer)
  // A closure can also capture a caller-supplied container with a native
  // fallback. Accept only the initial guard on that very parameter. Any
  // other assignment removes the evidence, including in a nested closure.
  const K = ts.SyntaxKind
  for (const factory of declarations.keys()) if (fn(factory)) {
    for (const p of factory.parameters)
      if (p.initializer && ts.isIdentifier(p.name)) register(p,p.initializer)
    if (!ts.isBlock(factory.body)) continue
    const first = factory.body.statements.find(n=>!ts.isTypeAliasDeclaration(n) && !ts.isInterfaceDeclaration(n))
    if (!first || !ts.isExpressionStatement(first)) continue
    const guard = unwrap(first.expression)
    if (!ts.isBinaryExpression(guard) || !ts.isIdentifier(guard.left)) continue
    const ref = symbol(guard.left), p = ref?.valueDeclaration
    if (!p || !ts.isParameter(p) || p.parent!==factory || p.initializer || p.dotDotDotToken) continue
    const rhs = unwrap(guard.right)
    if ([K.BarBarEqualsToken,K.QuestionQuestionEqualsToken].includes(guard.operatorToken.kind))
      register(p,rhs,guard)
    else if (guard.operatorToken.kind===K.EqualsToken && ts.isBinaryExpression(rhs) &&
        [K.BarBarToken,K.QuestionQuestionToken].includes(rhs.operatorToken.kind) &&
        ts.isIdentifier(unwrap(rhs.left)) && symbol(unwrap(rhs.left))===ref) register(p,rhs.right,guard)
  }
  if (!candidates.size) return
  function origin(node,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node)
    if (!ts.isIdentifier(n)) return
    const ref = symbol(n)
    if (candidates.has(ref)) return candidates.get(ref)
    const d = ref?.valueDeclaration
    if (d && constant(d) && ts.isIdentifier(d.name) && !reassigned.has(ref))
      return origin(d.initializer,depth+1)
  }
  walk(source,n=>{
    if (!ts.isIdentifier(n) || ts.isDeclarationName(n) || ts.isPartOfTypeNode(n)) return
    const item = origin(n)
    if (item?.guard && item.guard.left!==n && item.ref===symbol(n) && ts.isAssignmentTarget(ast.outer(n)))
      item.rebound = true
    if (item && !item.captured && scope(n)!==item.factory) item.captured = true
  })
  writes.each((receiver,key)=>origin(receiver)?.changed.add(key==='__proto__' ? undefined : key))
  const slots = []
  for (const item of owners.values()) {
    if (!item?.captured || item.rebound) continue
    const {d,id,ref,owner,protocol,changed,guard} = item
    const slot = {owner,member:d.name.text,kind:'collection'}
    const operations = operationsFor(ast,protocol,method=>changed.has(undefined) || changed.has(method))
    item.data = {...location(guard ?? d),id,name:owner+'.'+slot.member,kind:'state',slot,protocol,operations}
    ids.add(id)
    declarations.set(guard ?? d,item.data)
    // Keep the call boundary open. Giving shape() a static state target
    // would turn a possible method effect into a confirmed access.
    if (!ts.isParameter(d)) bindings.set(ref,{local:true})
    slots.push(item.data)
  }
  function fallback(node) {
    const item = origin(node)
    if (item?.data && ts.isParameter(item.d)) return item
  }
  function collection(node) {
    const item = origin(node)
    if (item?.data && !ts.isParameter(item.d)) return item.data
  }
  return {slots,collection,fallback}
}
