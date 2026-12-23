import {containerType,operationsFor,receiverMethod} from './collections.mjs'

// Only lexical bindings can affect a constructor's name source. This index
// has no calls or accesses. Method writes still require a linked protocol.
export function bindingWrites(ts,ast,source,declarations,bindings) {
  const {symbol,unwrap,outer,writes,member,literal,fn}=ast
  const sites=new Map(), possible={}, protocols=new Map()
  function mutating(protocol) {
    if (!protocol) return []
    if (!protocols.has(protocol)) protocols.set(protocol,operationsFor(ast,protocol,()=>false)
      .filter(op=>op.kind==='write').map(op=>op.method))
    return protocols.get(protocol)
  }
  // A mutable array initializer cannot support an ordinary receiver
  // projection. Its methods may still invalidate earlier key evidence.
  for (const [node,item] of declarations) if (item.kind==='value' && ts.isVariableDeclaration(node)) {
    const names=mutating(containerType(ts,ast,node.initializer))
    if (names.length) possible[item.id]=names
  }
  function record(site,node,method,direct=false) {
    let receiver=unwrap(node)
    const ref=direct ? symbol(receiver) : writes.lexical(receiver)
    const local=declarations.get(ref?.valueDeclaration)
    let target=local?.id ?? bindings.get(ref)?.target, index
    const decl=ref?.valueDeclaration
    // A write in its own initializer belongs to the declaration's digest.
    if (decl && site.pos>=decl.pos && site.end<=decl.end && ts.isVariableDeclaration(decl)) return
    if (!direct && decl && ts.isParameter(decl) && ts.isIdentifier(decl.name) &&
        !decl.dotDotDotToken && !ast.reassigned.has(ref)) {
      const owner=decl.parent
      if (!fn(owner)) return
      target=declarations.get(owner)?.id
      index=owner.parameters.indexOf(decl)-(ts.getThisParameter(owner)?1:0)
      if (index<0) return
    }
    if (!direct && decl && ast.constant(decl) && decl.initializer && !ast.reassigned.has(ref))
      receiver=unwrap(decl.initializer)
    if (member(receiver) && ts.isIdentifier(unwrap(receiver.expression))) {
      const binding=bindings.get(symbol(unwrap(receiver.expression)))
      const name=ts.isPropertyAccessExpression(receiver) ? receiver.name.text : literal(receiver.argumentExpression)
      if (binding?.namespace && binding.targetFile && typeof name==='string')
        target=binding.targetFile+'#'+name
    }
    if (!target || local && !['state','value'].includes(local.kind)) return
    // Keep the whole controlling statement, including conditions and the
    // assigned value. Independent declarations in its module stay separate.
    let scope=site
    while (scope.parent && scope.parent!==source && !fn(scope)) {
      const body=scope.parent
      if (ts.isBlock(body) && fn(body.parent) && body.parent.body===body) break
      scope=body
    }
    if (!sites.has(scope)) sites.set(scope,new Map())
    sites.get(scope).set(JSON.stringify([target,method,index]),{target,...(method && {method}),
      ...(index!==undefined && {index})})
  }
  writes.each((receiver,name,assignment,object)=>record(assignment ?? object.parent,receiver))
  ast.walk(source,node=>{
    if (ast.reassigned.size && ts.isIdentifier(node) && ts.isAssignmentTarget(outer(node)) && ast.reassigned.has(symbol(node)))
      record(node,node,undefined,true)
    if (!ts.isCallExpression(node)) return
    const method=receiverMethod(ts,ast,node)
    if (method && ['Array','Map','Set'].some(protocol=>mutating(protocol).includes(method)))
      record(node,unwrap(node.expression).expression,method)
  })
  return {sites,possible}
}
