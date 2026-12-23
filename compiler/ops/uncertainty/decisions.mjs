import { defineOp } from '../../core/op.mjs'
import { stage } from '../../core/stage.mjs'
import { choice, object, record, string, integer, actor, confidence, supplementalFacts } from '../../core/schema.mjs'
import { makeDecision, revalidated, supplied, targets } from '../../core/overlay.mjs'
import { checkApproval, checkCompletion, requireReviewer } from '../../core/approval.mjs'
import { ensure } from '../../core/util.mjs'
import { businessContext, businessInputs, reviewed } from '../../core/business.mjs'
import { withReview } from '../../core/review-files.mjs'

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
      const current = revalidated(prior,u,symbols,businessInputs(work,store),facts)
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
    requireReviewer(prior,actor,store,id)
    ensure(action === 'reopen' ? before !== 'pending' : ['pending','partial','stale','escalated'].includes(before) && before !== status,
      'INVALID_TRANSITION',before + ' → ' + status + ' is not allowed')
    const symbols = targets(facts)
    const extra = action === 'resolve' ? supplied(input,u,symbols,facts) : {}
    const context = businessContext(store.bindingsText())
    if (context.local.rows.length) {
      context.hashes = store.files()
      u = withReview(u,context,facts,symbols,extra)
    }
    if (actor==='ai') {
      const review = prior?.business?.analysis || store.reviewInputs().has(id) ||
        reviewed(context,u,facts.variant)
      checkApproval(u,status,null,review,extra,actor)
    }
    checkCompletion(u,status,extra,symbols,{actor,facts})
    store.resolution(makeDecision(u,symbols,extra,{status,rationale,actor,actorId,confidence}))
    return { change:{ id,before,after:status,actor } }
  }
}))
