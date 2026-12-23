// A destructured name denotes the selected value, not the object holding it.
// Follow only single, immutable bindings with statically known property names.
export function selections(ts,ast,invalidating=false) {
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
    if (!d || reassigned.has(ref)) return
    // In a JS file the checker may also list each identifier at a
    // property assignment as a declaration of the object it mutates.
    // Retain those aliases for revocation only.
    if (ref.declarations?.length!==1 && !(invalidating && ref.declarations?.includes(d) &&
        ref.declarations.every(site=>site===d || ts.isIdentifier(site) &&
          (member(site.parent) && site.parent.expression===site ||
            ts.isCallExpression(site.parent) && site.parent.arguments[0]===site && ast.mutations.includes(site.parent))))) return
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

// A local function can replace a leaf or one of its methods through a
// containing object. Trace only straight-line mutations and synchronous
// calls. A later mutation must not erase a use preceding that call.
export function projectedWrites(ts,ast,{source,lookup,context,replace}) {
  const {fn,outer,reassigned,symbol,unwrap,writes} = ast
  const changes = new Map()
  function parameter(n) {
    if (ts.isIdentifier(n)) {
      const ref = symbol(n)
      if (ref?.declarations?.length!==1 || reassigned.has(ref)) return
      n = ref.valueDeclaration
    }
    if (n && ts.isParameter(n) && !n.dotDotDotToken && !n.initializer) return n
  }
  function statement(n) {
    const node = outer(n), p = node.parent
    if (ts.isArrowFunction(p) && p.body===node) return node
    if ((ts.isExpressionStatement(p) || ts.isReturnStatement(p)) && p.expression===node && ts.isBlock(p.parent))
      return p
  }
  function unconditional(owner,site) {
    if (!site || owner.asteriskToken || owner.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword)) return false
    if (site===owner.body) return true
    if (site.parent!==owner.body || !ts.isBlock(owner.body)) return false
    for (const s of owner.body.statements) {
      if (s===site) return true
      if (!ts.isExpressionStatement(s) && !ts.isVariableStatement(s) && !ts.isEmptyStatement(s)) break
    }
    return false
  }
  function trace(node,key,site,path=[],visited=new Map(),depth=0) {
    if (!site || depth>=12) return
    const input = source(node,parameter)
    const p = input?.direct
    if (!p || !unconditional(p.parent,site)) return
    const names = [...input.path,...path]
    if (names.length>12) return
    // Recursive forwarding can revisit a parameter through many call sites.
    // Resolve each distinct path once at its shortest depth so far.
    if (!visited.has(p)) visited.set(p,new Map())
    const paths = visited.get(p), selector = JSON.stringify(names)
    if (paths.get(selector)<=depth) return
    paths.set(selector,depth)
    for (const arg of writes.supplied.get(p) ?? []) {
      const call = statement(arg.parent)
      if (!call) continue
      let slot = lookup(arg)
      if (!slot) {
        trace(arg,key,call,names,visited,depth+1)
        continue
      }
      for (const name of names) slot = slot?.children?.get(name)
      if (!slot) continue
      const owner = context(call)
      if (owner && ts.isConstructorDeclaration(owner) && unconditional(owner,call)) replace(slot,key)
      else {
        if (!changes.has(slot)) changes.set(slot,[])
        changes.get(slot).push({call,key})
      }
    }
  }
  if (writes.supplied.size) writes.each((node,key,assignment,receiver)=>{
    if (node!==unwrap(receiver)) return
    const mutation = outer(assignment ?? receiver).parent
    if (assignment && ts.isBinaryExpression(mutation) && mutation.operatorToken.kind!==ts.SyntaxKind.EqualsToken) return
    trace(node,key==='__proto__' ? undefined : key,statement(mutation))
  })
  return function blocked(slot,method,node) {
    if (!changes.size) return false
    for (let item=slot;item;item=item.parent) {
      for (const {call,key} of changes.get(item) ?? []) {
        if (key!==undefined && key!==method || call.end>node.pos) continue
        for (let p=node;p && !fn(p);p=p.parent) if (p===call.parent) return true
      }
      method = item.data.slot.member
    }
    return false
  }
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
        else if (item.data.protocol && !fields.blocked(item,undefined,arg))
          project(call,path,{symbol:item.id,declared:true})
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
