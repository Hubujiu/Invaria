// Keep a single symbol-identity discipline for callable SQLite builders.
// A cast or parameter declaration alone never establishes a client.
export function builderUses(ts,files,{walk,checker,symbol,isConst,unwrap,member,methodName,dynamic},methods){
  const forwarded=new Map(),thisArgs=new Set(),invocations=[]
  const uses=new Map()
  for(const file of files)walk(file,n=>{
    if(ts.isCallExpression(n)&&!n.questionDotToken) {
      const f=dynamic.forwarded(n)
      if(f)invocations.push([n,f])
    }
    if(!ts.isIdentifier(n))return
    const p=n.parent
    if(ts.isImportClause(p)||ts.isImportSpecifier(p)||ts.isTypeQueryNode(p)||ts.isTypeReferenceNode(p)||
       p.name===n&&!ts.isShorthandPropertyAssignment(p)&&!ts.isExportSpecifier(p))return
    const key=ts.isExportSpecifier(p)?checker.getExportSpecifierLocalTargetSymbol(p):symbol(n)
    if(!key)return
    if(!uses.has(key))uses.set(key,[])
    uses.get(key).push(n)
  })
  function methodOf(f) {
    if(f.access)return f.access
    if(!ts.isIdentifier(f.fn))return
    const key=symbol(f.fn),d=key?.valueDeclaration
    if(!d || !isConst(d)||!d.initializer||!ts.isIdentifier(d.name)||d.parent.parent.modifiers?.length||
        uses.get(key)?.length!==1)return
    const fn=unwrap(d.initializer)
    return dynamic.reflected(fn) ?? (member(fn)&&!fn.questionDotToken?
      {receiver:unwrap(fn.expression),name:methodName(fn)}:undefined)
  }
  for(const [call,f] of invocations) {
    // Only a fixed vector and the same receiver can transport a method.
    // A detached method may flow through a single-use const binding.
    const access=methodOf(f)
    if(!access||!ts.isIdentifier(access.receiver)||!ts.isIdentifier(f.obj)||
        symbol(access.receiver)!==symbol(f.obj)||!methods.includes(access.name))continue
    const arg=call.arguments[f.apply?2:1]
    const direct=!f.apply&&methodName(f.expr)==='call'
    const args=direct?call.arguments.slice(1):
      call.arguments.length===(f.apply?3:2)&&arg&&ts.isArrayLiteralExpression(arg)?arg.elements:null
    if(!args||args.some(ts.isSpreadElement))continue
    forwarded.set(access.receiver,{call,name:access.name,args})
    thisArgs.add(f.obj)
  }
  return {uses,forwarded,thisArgs}
}

// Returning a thenable from an async function assimilates it. Returning the
// same value from an ordinary function only transfers the plan elsewhere.
export function returnedAsync(ts,n){
  if(ts.isReturnStatement(n.parent)){
    while(n&&!ts.isFunctionLike(n))n=n.parent
  }else if(ts.isArrowFunction(n.parent)&&n.parent.body===n)n=n.parent
  else return false
  return !n?.asteriskToken && n?.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword)
}

export function transactionCallback(ts,call,async,uses,{symbol,unwrap,outer}){
  if(call.arguments.length!==1)return
  const fn=unwrap(call.arguments[0])
  if(!ts.isArrowFunction(fn)&&!ts.isFunctionExpression(fn)||fn.asteriskToken||fn.name||
    fn.parameters.length!==1||!!fn.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword)!==async)return
  const param=fn.parameters[0]
  if(!ts.isIdentifier(param.name)||param.dotDotDotToken||param.initializer)return
  const key=symbol(param.name)
  if(!key)return
  const refs=uses.get(key)??[]
  if(refs.some(n=>ts.isWriteAccess(outer(n))))return
  return {fn,param,refs}
}
