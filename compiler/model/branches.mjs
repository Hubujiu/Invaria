import {group} from '../core/util.mjs'
import {coversGuard,insideRange} from '../core/branches.mjs'
export {coversGuard,insideRange}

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
  return {guards:group(branches.guards,row=>row.from),actuals:group(branches.actuals,branchSite),
    captures:group(branches.captures ?? [],row=>row.to),
    labels:new Set(branches.guards.map(row=>row.literal))}
}

export function argumentsFor(index,edge,caller) {
  if (!index) return
  if (edge.activation || edge.kind==='consume' && edge.consumption!=='await') {
    for (const step of edge.activation ?? []) caller = argumentsFor(index,step,caller)
    const owner = edge.activation?.at(-1).to ?? edge.from
    if (owner===edge.to) return caller
    if (!caller) return
    const values = new Map()
    for (const row of index.captures.get(edge.to) ?? [])
      if (row.from===owner && caller.has(row.index)) values.set(row.index,caller.get(row.index))
    if (values.size) return values
    return
  }
  const rows = index.actuals.get(branchSite(edge))
  if (!rows) return
  const values = new Map()
  for (const row of rows) {
    const value = row.literal ?? caller?.get(row.sourceIndex)
    // Inputs unequal to every literal in this snapshot are equivalent for
    // equality tests, including after forwarding across several calls.
    if (value) values.set(row.index,index.labels.has(value) ? value : '*')
  }
  if (values.size) return values
}

// Unknown inputs leave all alternatives reachable. Only an incompatible
// literal passing through unmodified parameters excludes a branch.
export function admits(index,values,from,site) {
  if (!index) return true
  // A guarded return is necessary for both the original alternative and
  // an exact reviewed consumption. The latter must not bypass its inputs.
  if (site.activation) {
    let inputs = values
    for (const step of site.activation) {
      if (!admits(index,inputs,step.from,step)) return false
      inputs = argumentsFor(index,step,inputs)
    }
  }
  if (!values) return true
  for (const g of index.guards.get(from) ?? []) {
    if (values.has(g.index) && (values.get(g.index)===g.literal)!==g.when && coversGuard(g,site)) return false
  }
  return true
}

export function branchProof(index,node,edge) {
  if (index && edge.activation) {
    let values = node.values
    const activation = edge.activation.map(step=>{
      const proof = branchProof(index,{id:step.from,values},step)
      values = argumentsFor(index,step,values)
      return proof
    })
    edge = {...edge,activation}
  }
  const guards = index?.guards.get(node.id)
  if (!guards) return edge
  const conditions = []
  for (const {from,...g} of guards) if (coversGuard(g,edge))
    conditions.push({...g,known:!!node.values?.has(g.index)})
  return conditions.length ? {...edge,conditions} : edge
}

export function valueKey(values) {
  return values ? JSON.stringify([...values]) : ''
}

// Never turn a resource limit into a witness. Callers distinguish a
// repeated state (undefined) from a clipped one (false).
export function visitArguments(visited,id,values) {
  let seen = visited.get(id)
  if (!seen) visited.set(id,seen=new Set())
  if (seen.has('')) return
  const key = valueKey(values)
  if (seen.has(key)) return
  if (seen.size>=64 && values) return false
  seen.add(key)
  return {id,values}
}
