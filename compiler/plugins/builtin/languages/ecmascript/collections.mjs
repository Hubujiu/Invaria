// Only an unshadowed built-in constructor establishes a collection protocol.
// Keep methods on the instance separate from entries held by a map.
const protocols = new Map([
  ['Map',['get','has','set','delete','clear']],
  ['Set',['has','add','delete','clear']],
  ['WeakMap',['get','has','set','delete']],
  ['WeakSet',['has','add','delete']]
])
const effects = new Map([...protocols.values()].flat().map(method=>
  [method,['get','has'].includes(method) ? 'read' : 'write']))
const array = new Map([
  ...['at','includes','indexOf','lastIndexOf','slice','join','entries','keys','values'].map(name=>[name,'read']),
  ...['push','pop','shift','unshift','splice','sort','reverse','copyWithin','fill'].map(name=>[name,'write'])
])

export function collectionType(ts,{symbol,unwrap,globals},node) {
  if (!ts.isNewExpression(node)) return
  const ctor = unwrap(node.expression)
  if (ts.isIdentifier(ctor) && protocols.has(ctor.text) && !globals.has(ctor.text) && !symbol(ctor)?.declarations?.length)
    return ctor.text
}

// For open receivers we can describe more native containers without
// claiming that an instance method call is a static access.
export function containerType(ts,ast,node) {
  if (!node) return
  const {unwrap,globals,symbol,writes} = ast, n = unwrap(node)
  if (ts.isArrayLiteralExpression(n)) return 'Array'
  if (ts.isObjectLiteralExpression(n) && n.properties.every(p=>
      ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p) && p.name.text!=='__proto__'))
    return 'Object'
  const native = (id,name)=>ts.isIdentifier(id) && id.text===name && !globals.has(name) && !symbol(id)?.declarations?.length
  if (ts.isNewExpression(n) && native(unwrap(n.expression),'Array')) return 'Array'
  if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text==='create' &&
      native(n.expression.expression,'Object') && n.arguments[0]?.kind===ts.SyntaxKind.NullKeyword &&
      !writes.replaced('builtin:Object','create')) return 'Object'
  return collectionType(ts,ast,n)
}

export function operationsFor(ast,protocol,replaced) {
  const names = protocol==='Array' ? [...array.keys()] : protocols.get(protocol) ?? []
  return names.filter(method=>!replaced(method) && !ast.writes.replaced('prototype:'+protocol,method))
    .map(method=>({method,kind:effects.get(method) ?? array.get(method)}))
}

// A method can be checked against a provider after parameter forwarding.
// It is never enough to infer a protocol by itself.
export function receiverMethod(ts,ast,call) {
  if (!ts.isCallExpression(call) || call.arguments.some(ts.isSpreadElement)) return
  const callee = ast.unwrap(call.expression)
  if (!ast.member(callee)) return
  const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ast.literal(callee.argumentExpression)
  if (!effects.has(name) && !array.has(name)) return
  const min = name==='set' ? 2 : ['get','has','delete','add','push','unshift','fill','splice','at','copyWithin'].includes(name) ? 1 : 0
  if (call.arguments.length>=min) return name
}

export function containerOperation(ts,ast,call,collection) {
  const method = receiverMethod(ts,ast,call)
  if (method) return collection(ast.unwrap(call.expression).expression)?.operations.find(op=>op.method===method)
}

export function collectionMethods(ts,{literal,member,unwrap,writes},shape,symbols) {
  const {replaced} = writes
  for (const item of symbols.values()) if (item.protocol) {
    item.operations = operationsFor({writes},item.protocol,method=>replaced(item.id,method))
  }
  return n=>{
    if (!ts.isCallExpression(n)) return
    const callee = unwrap(n.expression)
    // Extracting a method and calling the detached function loses its receiver.
    if (!member(callee)) return
    const base = shape(callee.expression)
    if (!base.target || base.chain.length || base.dynamic) return
    const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : literal(callee.argumentExpression)
    if (!effects.has(method) || replaced(base.target,method)) return
    // The source linker checks imported methods against the actual provider,
    // including providers reached through an alias or a re-export.
    const kind = base.targetFile ? effects.get(method) :
      symbols.get(base.target)?.operations?.find(op=>op.method===method)?.kind
    if (kind) return {kind,method}
  }
}
