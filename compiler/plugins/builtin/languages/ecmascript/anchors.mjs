// Expression shapes keep literal arguments and lexical origins. Only const
// identifiers are followed. Branches, computed names and parameters stay open.
export function shapes(ts, ast, bindings) {
  const { unwrap,symbol,member,constant,literal,reassigned,writes } = ast
  const dynamic = n => ({ kind:'dynamic',expr:n.getText().slice(0,240) })
  let remaining
  function argument(n, depth) {
    const value = literal(n)
    if (value !== undefined) return { kind:'literal', value }
    if (depth > 24 || --remaining < 0) return dynamic(n)
    if (ts.isObjectLiteralExpression(n)) {
      const fields = {}
      for (const prop of n.properties) {
        if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop))
          fields[prop.name.getText()] = argument(prop.initializer ?? prop.name,depth+1)
        else return dynamic(n)
      }
      return { kind:'object',fields }
    }
    if (ts.isIdentifier(n) || member(n) || ts.isNewExpression(n) || ts.isCallExpression(n)) {
      const value = shape(n,depth+1)
      if (value.target || value.module || value.parameter && value.chain.length)
        return { kind:'binding', ...value }
    }
    return dynamic(n)
  }
  function shape(node,depth = 0) {
    const n = unwrap(node)
    if (depth > 32 || --remaining < 0) return { root:'?',chain:[],dynamic:true }
    if (ts.isIdentifier(n)) {
      const ref = symbol(n), binding = bindings.get(ref)
      const decl = ref?.valueDeclaration
      // Rebinding invalidates the target, not the lexical kind of the
      // declaration. Keep parameter and function dispatch boundaries stable.
      if (reassigned.has(ref) || !ref && ast.globals.has(n.text))
        return {root:n.text,chain:[],local:true,mutable:!decl || ts.isVariableDeclaration(decl),
          ...(decl && ts.isParameter(decl) && {parameter:true})}
      if (binding) return { root:n.text, chain:[], ...binding }
      if (decl && constant(decl) && decl.initializer && ts.isIdentifier(decl.name)) {
        const source = shape(decl.initializer,depth+1)
        return { ...source,alias:n.text }
      }
      return { root:n.text,chain:[], ...(decl && { local:true,
        mutable:ts.isVariableDeclaration(decl), parameter:ts.isParameter(decl) }) }
    }
    if (ts.isConditionalExpression(n)) {
      const choices = [n.whenTrue,n.whenFalse].map(branch => shape(branch,depth+1))
      const choicesById = new Set(choices.flatMap(c => c.target && !c.chain.length ? [c.target] : c.possibleTargets ?? []))
      const closed = choicesById.size<=16 && choices.every(c=>!c.chain.length &&
        (c.kind==='function' && c.target && !c.targetFile || c.closed))
      // A computed member may identify its module without identifying an
      // export. Keep it separate from candidate targets, including when the
      // same import is used by a different, already linked call.
      const files = new Set(choices.flatMap(c=>c.targetFile ? [c.targetFile] : c.dispatchFiles ?? []))
      return {root:'?',chain:[],dynamic:true,possibleTargets:[...choicesById],closed,
        ...(!closed && {dispatchFiles:[...files].sort()})}
    }
    if (member(n)) {
      const base = shape(n.expression,depth+1)
      const name = ts.isPropertyAccessExpression(n) ? n.name.text : literal(n.argumentExpression)
      if (typeof name !== 'string') return { ...base,dynamic:true,chain:[...base.chain,{name:null}] }
      if (base.namespace && !base.chain.length) {
        const { namespace, ...rest } = base
        if (writes.replaced(writes.namespace(base),name))
          return {...rest,dynamic:true,mutable:true,chain:[{name}]}
        return { ...rest,imported:name, ...(base.targetFile && {target:base.targetFile + '#' + name}) }
      }
      return { ...base,chain:[...base.chain,{name}] }
    }
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const callee = shape(n.expression,depth+1)
      if (callee.commonDefault && callee.namespace && callee.targetFile && !callee.chain.length)
        callee.target = callee.targetFile+'#default'
      const chain = [...callee.chain]
      let last = chain.at(-1)
      if (!last || last.args) last = { name:last ? '()' : callee.imported ?? callee.root }
      else chain.pop()
      chain.push({ ...last,args:[...(n.arguments ?? [])].map(a => argument(a,depth+1)),
        ...(ts.isNewExpression(n) && { construct:true }) })
      return { ...callee,chain,direct:callee.chain.length === 0 }
    }
    return { root:n.getText().slice(0,100),chain:[],dynamic:true }
  }
  return n => { remaining = 256; return shape(n) }
}
