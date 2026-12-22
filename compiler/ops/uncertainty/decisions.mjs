import { defineOp } from '../../core/op.mjs'
import { stage } from '../../core/stage.mjs'
import { choice, object, record, string, integer, validate, Resolution, actor, confidence, supplementalFacts } from '../../core/schema.mjs'
import { evidenceDigest, revalidated, targets } from '../../core/overlay.mjs'
import { ensure, stable } from '../../core/util.mjs'

export const revalidate = stage('uncertainty.revalidateStale',(work,{store}) => {
  const previous = new Map(store.resolutions().map(r => [r.uncertaintyId,r]))
  work.stale = []
  for (const {facts} of work.builds) {
    if (!previous.size) break
    const symbols = targets(facts)
    for (const u of facts.uncertainties) {
      const prior = previous.get(u.id)
      if (!prior) continue
      previous.delete(u.id)
      const current = revalidated(prior,u,symbols)
      if (current !== prior) {
        store.resolution(current)
        work.stale.push(u.id)
      }
    }
  }
  work.archived = [...previous.keys()]
  for (const prior of previous.values()) store.resolution({...prior,status:'archived',previousStatus:prior.status})
  return work
},{mode:'write'})

function supplied(input,u,symbols) {
  ensure([input.to,input.binding,input.supplementalFacts].filter(Boolean).length === 1,
    'INVALID_RESOLUTION','Supply one target, binding or supplementalFacts object')
  const from = u.enclosing
  const facts = input.supplementalFacts ?? (input.to ? { calls:[{ from,to:input.to }] } :
    { accesses:[{ from,binding:input.binding,kind:input.kind }] })
  validate(supplementalFacts,facts,'supplementalFacts','INVALID_RESOLUTION')
  const edges = [...(facts.calls ?? []),...(facts.accesses ?? [])]
  ensure(edges.length > 0 && new Set(edges.map(stable)).size === edges.length,'INVALID_RESOLUTION','Empty or duplicate supplemental facts')
  for (const e of edges) {
    ensure(e.from === from,'INVALID_RESOLUTION','Edge must start at ' + from)
    const target = symbols.get(e.to ?? e.binding)
    ensure(e.to ? target?.kind === 'function' : ['resource','state'].includes(target?.kind),
      'INVALID_RESOLUTION','Unknown or incompatible target ' + (e.to ?? e.binding))
  }
  return facts
}

const statusOf = { resolve:'resolved', dismiss:'dismissed','confirm-risk':'confirmed-risk', escalate:'escalated', reopen:'pending' }
export const decisions = Object.entries(statusOf).map(([action,status]) => defineOp({
  id:'uncertainty.' + action, mode:'write',outputSchema:record,
  inputSchema:object({ id:string,actor,actorId:string,confidence,rationale:string,generationId:integer,codeDigest:string,astDigest:string,
    ...(action === 'resolve' && { to:string,binding:string,kind:choice('read','write'),supplementalFacts }) },['id','rationale']),
  execute(input,{store,actor:defaultActor}) {
    const { id,rationale,confidence,actorId } = input
    const actor = input.actor ?? defaultActor
    ensure(defaultActor !== 'ai' || actor === 'ai','INVALID_ACTOR','MCP decisions are attributed to AI')
    ensure(!input.generationId || input.generationId === store.latest().generationId,
      'GENERATION_CHANGED','The inspected generation has changed')
    let u, facts
    for (const variant of store.variants()) {
      facts = store.view('facts',variant)
      u = facts.uncertainties.find(u => u.id === id)
      if (u) break
    }
    ensure(u,'NO_UNCERTAINTY','Unknown uncertainty ' + id)
    ensure(!input.codeDigest || input.codeDigest === u.codeDigest,'GENERATION_CHANGED','The enclosing source has changed')
    ensure(!input.astDigest || input.astDigest===u.astDigest,'GENERATION_CHANGED','The inspected syntax has changed')
    const prior = store.resolutions().find(r => r.uncertaintyId === id)
    const before = prior?.status ?? 'pending'
    ensure(before !== 'escalated' || actor === 'human','HUMAN_REQUIRED','Escalated decisions require a human')
    ensure(action === 'reopen' ? before !== 'pending' : ['pending','stale','escalated'].includes(before) && before !== status,
      'INVALID_TRANSITION',before + ' → ' + status + ' is not allowed')
    const symbols = targets(facts)
    const extra = action === 'resolve' ? supplied(input,u,symbols) : {}
    const decision = { uncertaintyId:id,status,rationale,boundCodeDigest:u.codeDigest,
      ...(u.astDigest && {boundAstDigest:u.astDigest}),
      ...(u.dependencyDigest && {boundDependencyDigest:u.dependencyDigest}),
      boundEvidenceDigest:evidenceDigest(u,extra,symbols),supplementalFacts:extra,
      provenance:{ actor, ...(actorId && {actorId}), ...(confidence && {confidence}), updatedAt:new Date().toISOString() } }
    store.resolution(validate(Resolution,decision,'decision','INVALID_RESOLUTION'))
    return { change:{ id,before,after:status,actor } }
  }
}))
