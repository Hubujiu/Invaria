import { hash } from '../../../../core/util.mjs'

// Emit value origins using the same lexical bindings as calls. Looking up
// a member is distinct from invoking its receiver. Only the linker knows
// whether an imported name and its actual provider coincide.
export function transfers(ts,ast,shape,declarations,location,resolve,operationAt,fields) {
  const {unwrap,outer,member,symbol,constant,literal,fn,write,reassigned} = ast
  const rows = []
  const states = new Set([...declarations.values()].filter(d=>d.kind==='state').map(d=>d.id))
  // TypeScript's leading this parameter has no runtime argument slot.
  const parameters = owner=>ts.getThisParameter(owner) ? owner.parameters.slice(1) : owner.parameters
  function emit(node,from,kind,value,extra={}) {
    if (value) rows.push({...location(node),from,kind,value,...extra,
      ...(!extra.operation && ['invoke','receiver'].includes(kind) && {expressionHash:hash(node.getText().slice(0,360))})})
  }
  function selector(n,entry=false) {
    const key = literal(n)
    // Property access applies ToPropertyKey, Map lookup preserves key types.
    return typeof key==='string' || Number.isSafeInteger(key) ? {key:entry ? key : String(key)} : {}
  }
  // Index each class once, including non-method declarations that make a
  // lookup ambiguous. A string property named "#f" cannot access private #f.
  const methods = new Map()
  const keyOf = (owner,name,privateName)=>
    (owner.modifiers?.some(m=>m.kind===ts.SyntaxKind.StaticKeyword) ? 'static':'instance')+
    (privateName?'#':'.')+name
  function method(owner,node,name) {
    let index = methods.get(owner.parent)
    if (!index) {
      index = new Map()
      for (const m of owner.parent.members) {
        if (typeof m.name?.text!=='string') continue
        const key = keyOf(m,m.name.text,ts.isPrivateIdentifier(m.name))
        index.set(key,!index.has(key) && ts.isMethodDeclaration(m) ? declarations.get(m)?.id : undefined)
      }
      methods.set(owner.parent,index)
    }
    return index.get(keyOf(owner,name,ts.isPropertyAccessExpression(node) && ts.isPrivateIdentifier(node.name)))
  }
  function binding(node) {
    if (!ts.isIdentifier(node) && !member(node)) return
    const value = shape(node)
    if (value.target && !value.chain.length && !value.dynamic)
      return {symbol:value.target,...(value.targetFile && {imported:true})}
    // A mutable namespace can expose the initial provider as a candidate,
    // without giving it the immutable binding used for a static call.
    if (member(node) && ts.isIdentifier(node.expression)) {
      const ref = symbol(node.expression), d = ref?.valueDeclaration ?? ref?.declarations?.[0]
      const init = d && ts.isVariableDeclaration(d) && d.initializer
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : literal(node.argumentExpression)
      if (typeof key==='string' && init && init.end<=node.pos && !reassigned.has(ref) &&
          !value.dynamic && !ast.writes.replaced(ref,key) &&
          ref.declarations?.length===1 && ts.isCallExpression(init) && ts.isIdentifier(init.expression) &&
          init.expression.text==='require' && !symbol(init.expression)?.declarations?.length &&
          init.arguments.length===1 && ts.isStringLiteral(init.arguments[0])) {
        const file = resolve(init.arguments[0].text)
        if (file) return {symbol:file+'#'+key,imported:true,declared:true}
      }
    }
    if (member(node) && node.expression.kind===ts.SyntaxKind.ThisKeyword) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : literal(node.argumentExpression)
      let owner = node.parent
      while (owner && (!fn(owner) || ts.isArrowFunction(owner))) owner = owner.parent
      if (typeof key!=='string' || !owner || !ts.isClassLike(owner.parent)) return
      const id = method(owner,node,key)
      if (id) return {symbol:id,declared:true}
    }
  }
  function table(node,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node), value = binding(n)
    if (value) return {registry:value.symbol,...(value.imported && {imported:true})}
    if (!ts.isIdentifier(n)) return
    const ref = symbol(n), d = ref?.valueDeclaration
    if (!d || !constant(d) || !d.initializer || reassigned.has(ref)) return
    const init = unwrap(d.initializer)
    if (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init)) {
      const id = declarations.get(d)?.id
      if (id) return {registry:id}
    } else if (ts.isIdentifier(init) || member(init)) return table(init,depth+1)
  }
  function value(node,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node)
    const direct = binding(n)
    if (direct) return direct
    if (fn(n)) {
      const id = declarations.get(n)?.id
      if (id) return {symbol:id}
    }
    if (ts.isIdentifier(n)) {
      const ref = symbol(n), decl = ref?.valueDeclaration
      if (!decl || reassigned.has(ref)) return
      if (ts.isParameter(decl) && !decl.dotDotDotToken && ts.isIdentifier(decl.name)) {
        const owner = declarations.get(decl.parent)?.id
        const index = parameters(decl.parent).indexOf(decl)
        if (owner && index>=0) return {owner,index}
      }
      if (constant(decl) && ts.isIdentifier(decl.name)) return value(decl.initializer,depth+1)
    }
    if (member(n)) {
      const source = table(n.expression)
      if (source) return {...source,channel:'property',...(ts.isElementAccessExpression(n) ?
        selector(n.argumentExpression) : {key:n.name.text})}
    }
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression)
      const called = binding(callee)
      if (called) return {result:called.symbol,...(called.imported && {imported:true})}
      if (operationAt(n)?.method==='get') {
        const source = table(callee.expression)
        if (source) return {...source,channel:'entry',requiresMethod:'get',...selector(n.arguments[0],true)}
      }
    }
  }
  const payload = node=>value(node) ?? fields?.reference(node)
  function store(n,from,ref,key,input,channel='property') {
    if (ref) emit(n,from,'store',payload(input),{to:ref.registry,channel,
      ...(channel==='entry' && ts.isCallExpression(n) && {requiresMethod:'set'}),...(ref.imported && {imported:true}),...key})
  }
  // Follow the object being accessed, not the member value. A parameter
  // can be forwarded through a const alias before the first property use.
  const K = ts.SyntaxKind
  const primitiveKinds = new Set([K.StringKeyword,K.NumberKeyword,K.BooleanKeyword,K.BigIntKeyword,
    K.SymbolKeyword,K.UndefinedKeyword,K.NeverKeyword,K.VoidKeyword])
  function primitive(type) {
    return type && (primitiveKinds.has(type.kind) || ts.isLiteralTypeNode(type) ||
      ts.isParenthesizedTypeNode(type) && primitive(type.type) ||
      ts.isUnionTypeNode(type) && type.types.every(primitive))
  }
  function receiver(node,reading,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node), direct = binding(n)
    if (direct) return direct.imported || states.has(direct.symbol) ? direct : undefined
    if (ts.isIdentifier(n)) {
      const ref = symbol(n), d = ref?.valueDeclaration
      if (!d || reassigned.has(ref)) return
      // Primitive metadata such as string length is not a resource lookup.
      if (ts.isParameter(d)) return reading && primitive(d.type) ? undefined : value(n)
      if (constant(d) && ts.isIdentifier(d.name)) return receiver(d.initializer,reading,depth+1)
    }
    if (member(n)) return receiver(n.expression,reading,depth+1)
    if (ts.isCallExpression(n)) return value(n)
  }
  function property(n,from) {
    const node = outer(n), p = node.parent
    // A property used as the callee belongs to the invocation. In a
    // longer property chain only the final operation gets an observation.
    if ((member(p) || ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression===node ||
        ts.isTaggedTemplateExpression(p) && p.tag===node || ts.isPartOfTypeNode(n)) return
    const action = write(node), site = action?.site ?? node
    const base = receiver(n.expression,!action)
    if (!base) return
    emit(site,from,'receiver',base,{operation:{
      kind:action ? 'write':'read',method:action?.method ?? (ts.isElementAccessExpression(n) ? '[]':'.'),
      certainty:'open',expression:site.getText().slice(0,360)
    }})
  }
  function visit(n,from) {
    if (member(n)) property(n,from)
    else if (ts.isVariableDeclaration(n) && n.initializer && constant(n) && ts.isIdentifier(n.name)) {
      const source = table(n.name)
      if (!source) return
      const init = unwrap(n.initializer)
      if (ts.isObjectLiteralExpression(init)) {
        for (const p of init.properties) {
          if (!p.name) continue
          const key = ts.isComputedPropertyName(p.name) ? selector(p.name.expression) :
            ts.isIdentifier(p.name) ? {key:p.name.text} : selector(p.name)
          if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p))
            store(p,from,source,key,ts.isMethodDeclaration(p) ? p : p.initializer ?? p.name)
        }
      } else if (ts.isArrayLiteralExpression(init)) {
        for (const [i,element] of init.elements.entries()) {
          if (ts.isSpreadElement(element)) break
          store(element,from,source,{key:String(i)},element)
        }
      } else if (['Map','WeakMap'].includes(declarations.get(n)?.protocol) && init.arguments?.length) {
        const entries = unwrap(init.arguments[0])
        if (ts.isArrayLiteralExpression(entries)) for (const element of entries.elements) {
          const pair = unwrap(element)
          if (ts.isArrayLiteralExpression(pair) && pair.elements.length>=2 && !ts.isSpreadElement(pair.elements[0]))
            store(pair,from,source,selector(pair.elements[0],true),pair.elements[1],'entry')
        }
      }
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind===ts.SyntaxKind.EqualsToken && member(unwrap(n.left))) {
      const target = value(unwrap(n.left))
      if (target?.registry) store(n,from,target,target.key===undefined ? {} : {key:target.key},n.right)
    } else if (fn(n)) {
      for (const [index,p] of parameters(n).entries()) {
        if (p.initializer && ts.isIdentifier(p.name)) emit(p,from,'default',payload(p.initializer),{to:from,index})
      }
      if (ts.isArrowFunction(n) && !ts.isBlock(n.body) && !n.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword))
        emit(n.body,from,'result',payload(n.body))
    } else if (ts.isReturnStatement(n) && n.expression) {
      let owner = n.parent
      while (owner && !fn(owner)) owner = owner.parent
      if (owner && !owner.asteriskToken && !owner.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword))
        emit(n,from,'result',payload(n.expression))
    } else if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression), target = value(callee)
      const operation = operationAt(n)
      if (target && (!target.symbol || target.declared) && (!operation || target.imported)) emit(n,from,'invoke',target)
      if (member(callee)) {
        const base = value(callee.expression)
        if (base?.owner) {
          const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : literal(callee.argumentExpression)
          emit(n,from,['call','apply'].includes(name) ? 'invoke':'receiver',base)
        }
        if (operation?.method==='set' && n.arguments.length>=2 &&
            !ts.isSpreadElement(n.arguments[0]))
          store(n,from,table(callee.expression),selector(n.arguments[0],true),n.arguments[1],'entry')
      }
      for (const [index,arg] of n.arguments.entries()) {
        if (ts.isSpreadElement(arg)) break
        emit(n,from,'argument',payload(arg),{index,
          ...(target?.symbol && {to:target.symbol,...(target.imported && {imported:true})})})
      }
    }
  }
  return {visit,rows}
}
