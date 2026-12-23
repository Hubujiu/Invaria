import {bySite, compare, digest, siteOf, unique} from './util.mjs'
import {memberWrites} from './import-writes.mjs'

const key = (name,method)=>JSON.stringify([name,method])

// Declarations can be replaced without modifying the module that reads
// them. Index explicit type-member writes only after export resolution.
// This is separate from instance operations on a particular collection.
export function memberReplacements(rows,symbols,resolve,facts,inputs,members,ancestor) {
  const writes = new Map(), protocols = new Map()
  const positions = new Set()
  function add(owner,member,row) {
    const entry = key(owner,member)
    const at = JSON.stringify([entry,row.from,row.line,row.column,row.end,row.operator,row.shadow,row.preservedBy])
    if (positions.has(at)) return
    positions.add(at)
    if (!writes.has(entry)) writes.set(entry,[])
    writes.get(entry).push(row)
  }
  for (const {row,plugin} of [...rows].sort((a,b)=>bySite(a.row,b.row))) {
    const {symbol,imported} = row.value
    if (row.value.protocol) {
      const entry = key(plugin,row.value.protocol)
      if (!protocols.has(entry)) protocols.set(entry,[])
      protocols.get(entry).push(row)
    }
    if (!symbol) continue
    const owner = resolve(symbol,imported)
    if (symbols.get(owner)?.kind!=='type') continue
    const target = row.baseDepth ? ancestor(owner,row.baseDepth) : owner
    if (target) add(target,row.key,row)
  }
  // A helper can replace a member of the type it receives. The writer
  // and the argument need not be declared in the same module.
  for (const {owner,member,sites} of memberWrites(facts,inputs,symbols,resolve)) {
    for (const site of sites) add(owner,member==='*' ? undefined : member,
      {...siteOf(site),from:site.from,kind:'replace',value:{symbol:owner},key:member})
  }
  for (const {owner,member,sites,shadow} of members) {
    for (const site of sites) add(owner,member,
      {...siteOf(site),from:site.from,kind:'replace',value:{symbol:owner},key:member,viaParameter:true,
        ...(shadow && {shadow:true})})
  }
  return function* conflicts(guards) {
    let emitted
    for (const guard of guards) {
      const owner = resolve(guard.owner,guard.imported)
      if (guard.protocol) {
        for (const row of protocols.get(key(guard.plugin ?? symbols.get(owner)?.plugin,guard.protocol)) ?? [])
          if (!row.key || guard.members.includes(row.key)) yield {owner,row}
        continue
      }
      if (symbols.get(owner)?.kind!=='type') { yield {owner:guard.owner}; continue }
      for (const name of [undefined,...guard.members])
        for (const row of writes.get(key(owner,name)) ?? []) {
          // An explicit method call bypasses own properties on the
          // receiver. Conversely, replacing f.call never replaces f itself.
          if (row.shadow && guard.operator || row.operator && row.operator!==guard.operator) continue
          // Only the guarded declaration can account for a constructor
          // binding. An inherited lookup has no such operator witness.
          if (row.preservedBy && !guard.imported && guards.some(g=>g.owner===owner && !g.imported &&
              g.operator===row.preservedBy && guard.members.every(m=>g.members.includes(m))) &&
              guards.some(g=>g.protocol && g.members.includes(row.preservedBy))) continue
          // One member replacement may invalidate both its lookup and an
          // operator on it. Distinct sites and operators carry distinct rows.
          if (guards.length>1) {
            emitted ??= new Set()
            if (emitted.has(row)) continue
            emitted.add(row)
          }
          yield {owner,row}
        }
    }
  }
}

