// Property replacement changes what a method name means without rebinding
// its base identifier. Index all writes before resolving any use, since an
// enclosing function or a closure can execute in a different source order.
export function propertyWrites(ts,{mutations,mutators,unwrap,literal,symbol,constant,reassigned,walk,fn,globals},source) {
  const changed = new Map()
  const namespace = base=>'namespace:'+(base.targetFile ?? base.module)
  function replaced(id,name) {
    const keys = changed.get(id)
    return !!keys && (keys.has(undefined) || keys.has(name))
  }
  // A write to a const alias of a parameter changes the same object.
  function lexical(node,depth=0) {
    const n = unwrap(node)
    if (!ts.isIdentifier(n)) return
    const ref = symbol(n), d = ref?.valueDeclaration
    if (depth<12 && d && constant(d) && d.initializer && ts.isIdentifier(d.name) &&
        !reassigned.has(ref) && ts.isIdentifier(unwrap(d.initializer))) return lexical(d.initializer,depth+1)
    return ref
  }
  // A possibly overwritten alias cannot prove a call. Its initial value
  // and subsequent assignments can still disprove a method contract.
  const aliases = new Map(), inputs = new Map(), supplied = new Map()
  function add(index,name,value) {
    if (!value || !ts.isIdentifier(name)) return
    const ref = symbol(name)
    if (!ref) return
    if (!index.has(ref)) index.set(ref,[])
    index.get(ref).push(value)
  }
  if (mutations.length) walk(source,n=>{
    if (ts.isVariableDeclaration(n) || ts.isParameter(n)) add(aliases,n.name,n.initializer)
    else if (ts.isBinaryExpression(n) && [ts.SyntaxKind.EqualsToken,ts.SyntaxKind.AmpersandAmpersandEqualsToken,
      ts.SyntaxKind.BarBarEqualsToken,ts.SyntaxKind.QuestionQuestionEqualsToken].includes(n.operatorToken.kind))
      add(aliases,unwrap(n.left),n.right)
    else if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression)
      const d = ts.isIdentifier(callee) ? lexical(callee)?.valueDeclaration : callee
      const target = d && constant(d) && d.initializer ? unwrap(d.initializer) : d
      if (!target || !fn(target)) return
      const stable = !ts.isOptionalChain(n) && (!ts.isIdentifier(callee) ||
        !reassigned.has(symbol(callee)) && !reassigned.has(lexical(callee)))
      const offset = ts.getThisParameter(target) ? 1 : 0
      for (const [i,arg] of n.arguments.entries()) {
        const p = target.parameters[i+offset]
        if (!p || p.dotDotDotToken || ts.isSpreadElement(arg)) break
        add(inputs,p.name,arg)
        if (stable) {
          if (!supplied.has(p)) supplied.set(p,[])
          supplied.get(p).push(arg)
        }
      }
    }
  })
  function bind(shape) {
    function record(receiver,key) {
      const base = shape(receiver)
      const global = !base.target && !base.local && !base.module
      let id
      if (base.namespace && !base.chain.length) id = namespace(base)
      else if (base.target && !base.chain.length && !base.dynamic) id = base.target
      else if (global && base.chain.length===1 && base.chain[0].name==='prototype')
        id = 'prototype:'+base.root
      else if (global && base.root==='globalThis' && base.chain.length===2 &&
          base.chain[1].name==='prototype')
        id = 'prototype:'+base.chain[0].name
      else if (global && !base.chain.length && ['Object','Symbol','globalThis'].includes(base.root))
        id = 'builtin:'+base.root
      else if (global && base.root==='globalThis' && base.chain.length===1 && base.chain[0].name==='Symbol')
        id = 'builtin:Symbol'
      else id = lexical(receiver)
      if (!id) return
      if (!changed.has(id)) changed.set(id,new Set())
      changed.get(id).add(key==='__proto__' ? undefined : key)
    }
    each(record,true)
  }
  // The same assignment syntax can invalidate a named import, a built-in
  // namespace or an instance method. Each resolver supplies its own identity.
  function each(visit,includeArguments=false) {
    function record(receiver,key,assignment) {
      const pending = [receiver], seen = new Set()
      for (const node of pending) {
        const n = unwrap(node)
        visit(n,key,assignment,receiver)
        if (ts.isConditionalExpression(n)) pending.push(n.whenTrue,n.whenFalse)
        if (!ts.isIdentifier(n)) continue
        const ref = symbol(n)
        if (!ref || seen.has(ref)) continue
        seen.add(ref)
        for (const value of aliases.get(ref) ?? []) pending.push(value)
        // Only a static proof needs to exclude writes in another callee.
        // A field may still be an open candidate in a different invocation.
        if (includeArguments) for (const value of inputs.get(ref) ?? []) pending.push(value)
      }
    }
    for (const n of mutations) {
      if (!ts.isCallExpression(n)) {
        record(n.expression,ts.isPropertyAccessExpression(n) ? n.name.text : literal(n.argumentExpression),n)
        continue
      }
      const [target,key] = mutators.get(n)
      const [receiver,...args] = n.arguments
      if (key==='defineProperty' || target==='Reflect' && ['set','deleteProperty'].includes(key))
        record(receiver,literal(args[0]))
      else if (key==='setPrototypeOf') record(receiver)
      else if (target==='Object' && ['assign','defineProperties'].includes(key)) {
        for (const arg of args) {
          const source = unwrap(arg)
          if (!ts.isObjectLiteralExpression(source)) { record(receiver); break }
          for (const {name} of source.properties) {
            if (!name) record(receiver)
            else record(receiver,ts.isComputedPropertyName(name) ? literal(name.expression) : name.text)
          }
        }
      }
    }
  }
  // A global variable and the same property on globalThis share a binding.
  // Constructors must be invalidated before the declaration pass assigns
  // protocols. A parameter named globalThis has its own lexical symbol.
  each((receiver,key)=>{
    if (ts.isIdentifier(receiver) && receiver.text==='globalThis' &&
        !symbol(receiver)?.declarations?.length && typeof key==='string') globals.add(key)
  },true)
  return {bind,replaced,namespace,each,lexical,supplied}
}
