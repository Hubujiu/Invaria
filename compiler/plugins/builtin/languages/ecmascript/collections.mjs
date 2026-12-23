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

export function collectionType(ts,{symbol,unwrap,globals},node) {
  if (!ts.isNewExpression(node)) return
  const ctor = unwrap(node.expression)
  if (ts.isIdentifier(ctor) && protocols.has(ctor.text) && !globals.has(ctor.text) && !symbol(ctor)?.declarations?.length)
    return ctor.text
}

export function collectionMethods(ts,{literal,member,unwrap,writes},shape,symbols) {
  const {replaced} = writes
  for (const item of symbols.values()) if (item.protocol) {
    item.operations = protocols.get(item.protocol)
      .filter(method=>!replaced(item.id,method) && !replaced('prototype:'+item.protocol,method))
      .map(method=>({method,kind:effects.get(method)}))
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
