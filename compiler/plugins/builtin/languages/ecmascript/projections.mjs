// A destructured name denotes the selected value, not the object holding it.
// Follow only single, immutable bindings with statically known property names.
export function selections(ts,ast) {
  const {constant,member,reassigned,symbol,unwrap} = ast
  function key(node) {
    if (ts.isComputedPropertyName(node)) {
      const key = unwrap(node.expression)
      if (ts.isStringLiteralLike(key)) return key.text
    } else if (ts.isStringLiteralLike(node) || ts.isIdentifier(node)) return node.text
  }
  function source(node,root,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node), direct = root(n)
    if (direct) return {direct,path:[]}
    if (member(n)) {
      const name = ts.isPropertyAccessExpression(n) ? key(n.name) : ast.literal(n.argumentExpression)
      if (typeof name!=='string') return
      const result = source(n.expression,root,depth+1)
      if (result) { result.path.push(name); return result }
    }
    if (!ts.isIdentifier(n)) return
    const ref = symbol(n), d = ref?.valueDeclaration
    if (!d || ref.declarations?.length!==1 || reassigned.has(ref)) return
    if (constant(d) && ts.isIdentifier(d.name) && d.end<=n.pos)
      return source(d.initializer,root,depth+1)
    if (!ts.isBindingElement(d) || d.end>n.pos) return
    const path = []
    let element = d
    while (ts.isBindingElement(element)) {
      if (element.initializer || element.dotDotDotToken || !ts.isObjectBindingPattern(element.parent)) return
      const name = key(element.propertyName ?? element.name)
      if (!name || depth+path.length>=12) return
      path.unshift(name)
      element = element.parent.parent
    }
    const parameter = ts.isParameter(element) && !element.dotDotDotToken && root(element)
    const result = constant(element) ? source(element.initializer,root,depth+path.length+1) :
      parameter ? {direct:parameter,path:[]} : undefined
    if (result) { result.path.push(...path); return result }
  }
  return {key,source}
}

// A projected argument has a different identity from its containing object.
// Keep the numeric argument position and each key in the selector. This
// also distinguishes a direct parameter from one destructured at the same
// position. Only concrete container declarations seed the worklist.
export function projectedArguments(ts,ast,{declarations,fields,parameters,emit}) {
  const {source} = selections(ts,ast)
  const calls = new Map(), queue = [], seen = new Set(), patches = new Map()
  const origins = new WeakMap()
  const indexOf = (index,path)=>JSON.stringify([index,...path])
  const keyOf = (owner,index)=>JSON.stringify([owner,index])
  function parameter(n) {
    let p = n
    if (ts.isIdentifier(n)) {
      const ref = ast.symbol(n)
      if (!ref || ast.reassigned.has(ref) || ref.declarations?.length!==1) return
      p = ref.valueDeclaration
    }
    if (!p || !ts.isParameter(p) || p.dotDotDotToken) return
    const owner = declarations.get(p.parent)?.id
    const index = parameters(p.parent).indexOf(p)
    if (owner && index>=0) return {owner,index,...(!p.initializer && {stable:true})}
  }
  function originOf(node) {
    if (!origins.has(node)) origins.set(node,source(node,parameter))
    return origins.get(node)
  }
  function selection({owner,index,stable},path) {
    if (patches.size) for (let i=0;i<path.length;i++)
      if (replaced({owner,index:indexOf(index,path.slice(0,i))},path[i])) return
    return {owner,index:indexOf(index,path),...(stable && {stable:true})}
  }
  function selected(node) {
    const origin = originOf(node)
    if (origin?.path.length) return selection(origin.direct,origin.path)
  }
  ast.writes.each((receiver,key)=>{
    const origin = originOf(receiver)
    if (!origin) return
    const {direct:{owner,index},path} = origin
    const id = keyOf(owner,indexOf(index,path))
    if (!patches.has(id)) patches.set(id,new Set())
    patches.get(id).add(key==='__proto__' ? undefined : key)
  })
  function replaced(base,method) {
    const names = patches.get(keyOf(base.owner,base.index))
    return names?.has(undefined) || names?.has(method)
  }
  function project({node,from,index,destination},path,value) {
    const selector = indexOf(index,path)
    emit(node,from,'argument',value,{index:selector,...destination})
    const owner = destination.to, key = keyOf(owner,selector)
    if (!destination.imported && !seen.has(key)) {
      seen.add(key)
      queue.push({owner,index,path})
    }
  }
  function argument(node,arg,from,index,destination) {
    if (!destination.to) return
    const call = {node,from,index,destination}
    const field = fields?.lookup(arg)
    if (field?.children) {
      const add = (item,path)=>{
        if (item.children) for (const [name,child] of item.children) add(child,[...path,name])
        else if (item.data.protocol) project(call,path,{symbol:item.id,declared:true})
      }
      add(field,[])
      return true
    }
    const input = originOf(arg)
    if (!input) return
    const key = keyOf(input.direct.owner,input.direct.index)
    if (!calls.has(key)) calls.set(key,[])
    calls.get(key).push({...call,...input})
  }
  function finish() {
    // Forward only the unconsumed suffix. Each hop either keeps or shortens
    // a known path, so recursive helpers cannot manufacture more keys.
    for (const {owner,index,path} of queue) {
      for (const call of calls.get(keyOf(owner,index)) ?? []) {
        if (call.path.length>=path.length || !call.path.every((k,i)=>k===path[i])) continue
        const value = selection(call.direct,path)
        if (value) project(call,path.slice(call.path.length),value)
      }
    }
  }
  return {selected,argument,finish,replaced}
}
