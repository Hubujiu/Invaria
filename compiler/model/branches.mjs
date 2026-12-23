import {group} from '../core/util.mjs'

// Path-local evidence. A lookup is tied to the exact target and source
// operation, including its uncertainty when the call is still hypothetical.
export function callSite(s) {
  return JSON.stringify([s.file,s.from,s.to,s.line,s.column,s.end ?? s.line])
}

export function branchSite(s) {
  return callSite(s)+(s.uncertaintyId ?? '')
}

export function branchIndex(branches) {
  if (!branches) return
  return {guards:group(branches.guards,row=>row.from),actuals:group(branches.actuals,branchSite)}
}

export function argumentsFor(index,edge,caller) {
  if (!index) return
  const rows = index.actuals.get(branchSite(edge))
  if (!rows) return
  const values = new Map()
  for (const row of rows) {
    const value = row.literal ?? caller?.get(row.sourceIndex)
    if (value) values.set(row.index,value)
  }
  if (values.size) return values
}

export function insideRange(r,site) {
  return r.file===site.file &&
    (r.line<site.line || r.line===site.line && r.column<=site.column) &&
    (r.end>site.line || r.end===site.line && r.endColumn>site.column)
}

// Unknown inputs leave all alternatives reachable. Only an incompatible
// literal passing through unmodified parameters excludes a branch.
export function admits(index,values,from,site) {
  if (!values) return true
  for (const g of index.guards.get(from) ?? []) {
    if (values.has(g.index) && (values.get(g.index)===g.literal)!==g.when && insideRange(g,site)) return false
  }
  return true
}

export function branchProof(index,node,edge) {
  const guards = index?.guards.get(node.id)
  if (!guards) return edge
  const conditions = []
  for (const {from,...g} of guards) if (insideRange(g,edge))
    conditions.push({...g,known:!!node.values?.has(g.index)})
  return conditions.length ? {...edge,conditions} : edge
}

export function valueKey(values) {
  return values ? JSON.stringify([...values]) : ''
}

// A public entry or a cycle can reach many combinations. Summaries and
// policy checks broaden to unknown inputs at the cap. Queries instead expose
// an explicit frontier and never infer a negative answer after clipping.
export function visitArguments(visited,id,values,bounded=false) {
  let seen = visited.get(id)
  if (!seen) visited.set(id,seen=new Set())
  if (seen.has('')) return
  let key = valueKey(values)
  if (seen.has(key)) return
  if (seen.size>=64 && values) {
    if (bounded) return false
    values = undefined
    key = ''
  }
  seen.add(key)
  return {id,values}
}
