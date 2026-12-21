// Resolve a saved method at its invocation, before visiting a preceding
// initializer. Only linear, immutable bindings may consume the earlier
// escape evidence. In particular a type assertion never supplies a function.
export function bindInvocations(ts,files,env){
  const {walk,at,problem,symbol,checker,program,unwrap,member,methodName,isConst,target,
    declarations,entities,consumed,reflective,forwarded,reflected,api,modified,unsafeNames,
    constructions,stableValue,runtimeFunction,resolveMember,boundArgs}=env
  const calls=[],counts=new Map(),mapCalls=new Map()
  for(const file of files)walk(file,n=>{
    if(ts.isCallExpression(n)){calls.push(n);return}
    if(!ts.isIdentifier(n))return
    const p=n.parent
    if(ts.isImportSpecifier(p)||ts.isImportClause(p)||ts.isTypeNode(p)||
       p.name===n&&!ts.isShorthandPropertyAssignment(p)&&!ts.isExportSpecifier(p))return
    const key=ts.isExportSpecifier(p)?checker.getExportSpecifierLocalTargetSymbol(p):symbol(n)
    if(key)counts.set(key,(counts.get(key)??0)+1)
  })
  function local(n){
    if(!ts.isIdentifier(n))return
    const key=symbol(n),d=key?.valueDeclaration
    if(!d||modified(key)||!isConst(d)||!ts.isIdentifier(d.name)||!d.initializer)return
    return {key,d}
  }
  function trace(expr,refs){
    for(let i=0;i<24;i++){
      const n=unwrap(expr),alias=local(n)
      if(!alias||counts.get(alias.key)!==1||alias.d.parent.parent.modifiers?.length)return n
      refs.push(n)
      expr=alias.d.initializer
    }
  }
  function base(n){
    for(let i=0;i<24;i++){
      const alias=local(n)
      if(!alias)return
      const ref=unwrap(alias.d.initializer)
      if(!ts.isIdentifier(ref))return alias.key
      n=ref
    }
  }
  function same(left,right,depth=0){
    if(depth>12)return false
    if(ts.isIdentifier(left)&&ts.isIdentifier(right)){
      const key=base(left)
      return !!key&&key===base(right)
    }
    if(!member(left)||!member(right)||left.questionDotToken||right.questionDotToken)return false
    const key=target(left),d=key?.valueDeclaration
    return !!d&&ts.isPropertyAssignment(d)&&!modified(key)&&key===target(right)&&
      stableValue(left.expression)===d.parent&&same(unwrap(left.expression),unwrap(right.expression),depth+1)
  }
  function standard(call,expr){
    const d=checker.getResolvedSignature(call)?.declaration
    return !!d&&!unsafeNames.has(methodName(expr))&&program.isSourceFileDefaultLibrary(d.getSourceFile())&&
      ['CallableFunction','Function'].includes(d.parent.name?.text)&&!modified(target(expr))
  }
  function objectMethod(obj,name){
    if(!obj||!ts.isObjectLiteralExpression(obj))return
    const method=obj.properties.find(p=>ts.isMethodDeclaration(p)&&p.name.text===name)
    if(!method)return
    const key=checker.getTypeAtLocation(obj).getProperty(name)
    if(!key||modified(key)||unsafeNames.has(name)||unsafeNames.has('*')||
        obj.properties.some(p=>ts.isSpreadAssignment(p)||ts.isComputedPropertyName(p.name)||p.name.text==='__proto__'))return false
    return method
  }
  function operands(n,via){
    if(!via)return n.arguments
    if(!via.apply&&methodName(via.expr)==='call')return n.arguments.slice(1)
    const array=n.arguments[via.apply?2:1]
    if(array&&ts.isArrayLiteralExpression(array))return array.elements
  }
  for(const call of calls){
    const via=forwarded(call),expr=unwrap(call.expression),refs=[]
    let fn=trace(via?.fn??expr,refs)
    if(!fn)continue
    const bind=ts.isCallExpression(fn)&&member(unwrap(fn.expression))&&methodName(unwrap(fn.expression))==='bind'?fn:null
    if(bind){
      if(via||!bind.arguments.length||!standard(bind,unwrap(bind.expression)))continue
      fn=trace(unwrap(bind.expression).expression,refs)
      if(!fn)continue
    }
    let lookup=reflected(fn),destructured
    if(!lookup&&ts.isIdentifier(fn)){
      const key=symbol(fn),d=key?.valueDeclaration
      if(d&&ts.isBindingElement(d)&&ts.isObjectBindingPattern(d.parent)&&isConst(d.parent.parent)&&
          d.parent.parent.initializer&&!d.initializer&&!d.dotDotDotToken&&!modified(key)&&counts.get(key)===1){
        lookup={receiver:unwrap(d.parent.parent.initializer),name:(d.propertyName??d.name).text}
        destructured=d
      }
    }
    const receiver=lookup?.receiver??(member(fn)?unwrap(fn.expression):null)
    const name=lookup?.name??(member(fn)?methodName(fn):null)
    const self=bind?unwrap(bind.arguments[0]):via?.obj
    const label=bind?'Function.bind':via?via.apply?'Reflect.apply':'Function.'+methodName(via.expr):
      destructured?'Object binding':lookup?'Reflect.get':''
    const origin=at(bind??destructured??fn)
    function save(effect){
      consumed.add(fn)
      if(bind)consumed.add(bind)
      if(destructured)consumed.add(destructured)
      if(destructured?.propertyName)consumed.add(destructured.propertyName)
      for(const ref of refs)consumed.add(ref)
      if(bind&&effect.to)boundArgs.set(call,bind.arguments.slice(1))
      reflective.set(call,effect)
    }
    function unknown(){
      problem(call,'Unverified ECMAScript method or receiver')
      save({})
    }
    if(!receiver){
      if(!bind||!ts.isIdentifier(fn)||!ts.isFunctionDeclaration(symbol(fn)?.valueDeclaration??fn))continue
      const to=runtimeFunction(fn)
      if(to)save({to,proof:{kind:'reflection',detail:'Function.bind · '+fn.text,origin}})
      continue
    }
    // Closed Map identity is already tracked by the existing entity pass.
    // Record the final step, including partial arguments and set() results.
    if(self&&(bind||refs.length)&&['clear','set','delete','get','has'].includes(name)){
      const binding=entities.get(target(self))
      const prototype=api(receiver,'Map','prototype')
      if(binding&&(prototype||entities.get(target(receiver))===binding)){
        const args=operands(call,via)
        if(!args||via&&!via.apply&&!standard(call,expr))continue
        consumed.add(self)
        if(!prototype)consumed.add(receiver)
        save({})
        mapCalls.set(call,{binding,method:name,args:bind?[...bind.arguments.slice(1),...args]:args,
          proof:{kind:'reflection',detail:label+' · Map.'+name,origin}})
        continue
      }
    }
    const obj=stableValue(receiver)
    const method=objectMethod(obj,name)
    if(!name&&obj&&ts.isObjectLiteralExpression(obj)&&obj.properties.some(ts.isMethodDeclaration)){
      unknown()
      continue
    }
    if(method===false){unknown();continue}
    if(!method){
      if(!self||!name||!constructions(receiver)?.size)continue
      if(via?.access&&!bind&&!refs.length&&ts.isIdentifier(receiver)&&ts.isIdentifier(self)&&symbol(receiver)===symbol(self))
        continue // the direct receiver is handled by the existing reflective pass
    }else if(!label&&runtimeFunction(expr))continue
    if(self&&!same(receiver,self)||via&&!via.apply&&!standard(call,expr)){
      unknown()
      continue
    }
    if(method){
      if(!self&&(lookup||refs.length)){
        let needsReceiver=false
        walk(method,n=>{if(n.kind===ts.SyntaxKind.ThisKeyword||n.kind===ts.SyntaxKind.SuperKeyword)needsReceiver=true})
        if(needsReceiver){unknown();continue}
      }
      const to=declarations.get(method)
      if(!to){unknown();continue}
      save({to,proof:{kind:label?'reflection':'dispatch',detail:(label?label+' · ':'')+'object.'+name,origin}})
    }else{
      const resolved=resolveMember(call,receiver,name,member(fn)?target(fn):null,label)
      if(resolved.proof)resolved.proof.origin=origin
      save(resolved)
    }
  }
  return mapCalls
}
