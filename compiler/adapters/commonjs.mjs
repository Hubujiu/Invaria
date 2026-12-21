
// Closed CommonJS subset. The TypeScript resolver selects the actual file,
// the checker supplies scope identities and each export refers to a physical
// local declaration. Never invoke Node's loader on the candidate tree.
export function commonJS(ts, checker, files, {declarations, problem, walk, at, isConst, member, methodName,
    exports, imports}) {
  const modules=new Map(), accepted=new Set(), direct=new Map(), bindings=new Map(), spaces=new Map()
  const raw=n=>checker.getSymbolAtLocation(n)
  const named=(n,name)=>ts.isIdentifier(n) && n.text===name
  const reserved=new Set(['require','exports','module'])
  const root=n=>ts.isPropertyAccessExpression(n) && named(n.expression,'module') && n.name.text==='exports'
  for(const file of files) {
    if(!file.fileName.endsWith('.cjs') && !file.commonJsModuleIndicator) continue
    if(!/\.c?js$/.test(file.fileName) || file.statements.some(s=>ts.isImportDeclaration(s) ||
        ts.isExportAssignment(s) || ts.isExportDeclaration(s) || s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)))
      problem(file,'Mixed CommonJS and ES modules require review')
    const names=new Map()
    modules.set(file,names)
    function expose(name,value) {
      const key=ts.isIdentifier(value)?raw(value):null
      const decl=key?.valueDeclaration
      const id=declarations.get(decl)??declarations.get(decl?.initializer)
      if(!id || decl.getSourceFile()!==file || !(ts.isFunctionDeclaration(decl) || isConst(decl)) ||
          !name || name==='__proto__' || names.has(name)) {
        problem(value,'CommonJS needs unique named exports of local immutable declarations')
        return
      }
      names.set(name,key)
      exports[file.fileName+'#'+name]=id
    }
    let replaced=false
    for(const stmt of file.statements) {
      if(!ts.isExpressionStatement(stmt) || !ts.isBinaryExpression(stmt.expression)) continue
      const {left,right,operatorToken}=stmt.expression
      if(operatorToken.kind!==ts.SyntaxKind.EqualsToken) continue
      if(root(left) && ts.isObjectLiteralExpression(right)){
        if(replaced || names.size) problem(left,'CommonJS export replacement')
        replaced=true
        for(const p of right.properties) {
          if(ts.isShorthandPropertyAssignment(p) && !p.objectAssignmentInitializer) {
            const key=checker.getShorthandAssignmentValueSymbol(p)
            const decl=key?.valueDeclaration
            if(decl?.name && ts.isIdentifier(decl.name)) expose(p.name.text,decl.name)
            else problem(p,'Unresolved CommonJS shorthand export')
          } else if(ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) expose(p.name.text,p.initializer)
          else problem(p,'Dynamic CommonJS export')
        }
      } else if(ts.isPropertyAccessExpression(left) &&
          (named(left.expression,'exports') || root(left.expression))) {
        if(replaced) problem(left,'Mixed CommonJS export forms')
        expose(left.name.text,right)
      } else continue
      accepted.add(stmt)
      walk(left,node=>accepted.add(node))
    }
  }
  for(const file of files) {
    if(!modules.has(file)) continue
    walk(file,n=>{
      if(!ts.isIdentifier(n) || !reserved.has(n.text) || accepted.has(n))return
      const call=n.parent
      if(ts.isPropertyAccessExpression(call) && call.name===n) return
      if(!named(n,'require') || !ts.isCallExpression(call) || call.expression!==n || call.questionDotToken ||
          call.arguments.length!==1 || !ts.isStringLiteral(call.arguments[0])) {
        problem(n,'Shadowed or escaping CommonJS loader or module')
        return
      }
      const arg=call.arguments[0], source=raw(arg)?.valueDeclaration, names=modules.get(source)
      if(!names || !/^\.\.?\//.test(arg.text)) {
        problem(call,'Unresolved or external CommonJS module')
        return
      }
      accepted.add(call)
      const request={...at(call),target:source.fileName,names:[]}
      imports.push(request)
      const record={request,names}
      const parent=call.parent
      if(isConst(parent) && parent.initializer===call) {
        if(ts.isIdentifier(parent.name)) spaces.set(raw(parent.name),{...record,name:parent.name})
        else if(ts.isObjectBindingPattern(parent.name)) {
          for(const elt of parent.name.elements) {
            const prop=elt.propertyName??elt.name
            if(elt.dotDotDotToken || elt.initializer || !ts.isIdentifier(elt.name) || !ts.isIdentifier(prop) ||
                !names.has(prop.text)) problem(elt,'Unresolved CommonJS destructuring')
            else {
              accepted.add(elt)
              request.names.push(prop.text)
              bindings.set(raw(elt.name),names.get(prop.text))
            }
          }
        } else problem(parent,'Dynamic CommonJS destructuring')
      } else property(record,call)
    })
  }
  function property({request,names},n) {
    const access=n.parent
    const key=member(access) && access.expression===n ? methodName(access) : undefined
    if(!names.has(key) || ts.isWriteAccess(access) || ts.isDeleteExpression(access.parent)) {
      problem(n,'Dynamic, missing or mutated CommonJS export')
      return
    }
    request.names.push(key)
    direct.set(access,names.get(key))
  }
  if(spaces.size) for(const file of modules.keys()) walk(file,n=>{
    if(!ts.isIdentifier(n))return
    const ns=spaces.get(raw(n))
    if(ns && ns.name!==n) property(ns,n)
  })
  for(const r of imports) r.names=[...new Set(r.names.length?r.names:['*'])]
  return {accepted,modules,
    resolved:n=>direct.get(n)??(ts.isIdentifier(n)?bindings.get(raw(n)):undefined),
    namespace:n=>ts.isIdentifier(n)&&spaces.has(raw(n))}
}
