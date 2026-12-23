import { issue } from '../../../../core/facts.mjs'
import { iterableConsumers } from './iterable-consumers.mjs'

// Generator setup evaluates the parameters. Iteration evaluates the body.
// Instance fields run at construction, while static fields and computed keys
// run when the class is defined. Keep these phases in distinct lexical scopes.
export function deferredScopes(ts,ast,{classes,declarations,ids,ir,location,source}) {
  const {constant,fn,literal,member,reassigned,symbol,unwrap,writes} = ast
  const scopes = new Map(), constructors = new Map(), registrations = []
  const prefix = source.fileName+'#'
  function scope(node,name,inlineIn) {
    let id = prefix+name, count = 1
    while (ids.has(id)) id = prefix+name+'@'+(++count)
    ids.add(id)
    ir.symbols.push({...location(node),id,name:id.slice(prefix.length),kind:'function',...(inlineIn && {inlineIn})})
    return id
  }
  for (const [node,item] of declarations) if (fn(node) && node.asteriskToken) {
    const id = scope(node.body,item.id.slice(prefix.length)+'.<body>',item.id)
    scopes.set(node.body,id)
    const key = node.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword) ? 'async' : 'sync'
    // Store the resumable body on the producer's iterator channel. A caller
    // can be in a separately cached module and use a re-exported name.
    registrations.push({...location(node.body),from:item.id,kind:'store',to:item.id,channel:'iterator',key,
      value:{symbol:id,declared:true}})
  }
  function executable(node) {
    if (fn(node)) return false
    return ts.isCallExpression(node) || ts.isNewExpression(node) || member(node) || ts.forEachChild(node,executable)
  }
  for (const cls of classes) {
    for (const field of cls.members) {
      if (!ts.isPropertyDeclaration(field) || !field.initializer ||
          field.modifiers?.some(m=>m.kind===ts.SyntaxKind.StaticKeyword) || !executable(field.initializer)) continue
      if (!constructors.has(cls)) {
        const variable = ts.isVariableDeclaration(cls.parent) && cls.parent.name
        const name = variable && ts.isIdentifier(variable) ? variable.text : cls.name?.text ?? '<class>'
        constructors.set(cls,scope(cls,name+'.<initializers>'))
      }
      scopes.set(field.initializer,constructors.get(cls))
    }
  }
  function origin(expr,depth=0) {
    if (!expr || depth>12) return
    const n = unwrap(expr)
    if (!ts.isIdentifier(n)) return n
    const ref = symbol(n)
    if (ref?.declarations?.length!==1 || reassigned.has(ref)) return
    const [decl] = ref.declarations
    if (constant(decl) && ts.isIdentifier(decl.name)) return origin(decl.initializer,depth+1)
    if (ts.isClassLike(decl)) return decl
  }
  function enclosing(node) {
    for (let p=node;p;p=p.parent) {
      if (scopes.has(p)) return scopes.get(p)
      if (fn(p)) return declarations.get(p)?.id
    }
    return prefix+'<module>'
  }
  const builtin = iterableConsumers(ts,ast,{source,location,enclosing,registrations})
  function candidate(n,value,from) {
    if (ts.isNewExpression(n) && constructors.size) {
      const cls = origin(n.expression)
      if (constructors.has(cls) && !ts.getDecorators(cls)?.length)
        return {value:{symbol:constructors.get(cls),declared:true}}
    }
    let iterator, syncOnly, consumerProtocol
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const method = unwrap(n.expression)
      const key = member(method) && (ts.isPropertyAccessExpression(method) ? method.name.text : literal(method.argumentExpression))
      if (key==='next' && ts.isCallExpression(n)) iterator = method.expression
      else {
        const target = builtin(n)
        if (!target) return
        iterator = target.iterator
        syncOnly = target.syncOnly
        consumerProtocol = target.consumerProtocol
      }
    } else if (ts.isVariableDeclaration(n) && ts.isArrayBindingPattern(n.name) && n.name.elements.length) {
      iterator = n.initializer
      syncOnly = true
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind===ts.SyntaxKind.EqualsToken &&
        ts.isArrayLiteralExpression(unwrap(n.left)) && unwrap(n.left).elements.length) {
      iterator = n.right
      syncOnly = true
    } else if (ts.isForOfStatement(n)) {
      iterator = n.expression
      syncOnly = !n.awaitModifier
    } else if (ts.isSpreadElement(n)) {
      iterator = n.expression
      syncOnly = true
    } else if (ts.isYieldExpression(n) && n.asteriskToken) {
      iterator = n.expression
      let owner = n.parent
      while (owner && !fn(owner)) owner = owner.parent
      syncOnly = !owner?.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword)
    }
    if (!iterator) return
    const ref = writes.lexical(iterator), input = unwrap(iterator)
    const collects = consumerProtocol || ts.isVariableDeclaration(n) || ts.isBinaryExpression(n)
    function unresolved() {
      ir.uncertainties.push(issue('dynamic-dispatch',location(n),
        'Iteration may use a different input or advance method',{enclosing:from,expression:n.getText().slice(0,360)}))
    }
    if (writes.replaced(ref,'next') || ref && reassigned.has(ref) || ts.isSpreadElement(input))
      return collects ? unresolved() : undefined
    // The linker decides whether a parameter was supplied an iterator.
    // Merely passing a generator function must not execute its body.
    const receiver = value(iterator)
    if (!receiver?.result && !receiver?.owner && !receiver?.registry) {
      if (collects) {
        const decl = ref?.valueDeclaration, initial = origin(input) ?? input
        if (ts.isConditionalExpression(initial) || ts.isCallExpression(initial) || ts.isAwaitExpression(initial) ||
            decl && ts.isVariableDeclaration(decl) && !constant(decl)) unresolved()
      }
      return
    }
    const source = receiver.result && origin(iterator)
    return {value:receiver,channel:'iterator',...(syncOnly && {key:'sync'}),...(consumerProtocol && {consumerProtocol}),
      ...(source && ts.isCallExpression(source) && enclosing(source)===from && {producerSite:location(source)}),
      expression:n.getText().slice(0,360)}
  }
  // Both a deferred consumer and a resource operation may refer to an
  // earlier, immutable local. Neither can borrow a call from another scope.
  function producer(input,from,derived) {
    let n=origin(input)
    for (let depth=0;n && ts.isCallExpression(n) && depth<=12;depth++) {
      if (enclosing(n)!==from) return
      const path=derived(n)
      if (!path) return {producerSite:location(n)}
      n=origin(path.base)
    }
  }
  return {scopes,candidate,registrations,producer}
}
