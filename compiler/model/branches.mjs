import {group} from '../core/util.mjs'
import {coversGuard,insideRange,literalMatch} from '../core/branches.mjs'
import {branchSite,argumentIndex,argumentOrigins,matchesArgument,transfer,argumentValues} from './arguments.mjs'
export {coversGuard,insideRange}
export {callSite,branchSite} from './arguments.mjs'

export function branchIndex(branches,model,symbols) {
  const reviewed = new Map()
  for (const u of model?.uncertainties ?? []) {
    const flow = u.evidence?.flow
    if (u.status==='resolved' && flow?.parameter && !flow.truncated) reviewed.set(u.id,flow)
  }
  if (!branches && !reviewed.size) return
  const guards = branches?.guards ?? []
  return {guards:group(guards,row=>row.from),actuals:group(branches?.actuals ?? [],branchSite),
    captures:group(branches?.captures ?? [],row=>row.to),labels:new Set(guards.flatMap(row=>row.literals ?? [row.literal])),
    ...(reviewed.size && {reviewed,symbols,inputs:argumentIndex(model,{symbols},u=>reviewed.has(u.id))})}
}

export function argumentsFor(index,edge,caller) {
  if (!index) return
  const values = selectors(index,edge,caller)
  if (!index.inputs) return values
  const bindings = transfer(index.inputs,edge,caller)
  // Only host-bound arguments can restrict an admitted edge. Keep the
  // serialized values in the context key across cycles and alternate paths.
  return bindings ? new Map([...(values ?? []),...argumentValues(bindings)]) : values
}

export function selectors(index,edge,caller) {
  if (edge.activation || edge.kind==='consume' && edge.consumption!=='await') {
    for (const step of edge.activation ?? []) caller = selectors(index,step,caller)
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
    const value = row.literal ?? row.literals ?? caller?.get(row.sourceIndex)
    // Inputs unequal to every literal in this snapshot are equivalent for
    // equality tests, including after forwarding across several calls.
    if (Array.isArray(value)) {
      const labels = [...new Set(value.map(v=>index.labels.has(v) ? v : '*'))].sort()
      values.set(row.index,labels.length===1 ? labels[0] : labels)
    } else if (value) values.set(row.index,index.labels.has(value) ? value : '*')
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
  const flow = index.reviewed?.get(site.uncertaintyId)
  if (flow && !matchesArgument(flow,values,index.symbols,site.to ?? site.binding)) return false
  for (const g of index.guards.get(from) ?? []) {
    if (coversGuard(g,site) && literalMatch(g,values.get(g.index))===false) return false
  }
  return true
}

export function branchProof(index,node,edge) {
  if (edge.operand && node.values) {
    const flow = index?.reviewed?.get(edge.uncertaintyId)
    const pathRelations = argumentOrigins(flow,node.values,index?.symbols,edge.to ?? edge.binding)
    if (pathRelations) edge = {...edge,pathRelations}
  }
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
    conditions.push({...g,known:literalMatch(g,node.values?.get(g.index))===true})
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
