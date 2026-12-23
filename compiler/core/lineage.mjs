import { compare, digest, group, hash, siteOf } from './util.mjs'
import { memberReplacements } from './methods.mjs'

// A base declaration supplies a possible implementation only for a named
// instance lookup. Never add it to the export table, or treat it as an
// object entry, a constructor invocation or an unconditional direct call.
export function memberLineage({language,symbols,resolve,makeDependency,facts,replacements,inputs,members}) {
  const links = new Map(), paths = new Map()
  for (const {ir} of language.values()) for (const row of ir.syntax?.bases ?? [])
    links.set(row.owner,row)
  function path(start) {
    if (paths.has(start)) return paths.get(start)
    const owners = new Set([start])
    let unknown, truncated
    for (const id of owners) {
      const row = links.get(id)
      if (!row) break
      const target = resolve(row.base,row.imported), base = symbols.get(target)
      if (base?.kind!=='type' || base.plugin!==symbols.get(id)?.plugin || owners.has(target) || owners.size>=32) {
        unknown = row.base
        truncated = owners.size>=32
        break
      }
      owners.add(target)
    }
    const result = {owners,unknown,truncated}
    paths.set(start,result)
    return result
  }

  const conflicts = memberReplacements(replacements,symbols,resolve,facts,inputs,members,
    (owner,depth)=>[...path(owner).owners][depth])
  if (!links.size) return {conflicts}

  // Even a base with no methods may install an own property, change
  // the receiver, or acquire a descriptor after the class is defined.
  // Seal the provider bodies and matching writes before computing any
  // downstream evidence. Keep trivia and unrelated properties out.
  let direct, files, fallback
  const signature = id=>{
    const file = id.split('#')[0]
    return [id,language.get(file)?.ir.syntax?.scopes[id] ?? files.get(file),direct(id,file)]
  }
  const seals = []
  for (const {owner,slots,protocol} of links.values()) for (const id of slots ?? []) {
    direct ??= makeDependency()
    files ??= new Map(facts.files.map(f=>[f.file,f.hash]))
    const {owners,unknown,truncated} = path(owner)
    const s = symbols.get(id), member = s.slot.member, updates = []
    if (protocol) for (const {row} of conflicts([{owner,protocol,members:[member]}]))
      updates.push([protocol,row.key,signature(row.from)])
    for (const type of owners) {
      for (const {row} of conflicts([{owner:type,members:[member]}])) {
        // The field's own declaration and other in-class initializers
        // are already in the class body. Only actual patches add inputs.
        if (row && (!row.shadow || row.viaParameter)) updates.push([type,row.key,signature(row.from)])
      }
    }
    const basis = digest([[...owners].map(signature),unknown,updates,
      truncated ? (fallback ??= digest([...files].sort(([a],[b])=>compare(a,b)))) : null])
    seals.push({s,basis})
  }
  for (const {s,basis} of seals) s.slot = {...s.slot,basis}

  function* guarded(guards,origins) {
    const shadows = new Set()
    for (const conflict of conflicts(guards)) {
      if (conflict.row?.shadow) shadows.add(conflict.row)
      yield conflict
    }
    for (const guard of guards) {
      if (guard.operator || guard.protocol) continue
      const type = resolve(guard.owner,guard.imported)
      if (!links.has(type)) continue
      const {owners,unknown} = path(type)
      if (unknown) yield {owner:unknown}
      for (const owner of owners) {
        origins?.add(owner)
        if (owner===type) continue
        // An overriding declaration takes precedence over an ancestor's
        // prototype method. Instance shadows still affect every level.
        for (const conflict of conflicts([{owner,members:guard.members}]))
          if (conflict.row?.shadow && !shadows.has(conflict.row)) {
            shadows.add(conflict.row)
            yield conflict
          }
      }
    }
  }
  function inherited(id,key) {
    const row = links.get(id)
    if (!row || typeof key!=='string' || !key.trim() || row.except.includes(key) || path(id).unknown) return
    const value = {registry:row.base,key,...(row.imported && {imported:true})}
    return {...siteOf(row),from:row.file+'#<module>',kind:'store',to:id,key,value,
      guards:[{owner:id,members:[key]}]}
  }
  return {conflicts:guarded,inherited}
}

// Match the argument to a single, independently observed invocation.
// Following a type registry may cross several class declarations. Do not
// apply this to general callback tables, defaults, mutable registrations,
// competing uses at the same site, or a target supplied by a resolution.
export function* instanceInputs({indirect,uses,point,follow,resolve,symbols,facts}) {
  const args = group(indirect,point), sites = new Map()
  for (const u of facts.uncertainties) {
    if (u.subject.kind!=='call' || u.kind==='conditional-inactive' ||
        !['may-call','unknown-effect'].includes(u.subject.effectBound) ||
        u.evidence.dispatchGuards || u.evidence.candidateSetClosed) continue
    const key = point({...u.site,from:u.enclosing})
    if (uses.has(key)) sites.set(key,sites.has(key) ? null : u)
  }
  // Index the invocation even if no argument row survived extraction.
  // Its absence can revoke completeness but cannot create an argument.
  for (const [key,u] of sites) {
    const matches = uses.get(key)
    if (!u || matches.length!==1) continue
    const [{kind,value,expressionHash,alternatives,guards}] = matches
    if (kind!=='invoke' || alternatives || !expressionHash ||
        (u.reason.expressionHash ?? (u.reason.expression && hash(u.reason.expression)))!==expressionHash) continue
    const [site] = matches
    if (value.symbol && value.declared) {
      const flow = follow(value,'invoke',undefined,undefined,undefined,undefined,undefined,guards)
      if (flow?.declared && !flow.truncated && !flow.consumption && flow.targets.length===1)
        yield {site,to:flow.targets[0],arguments:[]}
      continue
    }
    if (guards || !value.registry || value.channel || typeof value.key!=='string' || value.requiresMethod) continue
    const owner = resolve(value.registry,value.imported)
    if (symbols.get(owner)?.kind!=='type') continue
    const flow = follow(value,'invoke')
    if (!flow?.declared || flow.truncated || flow.consumption || flow.targets.length!==1 ||
        !flow.steps.length || flow.steps[0].to!==owner || flow.steps.at(-1).source!==flow.targets[0]) continue
    if (!flow.steps.every((s,i)=>s.kind==='store' && !s.channel && s.selected &&
        symbols.get(s.to)?.kind==='type' && (!i || s.to===flow.steps[i-1].source))) continue
    const [to] = flow.targets
    const rows = (args.get(key) ?? []).filter(row=>!row.declared && !row.guards && expressionHash===row.expressionHash)
    yield {site,to,origins:flow.origins,
      arguments:rows.map(row=>({...row,to,declared:true,dispatchDigest:flow.digest}))}
  }
}