// A protocol describes the original implementation. An assignment made in
// a different file can change it after the local parser (or a linker) emitted
// a static access. Collect all replacement proofs against the same unmodified
// graph before retracting any operation. A missing method means a dynamic key.
export function invalidateMethods({rows,symbols,facts,files,language,resolve,signature}) {
  const exact = new Map(), shared = new Map(), changes = new Map(), pending = [], original = new Map()
  const allFiles = ()=>digest([...files].sort(([a],[b])=>compare(a,b)))
  let snapshot
  function record(index,id,proof) {
    if (!index.has(id)) index.set(id,[])
    index.get(id).push(proof)
  }
  for (const {row,plugin} of rows.sort((a,b)=>bySite(a.row,b.row))) {
    const {value,from,key:method} = row
    const trace = !value.protocol && resolve(value)
    if (!trace && !value.protocol) continue
    const unknown = !!(trace?.truncated && !trace.previewOnly)
    const proof = {row,trace,unknown,sha:digest([plugin,signature(from),value,method,trace?.digest])}
    if (value.protocol || unknown) {
      // A truncated lookup cannot certify any omitted receiver. Quarantine
      // only implementations of this method for this language.
      record(shared,key(plugin,unknown ? null : value.protocol),proof)
    } else {
      // A method patch can reach all slots that may share this instance.
      // Invalidation is symmetric. Their contents and effects remain separate.
      const affected = new Set(trace.targets)
      for (const id of trace.targets) for (const peer of symbols.get(id)?.possibleAliases ?? []) affected.add(peer)
      for (const id of affected) record(exact,id,proof)
    }
  }
  const revoked = new Map()
  for (const s of symbols.values()) {
    if (!s.operations?.length) continue
    const affected = [...(exact.get(s.id) ?? []),...(shared.get(key(s.plugin,null)) ?? []),
      ...(s.protocol && shared.get(key(s.plugin,s.protocol)) || [])]
    if (!affected.length) continue
    const methods = new Map()
    for (const {method} of s.operations) {
      if (methods.has(method)) continue
      const proofs = affected.filter(({row})=>!row.key || row.key===method)
      if (!proofs.length) continue
      const origins = new Set(), steps = []
      let clipped = false, incomplete = false
      for (const {row,trace,unknown} of proofs) {
        origins.add(row.from)
        for (const id of trace?.origins ?? []) origins.add(id)
        incomplete ||= unknown
        clipped ||= !!trace?.truncated
        if (steps.length<64) steps.push({...siteOf(row),kind:'replace',from:row.from,source:s.id})
        else clipped = true
        for (const item of trace?.steps ?? []) {
          if (steps.length===64) { clipped = true; break }
          steps.push(item)
        }
      }
      const providers = unique(origins)
      const sha = digest([s.id,method,proofs.map(p=>p.sha),
        incomplete || providers.length>128 ? (snapshot ??= allFiles()) : null])
      const flow = {role:'receiver',open:true,targets:[s.id],origins:providers.slice(0,128),steps,digest:sha,
        ...(incomplete ? {truncated:true} :
          clipped || providers.length>128 ? {truncated:true,previewOnly:true} : {})}
      methods.set(method,flow)
      revoked.set(key(s.id,method),flow)
    }
    if (methods.size) {
      // An operation in an independent open path can still run before
      // the mutation. Keep that capability for candidates only. A local
      // replacement at the actual use was excluded by its lexical parser.
      original.set(s.id,s.operations)
      s.operations = s.operations.filter(op=>!methods.has(op.method))
      changes.set(s.id,[...methods.values()].map(flow=>flow.digest))
    }
  }
  const point = a=>JSON.stringify([a.from,a.line,a.column,a.end])
  const expressions = new Map()
  if (revoked.size) for (const a of facts.anchors) if (a.kind==='call-anchor' && a.expression) {
    const k = point(a)
    expressions.set(k,expressions.has(k) ? undefined : a.expression)
  }
  if (revoked.size) facts.accesses = facts.accesses.filter(access=>{
    const flow = revoked.get(key(access.binding,access.method))
    if (!flow) return true
    const {file,from} = access
    const scopeDigest = language.get(file)?.ir.syntax?.scopes[from] ?? files.get(file)
    const expression = expressions.get(point(access))
    pending.push({row:{...access,replacement:true,scopeDigest,expression},plugin:language.get(file)?.plugin ?? access.plugin,flow})
    return false
  })
  return {changes,pending,original}
}
