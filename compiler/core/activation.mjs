import {bySite,digest,siteOf} from './util.mjs'

// A decision supplies a target, never its inputs. Keep the independent
// creation evidence only for the body identified by this very consumer.
export function activationEvidence(u,to) {
  const {flow} = u.evidence
  if (flow?.activation && flow.targets[0]===to)
    return {consumption:flow.consumption,activation:flow.activation}
}

// Preserve the arguments of a consumed *value*. A function name or a
// nearby call alone cannot identify its creation. Walk only an exact,
// unique result chain. Any ambiguity keeps the wider candidate set.
export function activationReader(facts,calls,point,resolve) {
  let transfers,ordinals
  const identity = e=>JSON.stringify([point(e),e.to])
  function index() {
    transfers = new Map()
    for (const row of facts.deferredResults ?? []) {
      const key = identity(row)
      transfers.set(key,transfers.has(key) ? null : row.consumption)
    }
    // Match repeated calls in lexical order for evidence invalidation.
    // Moving the declaration as a whole must not revoke a judgment.
    const counts = new Map()
    ordinals = new Map()
    for (const step of [...calls.values()].flat().sort(bySite)) {
      const key = JSON.stringify([step.from,step.to])
      const n = counts.get(key) ?? 0
      counts.set(key,n+1)
      ordinals.set(step,n)
    }
  }
  return (row,flow)=>{
    if (!row.producerSite || !flow.consumption || flow.truncated || flow.targets.length!==1 ||
        row.value.awaited || row.alternatives) return flow
    if (!transfers) index()
    const [target] = flow.targets
    const activation = [], stamp = [], seen = new Set()
    function link(from,at,to) {
      const options = calls.get(point({...at,from}))
      if (options?.length!==1 || options[0].to!==to || seen.has(to) || activation.length>=64) return false
      const [edge] = options
      seen.add(to)
      activation.push({...siteOf(edge),from,to})
      stamp.push([from,to,ordinals.get(edge)])
      return true
    }
    let owner = resolve(row.value.result,row.value.imported)
    if (!link(row.from,row.producerSite,owner)) return flow
    for (const step of flow.steps) {
      if (step.from!==owner) return flow
      const mode = transfers.get(identity({...step,to:step.source}))
      if (step.kind==='result' && (mode==='forward' || mode==='await')) {
        if (!link(owner,step,step.source)) return flow
      } else if (step.kind!=='store' || step.channel!=='iterator' || step.to!==owner ||
          step.source!==target || !(mode===flow.consumption ||
            flow.consumption==='any' && (mode==='sync' || mode==='async'))) return flow
      owner = step.source
    }
    if (owner!==target) return flow
    return {...flow,activation,digest:digest([flow.digest,stamp])}
  }
}
