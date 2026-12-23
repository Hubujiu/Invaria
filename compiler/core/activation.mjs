import {bySite,digest,siteOf,stable} from './util.mjs'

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
export function activationReader(facts,calls,point,resolve,uses=new Map()) {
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
    counts.clear()
    for (const [use,...others] of uses.values()) {
      if (others.length || use.kind!=='invoke' || !use.value.declared || use.alternatives || !use.guards) continue
      const key = JSON.stringify([use.from,use.value.symbol])
      const n = counts.get(key) ?? 0
      counts.set(key,n+1)
      ordinals.set(use,n)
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
    // The caller can await a method immediately or save this same result.
    // An open method is never a static call. Both the consumer and its
    // unique creation must independently name the same guarded declaration.
    const at = point({...row.producerSite,from:row.from})
    if (!calls.has(at) && row.declared && row.guards && flow.consumption==='await' &&
        flow.declared && !flow.steps.length && target===owner) {
      const [use] = uses.get(at) ?? []
      if (!ordinals.has(use) || use.value.symbol!==target || !use.expressionHash ||
          stable(use.guards)!==stable(row.guards) ||
          row.direct && (point(row)!==at || use.expressionHash!==row.expressionHash)) return flow
      const step = {...siteOf(use),from:row.from,to:target,conditional:true}
      return {...flow,activation:[step],digest:digest([flow.digest,'guarded-creation',target,ordinals.get(use)])}
    }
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

// A registered generator function and an iterator produced by calling it
// can be supplied to the same formal. Only the latter can activate this
// body. Keep this negative information local to a fully matched group of
// direct inputs. Other protocols or incomplete groups use normal coverage.
export function iteratorInputs(value,rows,protocol,{registries,slot,resolve,point,calls,linkedArguments}) {
  if (!value.stable || !rows.length || protocol==='await' || rows.length>64) return
  const argumentsAt=new Map(), bare=new Set()
  for (const row of rows) {
    const source=row.value
    if (!linkedArguments.has(row) || row.kind!=='argument' || row.declared || row.guards ||
        row.sourceGuards || source.awaited || source.declared || source.resourceKind ||
        argumentsAt.has(point(row)) || !source.result && !source.symbol) return
    const id=resolve(source.result ?? source.symbol,source.imported)
    const table=registries.get(slot(id,'iterator'))
    const bodies=protocol==='any' ? table?.all.filter(r=>r.key==='sync' || r.key==='async') : table?.keys.get(protocol)
    if (bodies?.length!==1 || bodies[0].value.symbol===id) return
    if (source.result) {
      const edges=row.producerSite && calls.get(point({...row.producerSite,from:row.from}))
      if (edges?.length!==1 || edges[0].to!==id) return
      argumentsAt.set(point(row),bodies[0].value.symbol)
    } else {
      bare.add(id)
      argumentsAt.set(point(row),id)
    }
  }
  return {bare,argumentsAt}
}
