import {bySite,digest,group,siteOf,stable,unique} from './util.mjs'

// A generic path API does not distinguish between a file and a directory.
// An independent typed use of the same operand can supply that distinction.
// Compare declarations inside the same lexical owner, never path strings.
// A child or a parent of a directory says nothing about the type of the
// entry passed to a move. Nor does a stream held by the same variable.
export function pathRoles(operations,resolve,point,signature,facts,language) {
  if (!operations.some(({row})=>row.operation.operand?.object==='path')) return (row,read)=>read(row)
  const typed = new Map(), pairs = new Map()
  const replaced = replacedPaths(operations,resolve,facts,language)
  function key({value,from,sourceGuards}) {
    if (value.resourceKind || value.pathRelation || value.pathOnly || sourceGuards) return
    if (value.symbol) {
      const id = resolve(value.symbol,value.imported)
      if (id) return stable([from,id])
    } else if (value.owner && value.stable) return stable([from,value.owner,value.index])
  }
  const moved = []
  for (const {row} of operations) {
    const {operand,resourceKind,transfersEntry} = row.operation
    if (!operand || !resourceKind) continue
    if (transfersEntry) moved.push(row)
    if (operand.object!==resourceKind || resourceKind==='path') continue
    const id = key(row)
    if (!id) continue
    if (!typed.has(id)) typed.set(id,[])
    typed.get(id).push(row)
  }
  // Moving an entry preserves its type. Do not apply this to copying,
  // stream transfers or APIs that may select a destination inside a folder.
  for (const rows of group(moved,point).values()) {
    const [a,b] = rows
    if (rows.length!==2 || a.operation.method!==b.operation.method ||
        a.operation.operand.role===b.operation.operand.role ||
        stable(a.operation.argumentSite)===stable(b.operation.argumentSite)) continue
    pairs.set(a,b)
    pairs.set(b,a)
  }

  // Reduce once per lexical operand. Do not rescan all uses of a path
  // at every metadata operation. Digest even the uses beyond the preview.
  const previews = new Map()
  function evidence(row) {
    const id = row && !replaced.has(row) && key(row)
    if (!typed.has(id)) return
    if (!previews.has(id)) {
      const sites = typed.get(id).map(use=>({...siteOf(use.operation.argumentSite ?? use),from:use.from,
        method:use.operation.method,object:use.operation.operand.object})).sort(bySite)
      previews.set(id,{sites:sites.slice(0,16),count:sites.length,kinds:unique(sites.map(s=>s.object)),
        digest:digest(sites.map(({from,method,object})=>[from,method,object]))})
    }
    return previews.get(id)
  }
  return function evaluate(row,read) {
    const {operation} = row
    if (operation.operand?.object!=='path' || !operation.resourceKind || row.value.resourceKind)
      return read(row)
    const flow = infer(row,read)
    if (!replaced.has(row)) return flow
    // Losing the other endpoint's witness merely loses its type. Replacing
    // this endpoint's own value also leaves its new source unaccounted for.
    return {...flow,unboundInputs:true,digest:digest([flow.digest,'replaced-path'])}
  }
  function infer(row,read) {
    const peer = pairs.get(row)
    const own = evidence(row), other = evidence(peer)
    const uses = [...new Set([own,other].filter(Boolean))]
    if (!uses.length) return read(row)
    const sites = uses.flatMap(use=>use.sites).sort(bySite)
    const kinds = unique(uses.flatMap(use=>use.kinds))
    const [first,second] = kinds.map(resourceKind=>read({...row,operation:{...row.operation,resourceKind}}))
    const origin = other && peer.value.symbol && resolve(peer.value.symbol,peer.value.imported)
    const flow = {...first,pathUses:sites.slice(0,16),pathUseCount:uses.reduce((n,use)=>n+use.count,0),
      digest:digest([first.digest,second?.digest,'path-uses',other && peer.value,origin && signature(origin),
        uses.map(use=>use.digest)])}
    if (origin && !flow.origins.includes(origin)) {
      if (flow.origins.length<128) flow.origins=unique([...flow.origins,origin])
      else flow.truncated=true
    }
    if (second) {
      // Conflicting uses do not license choosing one of the types, even
      // if only one is protected. Preserve both hypotheses for review.
      const targets = unique([...first.targets,...second.targets])
      flow.targets = targets.slice(0,64)
      const paths = new Map()
      for (const item of [...(first.paths ?? []),...(second.paths ?? [])])
        if (flow.targets.includes(item.target)) paths.set(stable(item),item)
      if (paths.size) flow.paths = [...paths.values()]
      if (targets.length>64 || second.truncated) flow.truncated = true
      flow.unboundInputs = true
      delete flow.resourceKind
      delete flow.parameter
    }
    return flow
  }
}

// A write to the carrier can replace its path. Some references have no
// writable value slot: the declaration instead depends on the scope that
// can replace them. Neither signal is a write to the file or directory.
// Use linked static calls to find owners that can reach such a replacement.
// Keep only affected uses, not a transitive call graph for each carrier.
function replacedPaths(operations,resolve,{accesses,calls},language) {
  const paths = new Map(), replaced = new WeakSet()
  for (const {row} of operations) {
    const {value,operation} = row
    if (operation.operand?.object!=='path' || value.resourceKind || !value.symbol) continue
    const id = resolve(value.symbol,value.imported)
    if (!id) continue
    if (!paths.has(id)) {
      const syntax = language.get(id.split('#')[0])?.ir.syntax
      paths.set(id,{uses:[],writers:new Set(syntax?.dependencies?.[id])})
    }
    paths.get(id).uses.push(row)
  }
  if (!paths.size) return replaced
  for (const {kind,binding,from} of accesses) if (kind==='write') paths.get(binding)?.writers.add(from)
  let callers
  for (const {uses,writers} of paths.values()) {
    if (!writers.size) continue
    const pending = group(uses,row=>row.from)
    // A set worklist terminates even in a recursive component.
    for (const owner of writers) {
      for (const row of pending.get(owner) ?? []) replaced.add(row)
      pending.delete(owner)
      if (!pending.size) break
      callers ??= group(calls,call=>call.to)
      for (const call of callers.get(owner) ?? []) writers.add(call.from)
    }
    writers.clear()
  }
  return replaced
}
