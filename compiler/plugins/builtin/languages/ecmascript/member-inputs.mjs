import {selections} from './projections.mjs'
import {staticConsumer} from './iterable-consumers.mjs'

// Recover the type-side and instance-side views of a value for revocation.
// Nothing in this pass supplies an ordinary value, an invocation or a
// positive receiver protocol. In particular, f(C) and f(C.prototype) have
// different consequences when f assigns a property of its parameter.
export function memberInputs(ts,ast,{source,location,shape,declarations,fields,flow,enclosing,builtins}) {
  const {unwrap,fn,symbol}=ast, K=ts.SyntaxKind
  const select = selections(ts,ast,true)
  const seen = new Set()
  function emit(site,step) {
    const row = {...location(site),from:enclosing(site),...step}
    const key = JSON.stringify(row)
    if (!seen.has(key)) { seen.add(key); flow.rows.push(row) }
  }
  function parameter(p) {
    const owner = declarations.get(p.parent)?.id
    if (!owner || p.dotDotDotToken) return
    const index = p.parent.parameters.indexOf(p)-(ts.getThisParameter(p.parent) ? 1 : 0)
    if (index>=0) return {value:{owner,index}}
  }
  function root(node,depth) {
    if (ts.isCallExpression(node) && node.arguments.length===1 && depth<12) {
      const fn=unwrap(node.expression)
      if (!ast.member(fn)) return
      const receiver=unwrap(fn.expression)
      const key=ts.isPropertyAccessExpression(fn)?fn.name.text:ast.literal(fn.argumentExpression)
      if (key!=='getPrototypeOf' || !ts.isIdentifier(receiver) ||
          !['Object','Reflect'].includes(receiver.text) || symbol(receiver)?.declarations?.length ||
          ast.globals.has(receiver.text)) return
      const base=project(node.arguments[0],depth+1)
      if (!base?.value.symbol) return
      if (base.view==='own') return {value:base.value,view:'instance'}
      if (base.view==='instance') return {...base,baseDepth:(base.baseDepth ?? 0)+1}
      return
    }
    if (node.kind===K.ThisKeyword) {
      for (let p=node.parent;p?.parent;p=p.parent) {
        if (ts.isClassLike(p.parent)) {
          const type = declarations.get(p.parent)
          if (type?.kind!=='type') return
          const shared = ts.isClassStaticBlockDeclaration(p) || p.modifiers?.some(m=>m.kind===K.StaticKeyword)
          return {value:{symbol:type.id},view:shared?'type':'own'}
        }
        if (fn(p) && !ts.isArrowFunction(p)) {
          const owner = declarations.get(p)?.id
          if (owner) return {value:{owner,index:'this'}}
          return
        }
      }
    }
    if (ts.isParameter(node)) return parameter(node)
    if (!ts.isIdentifier(node)) return
    const ref=symbol(node), decl=ref?.valueDeclaration
    if (decl && ts.isParameter(decl)) return parameter(decl)
    const type=declarations.get(fields?.localClass(node))
    if (type?.kind==='type') return {value:{symbol:type.id},view:'type'}
    const info=shape(node)
    if (!info.targetFile || info.dynamic || info.chain.length) return
    if (info.namespace) return {namespace:info.targetFile}
    if (info.target) return {value:{symbol:info.target,imported:true},view:'type'}
  }
  // Passing Array to a helper exposes Array.from via the argument itself
  // and Array.prototype.push via its prototype. The two invalidation
  // inputs do not share a protocol or become callable argument values.
  function* nativeViews(node) {
    const path=ast.nativePath(node)
    if (!path || path.length>2 || path.length===2 && path[1]!=='prototype') return
    const name=path[0]
    if (path.length===1 && staticConsumer(name))
      yield {value:{protocol:'builtin:'+name},view:'instance'}
    if (name==='Object' || name==='Function' || builtins.has(name))
      yield {value:{protocol:name==='Object'?'builtin:Object.prototype':name},
        view:path.length===1?'type':'instance',prototype:path.length===2}
  }
  function project(expr,depth=0) {
    const found=select.source(expr,n=>root(n,depth))
    if (!found) return
    const {direct,path}=found
    let {value,view}=direct
    if (direct.namespace) {
      const name=path.shift()
      if (!name?.trim()) return
      value={symbol:direct.namespace+'#'+name,imported:true}
      view='type'
    }
    if (!path.length) return {view,value,baseDepth:direct.baseDepth}
    if (path.length===1 && path[0]==='prototype') {
      if (value.owner) return {view:'project',value}
      if (view==='type') return {view:'instance',value}
    }
  }
  // Join formal writes to the argument that supplied the class. Ordinary
  // forwarding already has a parameter edge. Keep only the projections
  // or class origins which do not exist in the normal value graph.
  ast.walk(source,node=>{
    if (!ts.isCallExpression(node) || !node.arguments.length) return
    const ref=shape(unwrap(node.expression))
    if (!ref.target || ref.dynamic || ref.chain.length &&
        (ref.chain.length!==1 || ref.chain[0].name!=='call' || ref.chain[0].args)) return
    const offset=ref.chain.length
    for (const [i,arg] of node.arguments.entries()) {
      if (ts.isSpreadElement(arg)) break
      const origin=project(arg)
      for (const input of origin?[origin]:nativeViews(arg)) {
        if (!input.view || input.baseDepth) continue
        emit(node,{kind:'argument',index:i<offset?'this':i-offset,to:ref.target,
          ...(ref.targetFile && {imported:true}),value:input.value,memberView:input.view})
      }
    }
  })
  return (site,receiver,key)=>{
    const origin=project(receiver)
    if (!origin) {
      for (const {value,prototype} of nativeViews(receiver)) if (prototype) return value
      return
    }
    const {view,value}=origin
    const name=typeof key==='string' && key.trim() && key!=='__proto__' ? {key} : {}
    if (value.owner) {
      emit(site,{kind:'replace',value,memberView:view==='project'?'type':'instance',...name})
    } else if (view==='instance') {
      if (origin.baseDepth) emit(site,{kind:'replace',value,baseDepth:origin.baseDepth,...name})
      else return value
    }
  }
}
