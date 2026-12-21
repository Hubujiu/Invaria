// Arguments to an unverified client can justify review only. Extract syntax
// with TypeScript and leave table identity to the cross-language SQLite pass.
import channels from './extra/sql_channels.json' with {type:'json'}

const terminal=new Set(['update','insert','upsert','increment','decrement','delete','del','truncate','replace'])
const delegate=new Set(['update','upsert','create','delete','updateMany','deleteMany','createMany',
  'createManyAndReturn','updateManyAndReturn'])
const modifiers=new Set(['first','transacting','connection','returning','withSchema','forUpdate','modify',
  'clone','debug','timeout','select','limit','offset','clear','queryContext','using','as','column','columns',
  'with','withRecursive','withMaterialized','withNotMaterialized','distinct','distinctOn','comment',
  'hintComment','forShare','forNoKeyUpdate','forKeyShare','skipLocked','noWait'])
const clause=/^(?:where|(?:and|or)Where|(?:inner|outer|left|right|cross|leftOuter|rightOuter|fullOuter)Join|join|orderBy|groupBy|having|orHaving|clear)(?:[A-Z][A-Za-z]*)?$/
const querySlots=new Set(['batchinsert','selectfrom','updatetable','insertinto','deletefrom','replaceinto','rawsql',
  'execute_sql','execsql','executesql','executequery','rawquery','$queryrawunsafe','$executerawunsafe'])
const dynamicStatements=new Set(['raw','exec','execute','query'])

