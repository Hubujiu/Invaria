import { group } from '../../../core/util.mjs'

const verbs = new Set(['save','delete'])

// A manager or a QuerySet can use storage without a model field. Keep
// these uses attached to the selected method, never to all methods with
// the same name. A possible route broadens review, but proves no access.
export function bindStoreCalls(facts,declared,stores,mutated,forwarded) {
  if (!declared.size) return
  const anchors = facts.anchors.filter(a=>a.plugin==='lang-python')
  const attributes = new Map(anchors.filter(a=>a.bases).map(a=>[a.symbolId,a.attributes]))
  const calls = group(anchors.filter(a=>a.kind==='call-anchor'),a=>a.from)
  const parameters = group(anchors.filter(a=>a.kind==='call-anchor' && a.parameter &&
    a.chain.length===1 && verbs.has(a.chain[0].name)),a=>a.from)
  const functions = new Set(facts.symbols.filter(s=>s.plugin==='lang-python' && s.kind==='function').map(s=>s.id))
  const routes = new Map()
  function receiver(ref,steps) {
    if (!ref?.chain) return
    const local = declared.get(ref.aliasTarget)
    const id = local ? ref.aliasTarget : ref.target
    if ((declared.has(id) || forwarded.has(id)) && ref.chain.length===(local?.value.chain.length ?? 0)+steps) return id
  }
  function note(uses,from,method,key,indirect=false) {
    if (!key) return
    const origin = forwarded.get(key) ?? key
    const storage = stores.has(origin) ? origin : null
    uses.push({from,method,storage,...((indirect || !storage || origin!==key) && {incomplete:true})})
  }
  function argumentsOf(uses,id,invocation,bound) {
    for (const call of parameters.get(id) ?? []) {
      // A supplied argument takes precedence even when its own origin is
      // unknown. A passed instance can be rebound inside the callee.
      const index = call.parameterIndex-(bound?1:0)
      const arg = invocation?.kwargs?.[call.root] ?? invocation?.args?.[index] ?? call.parameterDefault
      note(uses,id,call.chain[0].name,receiver(arg,0),true)
    }
  }
  function inspect(id) {
    if (routes.has(id)) return routes.get(id)
    const uses = [], helpers = new Set()
    const owner = id.lastIndexOf('.')>id.lastIndexOf('#') && id.slice(0,id.lastIndexOf('.'))
    for (const call of calls.get(id) ?? []) {
      const first = call.chain[0], last = call.chain.at(-1)
      const bound = owner && call.parameterIndex===0 && !first.rootCall
      if (verbs.has(last.name) && !last.rootCall) {
        note(uses,id,last.name,receiver(call,1),mutated.has(call.aliasTarget))
        // An instance or descriptor may replace the class attribute.
        // Keep its declared origin for review without proving dispatch.
        if (bound && call.chain.length===2 && !first.args)
          note(uses,id,last.name,receiver(attributes.get(owner)?.[first.name],0),true)
        for (const key of call.receiverChoices ?? [])
          if (declared.has(key) || forwarded.has(key)) note(uses,id,last.name,key,true)
      }
      if (first.rootCall && first.name==='getattr' && call.chain.length===2 && last.name==='()' &&
          !call.target && !call.local && !call.module && !call.dynamic) {
        const name = first.args[1]?.value ?? '*'
        if (name==='*' || verbs.has(name)) note(uses,id,name,receiver(first.args[0],0),true)
      }
      if (call.chain.length!==1) continue
      const helper = bound ? owner+'.'+first.name : first.rootCall && (facts.exports[call.target] ?? call.target)
      if (!functions.has(helper)) continue
      helpers.add(helper)
      argumentsOf(uses,helper,first,bound)
    }
    const result = {uses,helpers}
    routes.set(id,result)
    return result
  }
  for (const u of facts.uncertainties) {
    if (u.plugin!=='fw-django-orm' || u.subject.effectBound!=='may-write') continue
    const roots = new Set(u.evaluationProviders)
    let invocation
    if (!u.subject.evaluation && u.providerSymbols?.length) {
      const matches = calls.get(u.enclosing)?.filter(a=>a.line===u.site.line && a.column===u.site.column &&
        a.end===u.site.end && a.expression===u.reason.expression)
      if (matches?.length!==1) continue
      invocation = matches[0].chain.at(-1)
      for (const symbol of u.providerSymbols) {
        const key = symbol+'.'+invocation.name
        if (functions.has(key)) roots.add(key)
      }
    }
    // One direct helper hop, including a self.method call. A transitive
    // search would attribute unrelated activity to the selected method.
    const visited = new Set(roots)
    for (const id of roots) for (const child of inspect(id).helpers) visited.add(child)
    const uses = [...visited].flatMap(id=>inspect(id).uses)
    for (const id of roots) argumentsOf(uses,id,invocation,true)
    if (uses.length) u.storageUses = uses
  }
}
