import { compare, digest, siteOf } from './util.mjs'

// A base declaration supplies a possible implementation only for a named
// instance lookup. Never add it to the export table, or treat it as an
// object entry, a constructor invocation or an unconditional direct call.
export function memberLineage({language,symbols,resolve,conflicts,makeDependency,facts}) {
  const links = new Map(), paths = new Map()
  for (const {ir} of language.values()) for (const row of ir.syntax?.bases ?? [])
    links.set(row.owner,row)
  if (!links.size) return {conflicts}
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
  for (const {owner,slots} of links.values()) for (const id of slots ?? []) {
    direct ??= makeDependency()
    files ??= new Map(facts.files.map(f=>[f.file,f.hash]))
    const {owners,unknown,truncated} = path(owner)
    const s = symbols.get(id), member = s.slot.member, updates = []
    for (const type of owners) {
      for (const {row} of conflicts([{owner:type,members:[member]}])) {
        // The field's own declaration and other in-class initializers
        // are already in the class body. Only actual patches add inputs.
        if (row && !row.shadow) updates.push([type,row.key,signature(row.from)])
      }
    }
    const basis = digest([[...owners].map(signature),unknown,updates,
      truncated ? (fallback ??= digest([...files].sort(([a],[b])=>compare(a,b)))) : null])
    seals.push({s,basis})
  }
  for (const {s,basis} of seals) s.slot = {...s.slot,basis}

  function* guarded(guards,origins) {
    yield* conflicts(guards)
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
          if (conflict.row?.shadow) yield conflict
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
