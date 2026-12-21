// A property read or assignment can execute code even without a syntactic
// call. The TypeChecker supplies the declarations, a concrete construction
// or a closed literal supplies the actual receiver.
export function propertyEffects(ts,{checker,at,problem,member,methodName,unwrap,outer,literal,
  declarations,api,stableValue,constructions,consumed,replaced,possible}){
  const keys=new Set()
  for(const d of declarations.keys())if(ts.isAccessor(d))
    keys.add(d.name.text??(ts.isComputedPropertyName(d.name)&&literal(d.name.expression)))
  if(!keys.size)return ()=>{}
  const candidates=(n,name)=>{
    const type=checker.getTypeAtLocation(n)
    const properties=name?[type.getProperty(name)]:type.getProperties()
    return properties.flatMap(p=>p?.declarations?.filter(d=>ts.isAccessor(d)&&declarations.has(d))??[])
  }
  function effect(site,receiver,name,ops,via,extra){
    if(name&&!keys.has(name))return
    const value=stableValue(receiver)
    const literal=value&&ts.isObjectLiteralExpression(value)
    const choices=literal?[value]:[...constructions(receiver)??[]]
    const declarationsByReceiver=choices.map(n=>candidates(n,name))
    if(!declarationsByReceiver.some(ds=>ds.length)&&!possible(receiver,name,ts.isAccessor))return
    consumed.add(site)
    if(ts.isBindingElement(site)&&site.propertyName)consumed.add(site.propertyName)
    const uncertain=()=>problem(site,'Dynamic property access requires a concrete accessor')
    if(!choices.length||!name||extra||replaced.has(name)||replaced.has('*')||
        literal&&value.properties.some(p=>ts.isSpreadAssignment(p)||p.name.text==='__proto__'||
          ts.isComputedPropertyName(p.name)))return uncertain()
    const result=[]
    for(const op of ops){
      const match=op==='get'?ts.isGetAccessorDeclaration:ts.isSetAccessorDeclaration
      const methods=new Set(declarationsByReceiver.map(ds=>ds.find(match)))
      if(methods.size!==1)return uncertain()
      const [d]=methods
      if(!d)continue // e.g. reading a setter-only property never invokes its setter
      result.push({to:declarations.get(d),proof:{kind:via?'reflection':'dispatch',
        detail:(via?via+' · ':'')+op+' '+name,origin:at(d)}})
    }
    return result
  }
  return function implicit(n){
    if(consumed.has(n))return
    if(ts.isBindingElement(n)&&ts.isObjectBindingPattern(n.parent)&&ts.isVariableDeclaration(n.parent.parent)){
      const receiver=n.parent.parent.initializer
      if(!receiver)return
      const key=n.propertyName??n.name
      const name=n.dotDotDotToken?undefined:ts.isComputedPropertyName(key)?literal(key.expression):key.text
      return effect(n,unwrap(receiver),name,['get'])
    }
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
}
