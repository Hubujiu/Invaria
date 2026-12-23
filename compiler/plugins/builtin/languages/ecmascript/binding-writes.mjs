import {containerType,operationsFor,receiverMethod} from './collections.mjs'
import {hash} from '../../../../core/util.mjs'

// Only lexical bindings can affect a constructor's name source. This index
// has no calls or accesses. Method writes still require a linked protocol.
export function bindingWrites(ts,ast,source,declarations,bindings) {
  const {symbol,unwrap,outer,writes,member,literal,fn}=ast
  const sites=new Map(), possible={}, protocols=new Map(), locals=new Map()
  function mutating(protocol) {
    if (!protocol) return []
    if (!protocols.has(protocol)) protocols.set(protocol,operationsFor(ast,protocol,()=>false)
      .filter(op=>op.kind==='write').map(op=>op.method))
    return protocols.get(protocol)
  }
  // A mutable array initializer cannot support an ordinary receiver
  // projection. Its methods may still invalidate earlier key evidence.
  const writable=new Set()
  for (const [node,item] of declarations) {
    if (item.kind==='state' || item.kind==='value') writable.add(item.id)
    if (item.kind!=='value' || !ts.isVariableDeclaration(node)) continue
    const names=mutating(containerType(ts,ast,node.initializer))
    if (names.length) possible[item.id]=names
  }
  // Include the conditions around a write, without capturing independent
  // statements in the same module or function.
  function statement(site) {
    let scope=site
    while (scope.parent && scope.parent!==source && !fn(scope)) {
      const body=scope.parent
      if (ts.isBlock(body) && fn(body.parent) && body.parent.body===body) break
      scope=body
    }
    return scope
  }
  function record(site,node,method,direct=false) {
    let receiver=unwrap(node)
    const ref=direct ? symbol(receiver) : writes.lexical(receiver)
    const local=declarations.get(ref?.valueDeclaration)
    let target=local?.id ?? bindings.get(ref)?.target, index
    const decl=ref?.valueDeclaration
    // A write in its own initializer belongs to the declaration's digest.
    if (decl && site.pos>=decl.pos && site.end<=decl.end && ts.isVariableDeclaration(decl)) return
    if (decl && ts.isVariableDeclaration(decl) && !local && !bindings.has(ref)) {
      if (!locals.has(decl)) locals.set(decl,new Set())
      locals.get(decl).add(statement(site))
    }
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
    // The checker can attach an exported function to the receiver of
    // exports.member = () => … or resolve an alias via bindings alone.
    // Check the final local identity, including namespace self-imports.
    if (!target || index===undefined && target.startsWith(source.fileName+'#') && !writable.has(target)) return
    const scope=statement(site)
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
  // Locals have no independent symbol digest. Keep the declarations and
  // assignments actually referenced by a writer, including closure captures.
  const parts=new Map()
  function part(node) {
    if (!parts.has(node)) parts.set(node,{inputs:new Set(),refs:new Set()})
    return parts.get(node)
  }
  for (const node of sites.keys()) part(node)
  for (const [node,context] of parts) ast.walk(node,n=>{
    if (!ts.isIdentifier(n)) return
    const ref=symbol(n)
    let decl=ref?.valueDeclaration
    while (decl && ts.isBindingElement(decl)) decl=decl.parent.parent
    if (!decl || bindings.has(ref) || declarations.has(decl) || declarations.has(decl.initializer) ||
        !(ts.isVariableDeclaration(decl) || ts.isParameter(decl) && decl.initializer)) return
    for (const input of [decl,...(locals.get(decl) ?? [])])
      if (input.pos<node.pos || input.end>node.end) context.refs.add(part(input))
  })
  const limit=refs=>refs.size<=64 ? {inputs:[...refs].sort()} : {}
  function evidence(node) {
    const root=parts.get(node), selected=new Set([root]), owners=new Map()
    for (const item of selected) for (const ref of item.refs) selected.add(ref)
    const pieces=[...selected].sort((a,b)=>a.start-b.start)
    for (const item of pieces) {
      if (!owners.has(item.from)) owners.set(item.from,new Set())
      for (const input of item.inputs) owners.get(item.from).add(input)
    }
    const captures=[]
    for (let parent=node.parent;parent;parent=parent.parent) {
      const from=declarations.get(parent)?.id
      if (from!==root.from && fn(parent) && owners.get(from)?.size)
        captures.push({from,...limit(owners.get(from))})
    }
    const digest=pieces.length===1 ? root.digest : hash(JSON.stringify(pieces.map(p=>p.digest)))
    return {from:root.from,digest,...limit(owners.get(root.from)),...(captures.length && {captures})}
  }
  return {sites,parts,possible,evidence}
}
