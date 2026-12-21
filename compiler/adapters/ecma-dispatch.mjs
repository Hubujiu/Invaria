import {compare} from '../snapshot.mjs'
import {propertyEffects} from './ecma-properties.mjs'
import {bindInvocations} from './ecma-handles.mjs'

// All identity checks use the same closed TypeScript Program. In particular,
// a literal *type* (including an assertion) cannot establish a runtime key.
export function memberKeys(ts,{symbol,isConst,unwrap}) {
  const cache=new Map()
  function literal(expr,depth=0) {
    if(!expr || depth>32) return
    const n=unwrap(expr)
    if(ts.isStringLiteralLike(n)) return n.text
    if(cache.has(n)) return cache.get(n)
    cache.set(n,undefined)
    let value
    if(ts.isIdentifier(n)) {
      const d=symbol(n)?.valueDeclaration
      if(d && isConst(d) && ts.isIdentifier(d.name)) value=literal(d.initializer,depth+1)
    } else if(ts.isBinaryExpression(n) && n.operatorToken.kind===ts.SyntaxKind.PlusToken) {
      const a=literal(n.left,depth+1),b=literal(n.right,depth+1)
      if(a!==undefined && b!==undefined && a.length+b.length<=512) value=a+b
    } else if(ts.isTemplateExpression(n)) {
      let result=n.head.text
      for(const segment of n.templateSpans) {
        const next=literal(segment.expression,depth+1)
        if(next===undefined || result.length+next.length+segment.literal.text.length>512)return
        result+=next+segment.literal.text
      }
      value=result
    }
    cache.set(n,value)
    return value
  }
  const methodName=n=>ts.isPropertyAccessExpression(n)?n.name.text:literal(n.argumentExpression)
  // Never use a prefix to resolve a dispatch key. The caller forwards it
  // only as an incomplete argument for an unverified database client.
  function prefix(expr) {
    for(let depth=0;expr && depth<16;depth++) {
      const n=unwrap(expr)
      if(ts.isTemplateExpression(n))return n.head.text
      if(ts.isIdentifier(n)) {
        const d=symbol(n)?.valueDeclaration
        if(!d || !isConst(d) || !ts.isIdentifier(d.name))return
        expr=d.initializer
      } else if(ts.isBinaryExpression(n) && n.operatorToken.kind===ts.SyntaxKind.PlusToken){
        const start=literal(n.left)
        if(start)return start
        expr=n.left
      }else return
    }
  }
  return {literal,methodName,prefix}
}