export function reviewClient(ts,{at,walk,unwrap,member,methodName,literal,prefix,symbol,target,isConst,
    dynamic,checker,program,declarations,queries,modeled}) {
  const local=d=>d?.body || d && modeled(d.getSourceFile().fileName)
  const uses=new Map()
  function references(file){
    if(!uses.has(file)){
      const counts=new Map(), assignments=new Map()
      walk(file,x=>{
        if(!ts.isIdentifier(x))return
        const s=symbol(x)
        counts.set(s,(counts.get(s)??0)+1)
        const p=x.parent
        if(s && ts.isBinaryExpression(p) && p.left===x && p.operatorToken.kind===ts.SyntaxKind.EqualsToken){
          if(!assignments.has(s))assignments.set(s,[])
          // Keep one overflow marker. This is a may-analysis, never a
          // proof that the final assignment reaches the execution site.
          const values=assignments.get(s)
          if(values.length<=16)values.push(p.right)
        }
      })
      uses.set(file,{counts,assignments})
    }
    return uses.get(file)
  }
  // A const binding does not freeze its elements. A later modification or
  // escape can invalidate a benign-looking initial query in .apply(...).
  function argumentsOf(list){
    if(!list)return
    let n=unwrap(list)
    if(ts.isIdentifier(n)){
      const key=symbol(n), d=key?.valueDeclaration
      if(!d || !isConst(d) || !ts.isIdentifier(d.name) || !d.initializer ||
          d.getSourceFile()!==n.getSourceFile() || d.parent.parent.modifiers?.length)return
      if(references(n.getSourceFile()).counts.get(key)!==2)return
      n=unwrap(d.initializer)
    }
    if(ts.isArrayLiteralExpression(n) && !n.elements.some(ts.isSpreadElement))return n.elements
  }
  // Const references preserve spelling evidence. They never make an object
  // immutable, confirm an actual connection or authorize a call.
  function source(n){
    for(let i=0;n && i<16;i++){
      n=unwrap(n)
      if(!ts.isIdentifier(n))break
      const d=symbol(n)?.valueDeclaration
      if(!d || !isConst(d) || !ts.isIdentifier(d.name) || !d.initializer)break
      n=d.initializer
    }
    return n
  }
  function selection(fn){
    const ref=dynamic.reflected(fn)
    if(ref)return ref
    if(member(fn))return {name:methodName(fn),receiver:fn.expression}
  }
  function literalHint(arg,name,form){
    const full=literal(arg)
    const value=full??prefix(arg)
    if(value)return {name,form,value,...(full===undefined?{partial:true}:{})}
  }
  // Only a verified implementation can forward an argument. A compatible
  // signature or a reassigned helper is not evidence of parameter flow.
  function relay(n,d,id){
    if(!d?.body || !id || declarations.get(d)!==id || !n.arguments.length)return
    let body=d.body
    if(ts.isBlock(body)){
      if(body.statements.length!==1)return
      const s=body.statements[0]
      if(!(ts.isReturnStatement(s)||ts.isExpressionStatement(s))||!s.expression)return
      body=s.expression
    }
    body=unwrap(body)
    if(ts.isAwaitExpression(body))body=unwrap(body.expression)
    if(!ts.isCallExpression(body)||!body.arguments.length)return
    const param=unwrap(body.arguments[0])
    if(!ts.isIdentifier(param))return
    const dParam=symbol(param)?.valueDeclaration
    if(!dParam||!ts.isParameter(dParam)||dParam.parent!==d || dParam.dotDotDotToken ||
       !ts.isIdentifier(dParam.name) || n.arguments.some(ts.isSpreadElement))return
    const arg=n.arguments[d.parameters.indexOf(dParam)]
    if(!arg)return
    const callee=checker.getResolvedSignature(body)?.declaration
    if(local(callee) || callee && program.isSourceFileDefaultLibrary(callee.getSourceFile()))return
    const fn=source(body.expression)
    if(!ts.isIdentifier(fn) && !member(fn))return
    return {arg,call:body,op:selection(fn)}
  }
  const forwardedValues=new Map()
  function forwardedArgument(n,decl,to) {
    const r=relay(n,decl,to)
    const name=r?.op?.name?.toLowerCase()
    const form=channels.relation.includes(name)?'relation':channels.statement.includes(name)?'statement':null
    if(!form)return
    const hint=literalHint(r.arg,name,form)
    if(!hint)return
    const site=r.call
    if(!forwardedValues.has(site))forwardedValues.set(site,new Set())
    const seen=forwardedValues.get(site), key=(hint.partial?'~':'=')+hint.value
    if(seen.has(key)||seen.size>16)return
    seen.add(key)
    if(seen.size>16)return queries.push({...at(site),from:to,unbound:true})
    queries.push({...at(site),from:to,unbound:true,hint,
      proof:{kind:'framework',detail:'Forwarded client argument',spelling:at(r.arg)}})
  }
  // Normalize the invocation once for both a statement and a callable
  // query builder. A bound receiver does not supply a table argument.
  function invocation(n){
    const forwarded=dynamic.forwarded(n)
    const decl=checker.getResolvedSignature(n)?.declaration
    if(!forwarded && decl && program.isSourceFileDefaultLibrary(decl.getSourceFile()))return
    let fn=source(forwarded?.fn??n.expression), bound
    for(let i=0;ts.isCallExpression(fn);i++){
      const bind=unwrap(fn.expression)
      if(!member(bind)||methodName(bind)!=='bind'||!fn.arguments.length||
          local(checker.getResolvedSignature(fn)?.declaration))break
      if(i===8)return {overflow:true}
      // Earlier bindings precede any later arguments.
      if(fn.arguments.length>1)bound=fn.arguments[1]
      fn=source(bind.expression)
    }
    const def=target(fn)?.valueDeclaration
    if(ts.isFunctionLike(fn)||local(def)||def && program.isSourceFileDefaultLibrary(def.getSourceFile()))return
    let args=n.arguments
    if(bound)args=[bound]
    else if(forwarded){
      const {apply,expr}=forwarded
      if(!apply && methodName(expr)==='call')args=args.slice(1)
      else args=argumentsOf(args[apply?2:1])
    }
    return {forwarded,fn,bound,args,op:selection(fn)}
  }
  // Consider both arms of a conditional and all simple assignments in
  // the same source. A candidate may justify review, never a write edge.
  function alternatives(n){
    if(ts.isConditionalExpression(n))return [n.whenTrue,n.whenFalse]
    if(ts.isBinaryExpression(n) && [ts.SyntaxKind.BarBarToken,ts.SyntaxKind.AmpersandAmpersandToken,
        ts.SyntaxKind.QuestionQuestionToken].includes(n.operatorToken.kind))return [n.left,n.right]
    if(!ts.isIdentifier(n))return
    const key=symbol(n), d=key?.valueDeclaration
    if(!d || !ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || d.getSourceFile()!==n.getSourceFile())return
    const other=isConst(d)?[]:(references(n.getSourceFile()).assignments.get(key)??[])
    if(other.length || d.initializer)return d.initializer?[d.initializer,...other]:other
  }
  function relation(receiver,method,parameters){
    const computed=method===undefined
    if(!computed && !terminal.has(method) && !delegate.has(method))return []
    const args=parameters??[]
    const change=!parameters || method==='del'||method==='truncate'||method==='delete'&&!args.length||
      method==='update'&&args.length>1 || ['increment','decrement'].includes(method) ||
      args.length&&ts.isObjectLiteralExpression(source(args[0]))
    const name='builder.'+(computed?'dynamic':method)
    const uncertain=spelling=>({spelling,hint:{name,form:'relation',value:'',partial:true}})
    const matches=new Map()
    const seen=[new Set(),new Set()]
    let visited=0
    function record(value) {
      if(!value)return
      matches.set((value.hint.partial?'~':'=')+value.hint.value,value)
    }
    function trace(input,filtered,depth){
      let n=source(input)
      if(++visited>64||depth>24)return record(uncertain(input))
      const past=seen[Number(filtered)]
      if(past.has(n))return
      past.add(n)
      const branches=alternatives(n)
      if(branches){
        if(branches.length>16)return record(uncertain(n))
        for(const value of branches)trace(value,filtered,depth+1)
        return
      }
      if(!ts.isCallExpression(n)||dynamic.reflected(n))return record(delegateTable(n,method,args))
      const decl=checker.getResolvedSignature(n)?.declaration
      const r=decl?.body && relay(n,decl,dynamic.runtimeFunction(n.expression))
      if(local(decl) && !r)return
      const call=r?{op:r.op,args:[r.arg]}:invocation(n)
      if(!call)return
      if(call.overflow)return record(uncertain(n))
      const {op,args:inputs}=call
      const first=inputs?.[0]
      if(op && (modifiers.has(op.name)||clause.test(op.name))){
        trace(op.receiver,filtered||/^(?:where|andWhere|orWhere)/.test(op.name),depth+1)
        return
      }
      // Named relation selectors with a literal are already recorded at
      // the call, including a forwarded argument in a local wrapper.
      if(channels.relation.includes(op?.name?.toLowerCase())){
        if(first && !literalHint(first,'','relation'))record(uncertain(first))
        return
      }
      if(!computed && !terminal.has(method))return
      // An injected client can be a member or a reflective selection.
      // Treat an arbitrary member's string as a table only in a query
      // shape with a terminal mutation, not on a standalone method call.
      if(op && !computed && !change && !filtered)return
      if(first){
        const hint=literalHint(first,name,'relation')
        if(hint)return record({hint,spelling:first})
      }
      if((first||!inputs) && (filtered||change))record(uncertain(first??n))
    }
    trace(receiver,false,0)
    return [...matches.values()]
  }
  function delegateTable(n,method,args){
    // A delegate must name a physical relation and have a query-shaped
    // payload. A plain object update or a matching identifier is insufficient.
    if(!delegate.has(method))return
    const key=selection(n)
    if(!key)return
    const data=source(args[0])
    const shaped=data && ts.isObjectLiteralExpression(data) &&
      data.properties.some(p=>['where','data','create','update'].includes(p.name?.text))
    if(!shaped && !(method==='deleteMany' && (!data||ts.isObjectLiteralExpression(data))))return
    const name='delegate.'+method
    if(key.name===undefined)return {hint:{name,form:'relation',value:'',partial:true},spelling:n}
    if(/^[\p{L}_][\p{L}\p{N}_]*$/u.test(key.name))
      return {hint:{name,form:'relation',value:key.name},spelling:n}
  }
  return function inspect(n,from,decl,to){
    if(to)return forwardedArgument(n,decl,to)
    if(local(decl))return
    const unresolved=()=>queries.push({...at(n),from,unbound:true})
    const call=invocation(n)
    if(!call)return
    if(call.overflow)return unresolved()
    const {forwarded,fn,bound,args,op}=call
    const key=op?.name?.toLowerCase()
    const name=key??'callback'
    const known=channels.relation.includes(name)||channels.statement.includes(name)
    if(!args && known)return unresolved()
    const form=channels.relation.includes(name)?'relation':
      known||key===undefined?'statement':null
    const hint=form && args?.length && literalHint(args[0],known?name:'callback',form)
    if(hint){
      queries.push({...at(n),from,unbound:true,hint,...(bound?
        {proof:{kind:'framework',detail:'Bound client argument',spelling:at(bound)}}:{})})
    }else if(querySlots.has(name) || args?.length && (dynamicStatements.has(name) || forwarded && known)){
      unresolved()
    }
    if(op && (!hint || key===undefined)){
      const marker=forwarded||!ts.isPropertyAccessExpression(fn)||fn!==unwrap(n.expression)?n:fn.name
      for(const found of relation(op.receiver,op.name,args))queries.push({...at(marker),from,unbound:true,hint:found.hint,
        proof:{kind:'framework',detail:found.hint.name,spelling:at(found.spelling)}})
    }
  }
}
