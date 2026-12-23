import {memberInputs} from './member-inputs.mjs'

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
const traversals = new Set(['forEach','every','some','find','findIndex','filter','map','reduce','reduceRight'])
const invokes = method=>traversals.has(method) || method==='sort'
// Only a consumed result can attest to observing the value or presence of
// an entry. A fluent return and a size after insertion are different.
const returned = new Map([['pop','previous'],['shift','previous'],['splice','previous'],['delete','membership']])

export function resultUse(ts,ast,node,method) {
  if (!returned.has(method) || !ts.isCallExpression(node)) return
  if (method==='splice' && node.arguments[1] && ast.literal(node.arguments[1])===0) return
  for (let n=ast.outer(node);n.parent;) {
    const p=n.parent
    if (ts.isExpressionStatement(p) || ts.isVoidExpression(p) ||
        ts.isForStatement(p) && (p.initializer===n || p.incrementor===n)) return
    if (ts.isConditionalExpression(p) && p.condition!==n) { n=ast.outer(p); continue }
    if (ts.isBinaryExpression(p)) {
      const k=p.operatorToken.kind
      if (k===ts.SyntaxKind.CommaToken && p.left===n) return
      if (p.right===n && [ts.SyntaxKind.CommaToken,ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.AmpersandAmpersandToken,ts.SyntaxKind.QuestionQuestionToken].includes(k)) {
        n=ast.outer(p); continue
      }
    }
    return {resultUsed:true}
  }
}
const array = new Map([
  ...[...traversals].map(name=>[name,'read']),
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
  const names = protocol==='Array' ? [...array.keys()] : [...(protocols.get(protocol) ?? [])]
  // Iteration methods on an open receiver are candidates. Creating an
  // iterator alone never establishes a static read of a module-level map.
  if (protocol==='Map' || protocol==='Set') names.push('keys','values','entries','forEach')
  return names.filter(method=>!replaced(method) && !ast.writes.replaced('prototype:'+protocol,method))
    .map(method=>({method,kind:effects.get(method) ?? array.get(method),...(invokes(method) && {invokes:0}),
      ...(returned.has(method) && {result:returned.get(method)})}))
}

// A read or mutation and a conditional callback are independent effects.
// A named receiver must still be checked against the actual provider by
// the linker. Only a fresh literal can supply the protocol on its own.
export function callbackReceiver(ts,ast,call,collection,binding,states) {
  if (!call.arguments.length) return
  const method = receiverMethod(ts,ast,call)
  if (!invokes(method)) return
  const base = ast.unwrap(ast.unwrap(call.expression).expression)
  const known = collection(base)
  if (known) {
    if (known.operations.some(op=>op.method===method && op.invokes===0))
      return {method,receiver:{symbol:known.id}}
    return
  }
  const ref = binding(base)
  if (ref?.symbol && (ref.imported || states.has(ref.symbol)) &&
      !ast.writes.replaced(ast.writes.lexical(base),method))
    return {method,receiver:{symbol:ref.symbol,...(ref.imported && {imported:true})}}
  if (!ts.isArrayLiteralExpression(base) || ast.writes.replaced('prototype:Array',method)) return
  if (!base.elements.some(ts.isSpreadElement)) {
    const count = ['find','findIndex'].includes(method) ? base.elements.length :
      base.elements.filter(e=>!ts.isOmittedExpression(e)).length
    if (!count || count===1 && (method==='sort' ||
        (method==='reduce' || method==='reduceRight') && call.arguments.length===1)) return
  }
  return {method,receiver:{protocol:'Array'}}
}

// The receiver of an assignment can flow in through a parameter, a result
// or a re-export. Its identity is only available after the whole snapshot
// has linked. The local writes index still handles lexical shadowing.
export function replacements(ts,ast,{declarations,location,shape,flow,fields,deferred,source}) {
  function enclosing(node) {
    for (let n=node;n;n=n.parent) {
      const scope = deferred.scopes.get(n) ?? declarations.get(n)?.id
      if (scope && (deferred.scopes.has(n) || ast.fn(n))) return scope
    }
    return source.fileName+'#<module>'
  }
  const seen = new Set()
  function record(node,value,method,operator) {
    if (!value) return
    const from = enclosing(node)
    const row = {...location(node),from,kind:'replace',value,...(method && {key:method}),...(operator && {operator})}
    const id = JSON.stringify(row)
    if (!seen.has(id)) { seen.add(id); flow.rows.push(row) }
  }
  const builtins = new Set([...protocols.keys(),'Array'])
  const memberWrite = memberInputs(ts,ast,{source,location,shape,declarations,fields,flow,enclosing,builtins})
  ast.writes.each((node,key,assignment,receiver)=>{
    const site = assignment ?? receiver
    const ref = shape(node)
    const projected = memberWrite(site,node,key)
    if (projected) return record(site,projected,
      typeof key==='string' && key.trim() && key!=='__proto__' ? key : undefined)
    if (ref.targetFile && ref.target && !ref.dynamic && ref.chain.length===1 && ref.chain[0].name==='prototype')
      return record(site,{symbol:ref.target,imported:true},
        typeof key==='string' && key.trim() && key!=='__proto__' ? key : undefined)
    if (ref.targetFile && ref.target && !ref.dynamic && ref.chain.length===2 &&
        ref.chain[0].name==='prototype' && !('args' in ref.chain[1])) {
      const method = ref.chain[1].name
      for (const operator of ['call','apply','bind']) if (key===operator || key===undefined || key==='__proto__')
        record(site,{symbol:ref.target,imported:true},typeof method==='string' && method.trim() ? method : undefined,operator)
    }
    const chain = ref.chain.map(e=>e.name)
    const global = !ref.target && !ref.local && !ref.module
    if (global && ref.root!=='globalThis') chain.unshift(ref.root)
    if (global && chain.length===2 && chain[0]==='Function' && chain[1]==='prototype' &&
        (key===undefined || ['__proto__','call','apply','bind'].includes(key)))
      return record(site,{protocol:'Function'},key==='__proto__' ? undefined : key)
    if (global && chain.length===1 && chain[0]==='Object' &&
        (key===undefined || key==='__proto__' || key==='defineProperty'))
      return record(site,{protocol:'builtin:Object'},key==='__proto__' ? undefined : key)
    if (key!==undefined && key!=='__proto__' && !effects.has(key) && !array.has(key)) return
    if (global && chain.length===2 && chain[1]==='prototype' && builtins.has(chain[0]))
      return record(site,{protocol:chain[0]},key==='__proto__' ? undefined : key)
    const target = fields?.reference(node) ?? flow.value(node)
    record(site,target,key==='__proto__' ? undefined : key)
  })
  for (const protocol of ast.globals) if (builtins.has(protocol))
    record(source,{protocol})
}

// A method can be checked against a provider after parameter forwarding.
// It is never enough to infer a protocol by itself.
export function receiverMethod(ts,ast,call) {
  if (!ts.isCallExpression(call) || call.arguments.some(ts.isSpreadElement)) return
  const callee = ast.unwrap(call.expression)
  if (!ast.member(callee)) return
  const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ast.literal(callee.argumentExpression)
  if (!effects.has(name) && !array.has(name)) return
  if (traversals.has(name)) {
    if (!call.arguments.length) return
    const callback = ast.unwrap(call.arguments[0])
    if (ts.isLiteralExpression(callback) || [ts.SyntaxKind.NullKeyword,ts.SyntaxKind.TrueKeyword,
        ts.SyntaxKind.FalseKeyword].includes(callback.kind)) return
    return name
  }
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
