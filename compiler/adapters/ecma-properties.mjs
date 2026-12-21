import {parameterPatterns} from './ecma-parameters.mjs'

// A property read or assignment can execute code even without a syntactic
// call. The TypeChecker supplies the declarations, a concrete construction
// or a closed literal supplies the actual receiver.
export function propertyEffects(ts,{checker,at,problem,member,methodName,unwrap,outer,literal,
  declarations,api,stableValue,constructions,consumed,replaced,possible,modified,argumentsOf,assignments,symbol,isConst}){
  const keys=new Set()
  for(const d of declarations.keys())if(ts.isAccessor(d))
    keys.add(d.name.text??(ts.isComputedPropertyName(d.name)&&literal(d.name.expression)))
  if(!keys.size)return {implicit:()=>{}}
  const reviewed=new Set()
  function uncertain(site,message){
    if(!reviewed.has(site))problem(site,message)
    reviewed.add(site)
  }
  const candidates=(type,name)=>{
    const properties=name?[type.getProperty(name)]:type.getProperties()
    return properties.flatMap(p=>p?.declarations?.filter(d=>ts.isAccessor(d)&&declarations.has(d))??[])
  }
  function consume(site){
    consumed.add(site)
    if(ts.isBindingElement(site)&&site.propertyName)consumed.add(site.propertyName)
  }
  function effect(site,receiver,name,ops,via,extra){
    if(name&&!keys.has(name))return
    const value=stableValue(receiver)
    const literal=value&&ts.isObjectLiteralExpression(value)
    const choices=literal?[value]:[...constructions(receiver)??[]]
    const declarationsByReceiver=choices.map(n=>candidates(checker.getTypeAtLocation(n),name))
    if(!declarationsByReceiver.some(ds=>ds.length)&&!possible(receiver,name,ts.isAccessor))return
    consume(site)
    const unknown=()=>uncertain(site,'Dynamic property access requires a concrete accessor')
    if(!choices.length||!name||extra||replaced.has(name)||replaced.has('*')||
        literal&&value.properties.some(p=>ts.isSpreadAssignment(p)||p.name.text==='__proto__'||
          ts.isComputedPropertyName(p.name)))return unknown()
    const result=[]
    for(const op of ops){
      const match=op==='get'?ts.isGetAccessorDeclaration:ts.isSetAccessorDeclaration
      const methods=new Set(declarationsByReceiver.map(ds=>ds.find(match)))
      if(methods.size!==1)return unknown()
      const [d]=methods
      if(!d)continue // e.g. reading a setter-only property never invokes its setter
      result.push({to:declarations.get(d),proof:{kind:via?'reflection':'dispatch',
        detail:(via?via+' · ':'')+op+' '+name,origin:at(d)}})
    }
    return result
  }
  // Assignment patterns share syntax with ordinary object literals. Only
  // variable bindings and the actual left side of '=' can start a pattern.
  // Process parent before child so nested defaults cannot start a new one.
  const patterns=new Map()
  const keyOf=n=>{
    const key=n.propertyName??n.name
    return key&&(ts.isComputedPropertyName(key)?literal(key.expression):key.text)
  }
  function sourceOf(item,fallback){
    if(!item)return fallback?{receiver:unwrap(fallback)}:{}
    const value=unwrap(item)
    if(!fallback)return {receiver:value}
    const key=ts.isIdentifier(value)&&checker.getSymbolAtLocation(value)
    if(ts.isVoidExpression(value)||key&&checker.isUndefinedSymbol(key))return {receiver:unwrap(fallback)}
    const known=stableValue(value)
    if(constructions(value)?.size||known&&ts.isObjectLiteralExpression(known))return {receiver:value}
    return {type:checker.getTypeAtLocation(value),item,fallback}
  }
  function nested(site,{receiver,type},name){
    const fallback=ts.getInitializerOfBindingOrAssignmentElement(site)
    const obj=receiver&&stableValue(receiver)
    const parent=type??(receiver&&checker.getTypeAtLocation(receiver))
    const field=name&&parent?.getProperty(name)
    const child=field&&checker.getTypeOfSymbolAtLocation(field,site)
    if(name&&obj&&ts.isObjectLiteralExpression(obj)&&
        obj.properties.every(p=>!ts.isSpreadAssignment(p)&&!ts.isComputedPropertyName(p.name)&&p.name.text!=='__proto__')){
      const source=obj.properties.findLast(p=>p.name.text===name)
      const item=source&&(ts.isPropertyAssignment(source)?source.initializer:
        ts.isShorthandPropertyAssignment(source)?source.name:undefined)
      if(item&&!modified(checker.getTypeAtLocation(obj).getProperty(name))&&!replaced.has(name)&&!replaced.has('*'))
        return sourceOf(item,fallback)
      return {type:child,item,fallback}
    }
    return {type:child,fallback}
  }
  function pattern(site,source){
    const rest=ts.getRestIndicatorOfBindingOrAssignmentElement(site)
    const name=rest?undefined:keyOf(site)
    if(source.opaque){
      if(!name||keys.has(name))uncertain(site,'Unverified argument for destructured parameter')
      return
    }
    const target=ts.getTargetOfBindingOrAssignmentElement(site)
    if(target&&ts.isObjectBindingOrAssignmentPattern(target))
      patterns.set(target,nested(site,source,name))
    const {receiver,type,item,fallback}=source
    if(!receiver){
      const types=type?.isUnionOrIntersection()?type.types:type?[type]:[]
      if(types.some(t=>candidates(t,name).length)||[item,fallback].some(n=>n&&possible(n,name,ts.isAccessor))){
        consume(site)
        uncertain(site,'Destructuring requires a concrete accessor')
      }
      return
    }
    if(rest){
      // Rest copies enumerable own properties only. Class accessors on the
      // prototype are not read, and prior keys are excluded from the copy.
      if(constructions(receiver)?.size&&!replaced.size){consume(site);return}
      const obj=stableValue(receiver)
      const prior=ts.getElementsOfBindingOrAssignmentPattern(site.parent).slice(0,-1).map(keyOf)
      if(obj&&ts.isObjectLiteralExpression(obj)&&prior.every(Boolean)&&
          obj.properties.every(p=>!ts.isSpreadAssignment(p)&&!ts.isComputedPropertyName(p.name))){
        const getters=obj.properties.filter(ts.isGetAccessorDeclaration)
        if(getters.length)consume(site)
        return getters.filter(g=>!prior.includes(g.name.text))
          .flatMap(g=>effect(site,receiver,g.name.text,['get'])??[])
      }
    }
    return effect(site,receiver,name,['get'])
  }
  function implicit(n){
    if(consumed.has(n))return
    if(ts.isVariableDeclaration(n)&&n.initializer&&ts.isObjectBindingPattern(n.name))
      patterns.set(n.name,{receiver:unwrap(n.initializer)})
    if(ts.isDestructuringAssignment(n)&&ts.isObjectLiteralExpression(n.left)&&!patterns.has(n.left))
      patterns.set(n.left,{receiver:unwrap(n.right)})
    if(ts.isObjectBindingOrAssignmentElement(n)&&patterns.has(n.parent))
      return pattern(n,patterns.get(n.parent))
    if(ts.isSpreadAssignment(n)){
      const value=stableValue(n.expression)
      if(value&&ts.isObjectLiteralExpression(value))return effect(n,unwrap(n.expression),null,['get'])
    }
    if(member(n)){
      const ref=outer(n),p=ref.parent
      if(ts.isDeleteExpression(p)||ts.isTypeNode(p)||ts.isTypeQueryNode(p))return
      const ops=!ts.isWriteAccess(ref)?['get']:
        ts.isBinaryExpression(p)&&p.operatorToken.kind!==ts.SyntaxKind.EqualsToken||
        ts.isPrefixUnaryExpression(p)||ts.isPostfixUnaryExpression(p)?['get','set']:['set']
      return effect(n,unwrap(n.expression),methodName(n),ops)
    }
    if(!ts.isCallExpression(n)||n.arguments.length<2)return
    const f=unwrap(n.expression)
    if(api(f,'Object','assign')){
      const receiver=unwrap(n.arguments[0]),result=[]
      for(const arg of n.arguments.slice(1)){
        const source=unwrap(arg)
        if(!ts.isObjectLiteralExpression(source)){
          effect(n,receiver,null,['set'])
          const obj=stableValue(source)
          if(obj&&ts.isObjectLiteralExpression(obj))effect(n,source,null,['get'])
          continue
        }
        for(const field of source.properties){
          const name=field.name?.text
          result.push(...effect(n,receiver,name,['set'],'Object.assign')??[])
          if(ts.isGetAccessorDeclaration(field))result.push(...effect(n,source,name,['get'],'Object.assign')??[])
        }
      }
      return result
    }
    for(const op of ['get','set'])if(api(f,'Reflect',op)){
      const [receiver,key]=n.arguments
      return effect(n,unwrap(receiver),literal(key),[op],'Reflect.'+op,n.arguments.length!==(op==='set'?3:2))
    }
  }
  const parameters=parameterPatterns(ts,{declarations,checker,argumentsOf,sourceOf,unwrap,at,modified,assignments,symbol,isConst,
    pattern,patterns,reviewed,uncertain,consumed})
  return {implicit,parameters}
}
