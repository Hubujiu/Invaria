// Argument evidence comes only from calls the ECMAScript adapter resolved.
// A signature or a structurally compatible parameter is never a receiver.
export function parameterPatterns(ts,{declarations,checker,argumentsOf,sourceOf,unwrap,at,modified,assignments,symbol,isConst,
  pattern,patterns,reviewed,uncertain,consumed}){
  const targets=new Map(),invocations=new Map()
  for(const [decl,id] of declarations){
    if(!ts.isFunctionLike(decl)||!decl.body)continue
    const params=decl.parameters.filter(p=>ts.isObjectBindingPattern(p.name)&&!p.dotDotDotToken)
    if(params.length)targets.set(id,params)
  }
  if(!targets.size)return
  const opaque={opaque:true}
  function observe(call,to){
    if(!invocations.has(to))invocations.set(to,[])
    const calls=invocations.get(to)
    if(calls.length<65)calls.push(call)
  }
  function operand(call,index){
    const args=argumentsOf(call)
    if(!args)return opaque
    for(const arg of args){
      if(!ts.isSpreadElement(arg)){
        if(index--===0)return arg
        continue
      }
      const list=unwrap(arg.expression)
      if(!ts.isArrayLiteralExpression(list)||list.elements.some(ts.isSpreadElement))return opaque
      if(index<list.elements.length)return list.elements[index]
      index-=list.elements.length
    }
  }
  // A mutable slot contributes possible sources plus an unknown alternative.
  // It can require review but cannot prove an edge, even with just one write.
  function expand(item,fallback,budget){
    if(--budget.left<0||item===opaque)return [opaque]
    const value=item&&unwrap(item)
    if(!value||!ts.isIdentifier(value))return [sourceOf(value,fallback)]
    const key=symbol(value),d=key?.valueDeclaration
    if(!d||!d.name||!ts.isIdentifier(d.name))return [sourceOf(value,fallback)]
    let sources
    if(ts.isParameter(d)&&!d.dotDotDotToken){
      sources=inputs(d,budget)
      if(!sources.length)sources=[sourceOf(value,fallback)]
      else if(fallback)sources=sources.map(s=>s.opaque||s.item?opaque:sourceOf(s.receiver,fallback))
    }else if(ts.isVariableDeclaration(d)){
      sources=d.initializer?expand(d.initializer,fallback,budget):[sourceOf(value,fallback)]
    }else return [sourceOf(value,fallback)]
    if(modified(key)||ts.isVariableDeclaration(d)&&!isConst(d)){
      sources.push({})
      for(const alternative of assignments.get(key)??[]){
        if(budget.left<=0)return [opaque]
        sources.push(...expand(alternative,fallback,budget))
      }
    }
    return sources
  }
  function inputs(p,budget={left:64}){
    const calls=invocations.get(declarations.get(p.parent))
    if(!calls)return []
    if(calls.length>budget.left)return [opaque]
    const params=p.parent.parameters
    const index=params.indexOf(p)-(params[0].name.text==='this'?1:0)
    const sources=[]
    for(const call of calls){
      const item=operand(call,index)
      if(budget.left<=0)return [opaque]
      sources.push(...expand(item&&!ts.isOmittedExpression(item)?item:undefined,p.initializer,budget))
    }
    return sources
  }
  // One site in the model represents the binding inside the callee. If
  // different invocations disagree, retain review rather than picking one.
  function collect(calls,from,binding,sources){
    for(const site of binding.elements){
      const nested=ts.isObjectBindingPattern(site.name),children=[],budget={left:64}
      const results=sources.map(source=>{
        const effects=pattern(site,source)??[]
        if(nested){
          const child=source.opaque?opaque:patterns.get(site.name)
          if(child.receiver)children.push(...expand(child.receiver,undefined,budget))
          else children.push(child)
        }
        return effects
      })
      const key=site.propertyName&&checker.getSymbolAtLocation(site.propertyName)
      if(key?.declarations?.some(ts.isAccessor))consumed.add(site.propertyName)
      const [first]=results
      if(!results.every(items=>items.length===first.length&&items.every((e,i)=>e.to===first[i].to)))
        uncertain(site,'Destructured parameter has different accessor targets')
      if(!reviewed.has(site))for(const effect of first)calls.push({...at(site),from,...effect})
      if(nested)collect(calls,from,site.name,children)
    }
  }
  function finish(calls){
    for(const [from,params] of targets)for(const p of params){
      const sources=inputs(p)
      if(sources.length)collect(calls,from,p.name,sources)
    }
  }
  return {observe,finish}
}