export function bindings(ts,files,{at,checker,program,symbol,target,walk,unwrap,outer,isConst,member,methodName,literal,
    declarations,functions,entities,namespaces,problem,common}) {
  const consumed=new Set(), reflective=new Map(), tables=new Map(), changed=new Set()
  const unsafeNames=new Set(), methods=new Set(),objectMethods=new Set(),replaced=new Set(),assignments=new Map()
  const project=d=>d && !program.isSourceFileDefaultLibrary(d.getSourceFile()) && !d.getSourceFile().isDeclarationFile
  const instance=d=>d?.parent && project(d) && (ts.isClassLike(d.parent)||ts.isInterfaceDeclaration(d.parent)) &&
    !d.modifiers?.some(m=>m.kind===ts.SyntaxKind.StaticKeyword)
  const modified=s=>!!s && (changed.has(s)||s.declarations?.some(d=>changed.has(d)))
  function invalidate(s) {
    if(!s)return
    changed.add(s)
    for(const d of s.declarations??[])changed.add(d)
  }
  function invalidateMembers(obj,key) {
    const type=checker.getTypeAtLocation(unwrap(obj))
    if(type.flags&ts.TypeFlags.Any)unsafeNames.add(key??'*')
    const props=key?[type.getProperty(key)]:type.getProperties()
    for(const field of props){
      // A structural view can alias a concrete implementation even when the
      // two method symbols differ. Invalidate that method name as well.
      if(field?.declarations?.some(d=>ts.isMethodSignature(d)||instance(d)))unsafeNames.add(field.name)
      invalidate(field)
    }
  }
  function builtinSource(n){
    for(let i=0;i<16;i++){
      n=unwrap(n)
      if(!ts.isIdentifier(n))return n
      const key=symbol(n), d=key?.valueDeclaration
      if(!d||!isConst(d)||!ts.isIdentifier(d.name)||!d.initializer||modified(key))return n
      n=d.initializer
    }
    return n
  }
  function intrinsic(n,name) {
    const s=symbol(builtinSource(n))
    return !modified(s) && s?.name===name && s.declarations?.length &&
      s.declarations.every(d=>program.isSourceFileDefaultLibrary(d.getSourceFile()))
  }
  function builtinMember(expr){
    const n=builtinSource(expr)
    if(member(n))return {receiver:n.expression,name:methodName(n),key:target(n)}
    if(!ts.isIdentifier(n))return
    const ident=symbol(n),d=ident?.valueDeclaration
    if(!d||!ts.isBindingElement(d)||!ts.isObjectBindingPattern(d.parent)||d.dotDotDotToken||d.initializer||
        !isConst(d.parent.parent)||modified(ident))return
    const receiver=d.parent.parent.initializer,name=(d.propertyName??d.name).text
    if(receiver&&name)return {receiver,name,key:checker.getTypeAtLocation(receiver).getProperty(name)}
  }
  function api(expr,owner,key){
    const ref=builtinMember(expr)
    return ref?.name===key&&intrinsic(ref.receiver,owner)&&!modified(ref.key)
  }
  function promiseConsumer(ref) {
    const array=ts.isArrayLiteralExpression(ref.parent)
    const arg=array?outer(ref.parent):ref,n=arg.parent
    if(!ts.isCallExpression(n)||n.questionDotToken||n.arguments.length!==1||n.arguments[0]!==arg)return
    const fn=unwrap(n.expression)
    const names=array?['all','allSettled','any','race']:['resolve']
    for(const key of names)if(api(fn,'Promise',key)&&!fn.questionDotToken)return 'Promise.'+key
  }
  function reflected(n) {
    if(!ts.isCallExpression(n)||n.arguments.length!==2||!api(unwrap(n.expression),'Reflect','get')) return
    const [obj,key]=n.arguments
    return {receiver:unwrap(obj),name:literal(key)}
  }
  // Track explicit member replacement (including prototype assignment).
  // Replacing a method invalidates static class dispatch for that symbol.
  for(const file of files) walk(file,n=>{
    if(common.accepted.has(n))return
    if((ts.isMethodDeclaration(n)||ts.isMethodSignature(n)||ts.isPropertyDeclaration(n))&&instance(n)&&n.name?.text)
      methods.add(n.name.text)
    if(ts.isMethodDeclaration(n)&&ts.isObjectLiteralExpression(n.parent)&&n.name.text)
      objectMethods.add(n.name.text)
    if(member(n) && (ts.isWriteAccess(outer(n)) || ts.isDeleteExpression(outer(n).parent))) {
      if(ts.isDeleteExpression(outer(n).parent))replaced.add(methodName(n)??'*')
      invalidate(target(n))
      invalidateMembers(n.expression,methodName(n))
    }
    if(ts.isIdentifier(n)&&!ts.isDeclarationName(n)&&ts.isWriteAccess(n)){
      const key=symbol(n),parent=n.parent
      invalidate(key)
      if(key&&ts.isBinaryExpression(parent)&&parent.left===n){
        if(!assignments.has(key))assignments.set(key,[])
        assignments.get(key).push(parent.right)
      }
    }
    if(!ts.isCallExpression(n)) return
    const f=builtinMember(n.expression)
    if(!f||!n.arguments.length)return
    const [obj,key]=n.arguments
    if(['Object','Reflect'].some(owner=>intrinsic(f.receiver,owner))) {
      const method=f.name
      if(['defineProperty','deleteProperty'].includes(method))replaced.add(literal(key)??'*')
      if(['defineProperties','setPrototypeOf'].includes(method))replaced.add('*')
      if(['defineProperty','set','deleteProperty'].includes(method))invalidateMembers(obj,literal(key))
      if(method==='assign')for(const source of n.arguments.slice(1)){
        const value=unwrap(source)
        if(ts.isObjectLiteralExpression(value))for(const prop of value.properties)invalidateMembers(obj,prop.name?.text)
        else invalidateMembers(obj)
      }
      if(['defineProperties','setPrototypeOf'].includes(method))invalidateMembers(obj)
    }
  })

  // A signature declaration identifies a *type*. A parameter, a mutable
  // slot or an assertion can have the signature of a project function
  // while carrying an entirely different value at runtime.
  function stableValue(expr,depth=0){
    if(!expr||depth>32)return
    const n=unwrap(expr)
    if(ts.isCallExpression(n)){
      if(n.arguments.length===1&&api(n.expression,'Object','freeze')&&ts.isObjectLiteralExpression(unwrap(n.arguments[0])))
        return unwrap(n.arguments[0])
      const d=checker.getResolvedSignature(n)?.declaration
      const stmt=d?.body?.statements?.[0]
      if(stmt && !d.asteriskToken && !d.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword) &&
         d.body.statements.length===1 && ts.isReturnStatement(stmt) && stmt.expression &&
         declarations.has(d)&&runtimeFunction(n.expression,depth+1)===declarations.get(d)){
        const result=unwrap(stmt.expression)
        if(ts.isObjectLiteralExpression(result))return result
        if(ts.isCallExpression(result)&&api(result.expression,'Object','freeze'))return stableValue(result,depth+1)
      }
      return
    }
    if(member(n)){
      const key=target(n), d=key?.valueDeclaration
      if(d && ts.isPropertyAssignment(d) && !modified(key) && stableValue(n.expression,depth+1)===d.parent)
        return stableValue(d.initializer,depth+1)
      return
    }
    if(!ts.isIdentifier(n))return n
    const key=target(n),d=key?.valueDeclaration
    if(!d||modified(key))return
    if(isConst(d) && ts.isIdentifier(d.name))return stableValue(d.initializer,depth+1)
    return d
  }
  function runtimeFunction(expr,depth=0){
    if(!expr||depth>32)return
    const n=unwrap(expr)
    if(ts.isArrowFunction(n)||ts.isFunctionExpression(n))return declarations.get(n)
    if(!member(n)&&!ts.isIdentifier(n))return
    const key=target(n), d=key?.valueDeclaration
    if(!key || modified(key))return
    if(common.resolved(n))return functions.get(key)
    if(!d||ts.isAccessor(d))return
    if(member(n)){
      const receiver=unwrap(n.expression)
      const direct=namespaces.has(target(receiver)) || receiver.kind===ts.SyntaxKind.SuperKeyword ||
        ts.isPropertyAccessExpression(n) && ts.isPrivateIdentifier(n.name)
      if(!direct && stableValue(receiver,depth+1)!==d.parent)return
    }
    if(ts.isVariableDeclaration(d))
      return isConst(d) && ts.isIdentifier(d.name)?runtimeFunction(d.initializer,depth+1):undefined
    if(ts.isPropertyAssignment(d)||ts.isPropertyDeclaration(d))return runtimeFunction(d.initializer,depth+1)
    if(ts.isFunctionLike(d) && d.body)return declarations.get(d)
    return functions.get(key)
  }
  function callable(n,expr,decl) {
    const to=runtimeFunction(expr)
    if(to)return to
    if(declarations.has(decl)||functions.has(target(expr)))
      problem(n,'A project function signature does not establish the callable value')
  }
  function signatureOnly(expr){
    return checker.getTypeAtLocation(expr).getCallSignatures().some(s=>declarations.has(s.declaration))
  }
  // Only non-exported, frozen literal tables whose every use is a known
  // invocation are eligible. Ordinary objects still carry callback references.
  for(const file of files) walk(file,d=>{
    if(!isConst(d)||!ts.isIdentifier(d.name)||!d.initializer||
      d.parent.parent.modifiers?.some(x=>x.kind===ts.SyntaxKind.ExportKeyword)) return
    const call=unwrap(d.initializer)
    if(!ts.isCallExpression(call)||!api(unwrap(call.expression),'Object','freeze')||call.arguments.length!==1)return
    const obj=unwrap(call.arguments[0])
    if(!ts.isObjectLiteralExpression(obj))return
    const entries=new Map()
    for(const prop of obj.properties) {
      if(!(ts.isPropertyAssignment(prop)||ts.isShorthandPropertyAssignment(prop))||
        !(ts.isIdentifier(prop.name)||ts.isStringLiteralLike(prop.name))||prop.name.text==='__proto__')return
      const value=ts.isPropertyAssignment(prop)?unwrap(prop.initializer):prop.name
      if(!ts.isIdentifier(value))return
      const to=runtimeFunction(value)
      if(!to || entries.has(prop.name.text))return
      entries.set(prop.name.text,{value,to})
    }
    tables.set(symbol(d.name),{d,entries,uses:[]})
  })
  if(tables.size) {
    for(const file of files) walk(file,n=>{
      if(!ts.isIdentifier(n))return
      const table=tables.get(symbol(n))
      if(!table || table.d.name===n)return
      const value=outer(n), key=value.parent
      if(member(key) && key.expression===value && table.entries.has(methodName(key))) {
        const f=outer(key), call=f.parent
        if(ts.isCallExpression(call) && call.expression===f) {
          table.uses.push([call,methodName(key)])
          return
        }
      }
      table.invalid=true
    })
    for(const {entries,uses,invalid} of tables.values()) if(!invalid) {
      for(const [call,key] of uses) {
        const {value,to}=entries.get(key)
        consumed.add(value)
        reflective.set(call,{to,proof:{kind:'dispatch',detail:'Object.freeze · '+key}})
      }
    }
  }

  function normalConstructor(cls,depth=0) {
    if(!project(cls)||!ts.isClassDeclaration(cls)||depth>24||ts.getDecorators(cls)?.length)return false
    for(const clause of cls.heritageClauses??[])if(clause.token===ts.SyntaxKind.ExtendsKeyword) {
      const parent=symbol(clause.types[0].expression)
      if(!parent||modified(parent)||!normalConstructor(parent.valueDeclaration,depth+1))return false
    }
    for(const m of cls.members) {
      if(ts.getDecorators(m)?.length)return false
      if(m.name && ts.isComputedPropertyName(m.name) &&
        (!literal(m.name.expression) || literal(m.name.expression)!==symbol(m.name)?.name))return false
      if(!ts.isConstructorDeclaration(m))continue
      let replaces=false
      walk(m,s=>{if(ts.isReturnStatement(s) && s.expression)replaces=true})
      if(replaces)return false
    }
    return true
  }
  // An explicit conditional is finite only when every leaf is a trusted
  // construction. No enumeration of structural types, even in a small repo.
  function constructions(receiver) {
    const work=[receiver], result=new Set()
    let budget=64
    while(work.length){
      if(!budget--)return
      const n=unwrap(work.pop())
      if(ts.isIdentifier(n)) {
        const key=symbol(n), d=key?.valueDeclaration
        if(!d||!isConst(d)||!ts.isIdentifier(d.name)||!d.initializer||modified(key))return
        work.push(d.initializer)
      }else if(ts.isConditionalExpression(n)){
        work.push(n.whenTrue,n.whenFalse)
      }else if(ts.isNewExpression(n)){
        const cls=symbol(builtinSource(n.expression))
        if(modified(cls)||!normalConstructor(cls?.valueDeclaration))return
        if(checker.getTypeAtLocation(n).getSymbol()!==cls)return
        result.add(n)
        if(result.size>16)return
      }else if(ts.isCallExpression(n)){
        const d=checker.getResolvedSignature(n)?.declaration
        if(!project(d)||!ts.isFunctionDeclaration(d)||runtimeFunction(n.expression)!==declarations.get(d)||!d.body||d.asteriskToken||
           d.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword))return
        const last=d.body.statements.at(-1)
        if(!last||!ts.isReturnStatement(last)||!last.expression)return
        const value=unwrap(last.expression)
        if(!ts.isNewExpression(value)&&!ts.isConditionalExpression(value))return
        let extra=false
        walk(d.body,s=>{if(ts.isReturnStatement(s)&&s!==last)extra=true})
        if(extra)return
        work.push(value)
      }else return
    }
    return result
  }
  function projectReceiver(receiver,name,declared,sig) {
    if(!methods.size)return false
    const type=checker.getTypeAtLocation(receiver)
    if(type.flags&ts.TypeFlags.Any && (!name||methods.has(name)))return true
    const candidates=type.isUnion()?type.types:[type]
    return declared?.declarations?.some(instance) || (sig && instance(sig)) ||
      candidates.some(original=>name?original.getProperty(name)?.declarations?.some(instance):
        original.getProperties().some(s=>s.declarations?.some(instance)))
  }
  // An erased or conditional initializer may retain evidence of a project
  // member. Such evidence can request review, never establish a call.
  function possible(receiver,name,match){
    const work=[receiver],seen=new Set()
    while(work.length&&seen.size<32){
      const n=unwrap(work.pop())
      if(seen.has(n))continue
      seen.add(n)
      const type=checker.getTypeAtLocation(n)
      for(const t of type.isUnionOrIntersection()?type.types:[type]){
        const props=name?[t.getProperty(name)]:t.getProperties()
        if(props.some(p=>p?.declarations?.some(d=>declarations.has(d)&&match(d))))return true
      }
      if(ts.isConditionalExpression(n))work.push(n.whenTrue,n.whenFalse)
      if(ts.isIdentifier(n)){
        const d=symbol(n)?.valueDeclaration
        if(d&&ts.isVariableDeclaration(d)&&d.initializer)work.push(d.initializer)
      }
    }
    return false
  }
  const possibleMethod=(obj,key)=>(!key||objectMethods.has(key)||methods.has(key))&&possible(obj,key,ts.isMethodDeclaration)
  function resolveMember(n,receiver,name,declared,via) {
    const unknown=proof=>{
      problem(n,'Dynamic ECMAScript dispatch requires a concrete receiver and method',proof)
      return {}
    }
    if(!name||modified(declared)||unsafeNames.has(name)||unsafeNames.has('*'))return unknown()
    const choices=constructions(receiver)
    if(!choices?.size)return unknown()
    const matches=new Map()
    for(const created of choices){
      const actual=checker.getTypeAtLocation(created).getProperty(name)
      const method=actual?.valueDeclaration
      const node=declarations.has(method)?method:method?.initializer
      const to=declarations.get(node)
      if(!to||!instance(method)||ts.isAccessor(method)||modified(actual))return unknown()
      const cls=method.parent.name?.getText()??'<class>'
      matches.set(to,{name:cls+'.'+name,...at(node)})
    }
    const kind=via?'reflection':'dispatch'
    if(matches.size===1){
      const [[to,site]]=matches
      return {to,proof:{kind,detail:via?via+' · '+site.name:site.name}}
    }
    const candidates=[...matches.values()].sort((a,b)=>
      compare(a.file,b.file)||a.line-b.line||a.column-b.column)
    return unknown({kind,detail:via?via+' · '+name:name,candidates})
  }
  function dispatch(n) {
    if(reflective.has(n))return reflective.get(n)
    const expr=unwrap(n.expression)
    if(!member(expr)) {
      const decl=checker.getResolvedSignature(n)?.declaration
      if(decl&&instance(decl)) {
        problem(n,'Detached ECMAScript method dispatch')
        return {}
      }
      return
    }
    const receiver=unwrap(expr.expression)
    const declared=target(expr), sig=checker.getResolvedSignature(n)?.declaration
    const name=methodName(expr)
    if(!projectReceiver(receiver,name,declared,sig)){
      if(!declared&&possibleMethod(receiver,name)){
        problem(n,'ECMAScript method has an unverified receiver')
        return {}
      }
      return
    }
    if(receiver.kind===ts.SyntaxKind.SuperKeyword || (ts.isPropertyAccessExpression(expr) && ts.isPrivateIdentifier(expr.name)))return
    return resolveMember(n,receiver,name,declared)
  }
  function namespace(n) {
    const ref=reflected(n)
    if(!ref || !ref.name)return
    const ns=target(ref.receiver)
    if(!namespaces.has(ns))return
    const key=checker.getExportsOfModule(ns).find(s=>s.name===ref.name)
    const to=key && functions.get(key.flags&ts.SymbolFlags.Alias?checker.getAliasedSymbol(key):key)
    const value=outer(n), call=value.parent
    if(!to || !ts.isCallExpression(call) || call.expression!==value)return
    reflective.set(call,{to,proof:{kind:'reflection',detail:'Reflect.get · '+ref.name}})
    consumed.add(ref.receiver)
    return {ns,name:ref.name}
  }
  // Share the builtin identity and argument positions with the review-only
  // database client pass. A forwarded call alone does not prove a target.
  function forwarded(n) {
    const expr=unwrap(n.expression)
    const apply=api(expr,'Reflect','apply')
    const proto=member(expr) && ['call','apply'].includes(methodName(expr)) && !modified(target(expr))
    if(!apply&&!proto)return
    if(apply && n.arguments.length!==3 || !apply && !n.arguments.length)return
    const fn=unwrap(apply?n.arguments[0]:expr.expression)
    const obj=unwrap(n.arguments[apply?1:0])
    const access=reflected(fn) ?? (member(fn)?{receiver:unwrap(fn.expression),name:methodName(fn)}:null)
    return {expr,apply,fn,obj,access}
  }
  function reflectCall(n) {
    if(reflective.has(n))return mapCalls.get(n)
    const invocation=forwarded(n)
    if(!invocation)return
    const {expr,apply,fn,obj,access}=invocation
    if(access && projectReceiver(access.receiver,access.name,member(fn)?target(fn):null)) {
      const {receiver,name}=access
      if(!ts.isIdentifier(obj)||!ts.isIdentifier(receiver)||symbol(obj)!==symbol(receiver)) {
        problem(n,'Reflective method dispatch requires an identical, concrete receiver')
        reflective.set(n,{})
        return
      }
      const match=resolveMember(n,receiver,name,member(fn)?target(fn):null,apply?'Reflect.apply':'Function.'+methodName(expr))
      consumed.add(fn)
      reflective.set(n,match)
      return
    }
    const to=runtimeFunction(fn)
    if(to) {
      consumed.add(fn)
      reflective.set(n,{to,proof:{kind:'reflection',detail:apply?'Reflect.apply':'Function.'+methodName(expr)}})
      return
    }
    if(signatureOnly(apply?n.arguments[0]:expr.expression)){
      problem(n,'A project signature cannot establish a forwarded function')
      reflective.set(n,{})
      return
    }
    const binding=entities.get(target(obj))
    if(!binding)return
    if(!access || !['clear','set','delete','has','get'].includes(access.name))return
    const base=access.receiver
    const map=api(base,'Map','prototype') && member(fn)
    if(!map && entities.get(target(base))!==binding)return
    consumed.add(obj)
    if(!map)consumed.add(base)
    const array=n.arguments[apply?2:1]
    const args=!apply && methodName(expr)==='call'?n.arguments.slice(1):
      (array && ts.isArrayLiteralExpression(array)?array.elements:[])
    return {binding,method:access.name,args,proof:{kind:'reflection',detail:(apply?'Reflect.apply':'Function.'+methodName(expr))+' · Map.'+access.name}}
  }
  // Test the value at the point it leaves the standard library, not just
  // the spelling of a direct call. A local Function or an object with an
  // eval method does not grant access to the corresponding intrinsic.
  function dynamicCode(n) {
    if(!ts.isIdentifier(n) || !['eval','Function','globalThis'].includes(n.text))return
    const parent=n.parent
    if((parent.name===n && !ts.isShorthandPropertyAssignment(parent)) ||
       (ts.isBindingElement(parent) && parent.propertyName===n) ||
       ts.isTypeNode(parent) || ts.isTypeQueryNode(parent))return
    if(n.text==='globalThis') {
      if(symbol(n)?.declarations?.length)return
      const ref=outer(n), access=ref.parent
      if(member(access) && access.expression===ref) {
        const key=methodName(access)
        if(key && key!=='eval' && key!=='Function' && key!=='globalThis')return
      }
      problem(n,'Dynamic code or global namespace access')
    } else if(intrinsic(n,n.text)) problem(n,'Dynamic code or module loading')
  }
  function escape(n) {
    dynamicCode(n)
    if(!methods.size&&!objectMethods.size || consumed.has(n))return
    if(ts.isCallExpression(n)) {
      if(n.arguments.length<2||!api(n.expression,'Reflect','get'))return
      const receiver=unwrap(n.arguments[0]),key=literal(n.arguments[1])
      if(projectReceiver(receiver,key)||possibleMethod(receiver,key))
        problem(n,'Reflective ECMAScript method escapes its receiver')
      return
    }
    if(ts.isBindingElement(n)&&ts.isObjectBindingPattern(n.parent)&&ts.isVariableDeclaration(n.parent.parent)){
      const receiver=n.parent.parent.initializer
      const key=n.propertyName??n.name
      const name=n.dotDotDotToken?undefined:ts.isComputedPropertyName(key)?literal(key.expression):key.text
      if(receiver&&possibleMethod(receiver,name))
        problem(n,'Destructured ECMAScript method escapes its receiver')
      return
    }
    if(!member(n))return
    const value=outer(n), p=value.parent
    if(ts.isCallExpression(p) && p.expression===value || ts.isWriteAccess(value) || ts.isDeleteExpression(p))return
    const declared=target(n)
    const method=declared?.declarations?.some(d=>instance(d)&&(ts.isMethodDeclaration(d)||ts.isMethodSignature(d)))
    if(method||(!declared&&(projectReceiver(unwrap(n.expression),methodName(n))||
        possibleMethod(n.expression,methodName(n))))) {
      problem(n,'Detached ECMAScript method requires review')
      consumed.add(n)
    }
  }
  const boundArgs=new Map()
  function argumentsOf(call){
    if(boundArgs.has(call))return [...boundArgs.get(call),...call.arguments]
    const via=reflective.has(call)&&forwarded(call)
    if(!via)return call.arguments
    if(!via.apply&&methodName(via.expr)==='call')return call.arguments.slice(1)
    const list=call.arguments[via.apply?2:1]
    if(list&&ts.isArrayLiteralExpression(unwrap(list)))return unwrap(list).elements
  }
  const {implicit,parameters}=propertyEffects(ts,{checker,at,problem,member,methodName,unwrap,outer,literal,
    declarations,api,stableValue,constructions,consumed,replaced,possible,modified,argumentsOf,assignments,symbol,isConst})
  const mapCalls=bindInvocations(ts,files,{walk,at,problem,symbol,checker,program,unwrap,member,methodName,
    isConst,target,declarations,entities,consumed,reflective,forwarded,reflected,api,modified,
    unsafeNames,constructions,stableValue,runtimeFunction,resolveMember,boundArgs})
  return {consumed,namespace,dispatch,reflectCall,escape,forwarded,reflected,callable,runtimeFunction,promiseConsumer,implicit,parameters}
}
