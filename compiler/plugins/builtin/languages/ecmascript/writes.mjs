// Property replacement changes what a method name means without rebinding
// its base identifier. Index all writes before resolving any use, since an
// enclosing function or a closure can execute in a different source order.
export function propertyWrites(ts,{mutations,unwrap,literal,symbol}) {
  const changed = new Map()
  const namespace = base=>'namespace:'+(base.targetFile ?? base.module)
  function replaced(id,name) {
    const keys = changed.get(id)
    return !!keys && (keys.has(undefined) || keys.has(name))
  }
  function bind(shape) {
    function record(receiver,key) {
      const base = shape(receiver)
      let id
      if (base.namespace && !base.chain.length) id = namespace(base)
      else if (base.target && !base.chain.length && !base.dynamic) id = base.target
      else if (!base.local && !base.module && base.chain.length===1 && base.chain[0].name==='prototype')
        id = 'prototype:'+base.root
      else if (ts.isIdentifier(unwrap(receiver))) id = symbol(unwrap(receiver))
      if (!id) return
      if (!changed.has(id)) changed.set(id,new Set())
      changed.get(id).add(key==='__proto__' ? undefined : key)
    }
    for (const n of mutations) {
      if (!ts.isCallExpression(n)) {
        record(n.expression,ts.isPropertyAccessExpression(n) ? n.name.text : literal(n.argumentExpression))
        continue
      }
      const method = unwrap(n.expression), target = unwrap(method.expression)
      if (!ts.isIdentifier(target) || !['Object','Reflect'].includes(target.text) ||
          symbol(target)?.declarations?.length) continue
      const key = ts.isPropertyAccessExpression(method) ? method.name.text : literal(method.argumentExpression)
      const [receiver,...args] = n.arguments
      if (key==='defineProperty' || target.text==='Reflect' && ['set','deleteProperty'].includes(key))
        record(receiver,literal(args[0]))
      else if (key==='setPrototypeOf') record(receiver)
      else if (target.text==='Object' && ['assign','defineProperties'].includes(key)) {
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
  return {bind,replaced,namespace}
}
