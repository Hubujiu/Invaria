import { unique } from '../core/util.mjs'

// Truth refers to the stated proposition in this static model, not the
// policy's action. Strong Kleene conjunction and disjunction are dual.
export const all = values => values.includes('false') ? 'false' : values.includes('unknown') ? 'unknown' : 'true'
export const any = values => values.includes('true') ? 'true' : values.includes('unknown') ? 'unknown' : 'false'
const decision = u => ['resolved','dismissed','confirmed-risk'].includes(u.status)
const blind = u => ['conditional-inactive','unmodeled-boundary','unbound-client'].includes(u.kind)
export const ids = rows => unique(rows.map(r=>r.uncertaintyId).filter(Boolean))

export function pathConclusion(path,frontiers,assumed=[],incomplete=false,staticWitness=false) {
  // A positive witness only depends on its own edges. A negative answer
  // needs every examined alternative to be closed.
  const assumptions = path ? ids(path) : unique([...frontiers,...assumed])
  // The shortest route can depend on a decision even though the existence
  // of a route has an independent static proof.
  if (path && staticWitness && assumptions.length)
    return {truth:'true',staticTruth:'true',assumptions:[],pathAssumptions:assumptions}
  const truth = path ? 'true' : incomplete || frontiers.length ? 'unknown' : 'false'
  return {truth,staticTruth:assumptions.length ? 'unknown' : truth,assumptions}
}

export function conclusions(model,policy) {
  const byId = new Map(model.uncertainties.map(u=>[u.id,u]))
  const assumptions = model.uncertainties.map(u=>({
    id:u.id,kind:decision(u)?'decision':blind(u)?'blind-spot':'unresolved',
    status:u.status,reason:u.kind,...(u.resolution?.business && {bindingId:u.resolution.business.id}),
    ...(decision(u) && {actor:u.resolution.provenance.actor})
  }))
  for (const d of model.diagnostics) {
    const uncertain = ['UNCERTAINTY','SIGNATURE_UNKNOWN','PARSE_ERROR','CONTEXT_LIMIT'].includes(d.rule)
    d.truth = uncertain ? 'unknown' : 'false'
    d.assumptions = unique([d.uncertaintyId,...(d.assumptions ?? [])].filter(Boolean))
    const actors = unique(d.assumptions.map(id=>byId.get(id)).filter(u=>u && decision(u))
      .map(u=>u.resolution.provenance.actor))
    if (actors.length) d.provenance = actors.length===1 ? actors[0] : 'mixed'
    if (['PARSE_ERROR','BINDING','ENTRY','CONTEXT_LIMIT'].includes(d.rule)) {
      assumptions.push({id:d.id,kind:'blind-spot',reason:d.rule.toLowerCase().replaceAll('_','-')})
      if (d.rule==='PARSE_ERROR') d.assumptions.push(d.id)
    }
    d.staticTruth = d.assumptions.length ? 'unknown' : d.truth
  }
  const gaps = model.diagnostics.filter(d=>['PARSE_ERROR','BINDING','ENTRY','CONTEXT_LIMIT'].includes(d.rule))
  const rules = []
  function check(rule,scope={},relevant=()=>false,match=()=>true) {
    const findings = model.diagnostics.filter(d=>d.rule===rule && match(d))
    const inputs = model.uncertainties.filter(relevant)
    const missing = gaps.filter(d=>d.rule==='PARSE_ERROR' || scope.entity && d.entity===scope.entity &&
      (d.rule!=='CONTEXT_LIMIT' || rule==='ENTRY_SCOPE'))
    const unknown = inputs.some(u=>!['dismissed','resolved'].includes(u.status)) || missing.length>0
    const violations = findings.filter(d=>d.truth==='false')
    const evidence = violations.length ? violations : findings
    const dependencies = unique([...evidence.flatMap(d=>d.assumptions),
      ...(!violations.length ? [...inputs,...missing].map(row=>row.id) : [])])
    const truth = all([...findings.map(d=>d.truth),...(unknown ? ['unknown'] : [])])
    const staticTruth = evidence.some(d=>d.staticTruth==='false') ? 'false' : dependencies.length ? 'unknown' : truth
    rules.push({rule,...scope,truth,staticTruth,assumptions:dependencies,findings:findings.map(d=>d.id)})
  }
  for (const entity of model.entities) {
    for (const rule of ['OWNER_WRITE','ENTRY_SCOPE','PRIVATE_ENTRY'])
      check(rule,{entity:entity.id},u=>
        u.entities.includes(entity.id) && (rule==='ENTRY_SCOPE' || !u.entryScopeOnly?.includes(entity.id)) ||
        blind(u) && !u.evidence.dispatchWindows,
        d=>rule==='PRIVATE_ENTRY' ? d.owner===entity.owner : d.entity===entity.id)
  }
  const boundary = u=>u.scope!=='INTERNAL_CONTAINED' || decision(u)
  for (const [id,limit] of Object.entries(policy.dependencies ?? {}))
    check('DEPENDENCY',{id},u=>boundary(u) && limit.from.includes(u.module),d=>d.constraint===id && d.type==='module')
  for (const id of Object.keys(policy.forbidImports ?? {}))
    check('DEPENDENCY',{id},u=>u.subject.kind==='import',d=>d.constraint===id && d.type==='import')
  if (policy.layers) check('LAYER',{},boundary)
  if (policy.acyclic) check('CYCLE',{},boundary)
  for (const entry of model.contracts) {
    check(entry.signature ? 'SIGNATURE':'SIGNATURE_UNKNOWN',{id:entry.id,entity:entry.entity},undefined,d=>d.contract===entry.id)
    const {truth,staticTruth,assumptions} = rules.at(-1)
    Object.assign(entry,{truth,staticTruth,assumptions})
  }
  for (const u of model.uncertainties) {
    u.truth = u.status==='confirmed-risk' ? 'false' : decision(u) ? 'true' : 'unknown'
    u.staticTruth = 'unknown'
    u.assumptions = [u.id]
  }
  // Include undeclared-model errors (binding, ownership coverage, parse
  // failures) even if there is no configured architecture rule.
  const results = [...rules,...model.diagnostics,...model.uncertainties]
  const summary = {ai:0,human:0,unresolved:0,blindSpots:gaps.length,inactive:0}
  for (const u of model.uncertainties) {
    if (decision(u)) summary[u.resolution.provenance.actor]++
    else summary.unresolved++
    if (blind(u)) summary.blindSpots++
    if (u.kind==='conditional-inactive') summary.inactive++
  }
  return {truth:all(results.map(r=>r.truth)),staticTruth:all(results.map(r=>r.staticTruth)),
    summary,rules,assumptions}
}
