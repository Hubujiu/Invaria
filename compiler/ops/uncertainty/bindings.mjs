import { stage } from '../../core/stage.mjs'
import { record } from '../../core/schema.mjs'
import { businessInputs, bindEvidence, ruleFacts, selectedBindings } from '../../core/business.mjs'
import { makeDecision, requireReviewer, revalidated, supplied, targets } from '../../core/overlay.mjs'
import { digest, ensure } from '../../core/util.mjs'

// Resolve selectors against the same L2 builds that will be committed. Do not
// let a file name a new source path, pick an arbitrary match or supply an actor.
function plan(work,{store,args,actor:caller}) {
  const generation = store.latest().generationId
  ensure(args.generationId===undefined || args.generationId===generation,
    'GENERATION_CHANGED','The inspected generation has changed')
  const actor = args.actor ?? caller
  ensure(caller!=='ai' || actor==='ai','INVALID_ACTOR','MCP decisions are attributed to AI')
  const context = businessInputs(work,store)
  ensure(work.bindingsText!=null,'INVALID_BINDINGS','Missing invaria.bindings.json')
  const existing = new Map(store.resolutions().map(r=>[r.uncertaintyId,r]))
  const indexes = new Map(), items = [], changes = [], unchanged = []
  for (const {u,rule,facts} of selectedBindings(context,work.builds)) {
    if (!indexes.has(facts)) indexes.set(facts,targets(facts))
    const symbols = indexes.get(facts)
    const prior = revalidated(existing.get(u.id),u,symbols,context,facts)
    const before = prior?.status ?? 'pending'
    const extra = supplied({supplementalFacts:ruleFacts(rule,u,facts)},u,symbols)
    const business = bindEvidence(rule,u,facts,symbols,context)
    const status = business.complete ? 'resolved' : 'partial'
    const same = before===status && prior.business?.id===rule.id
    ensure(same || ['pending','stale','escalated'].includes(before),
      'RESOLUTION_CONFLICT','Reopen the existing decision before replacing it: '+u.id)
    if (!same) requireReviewer(prior,actor)
    const next = makeDecision(u,symbols,extra,{actor,actorId:args.actorId,status,rationale:rule.rationale,business})
    items.push({bindingId:rule.id,uncertaintyId:u.id,variant:facts.variant,from:u.enclosing,site:u.site,
      expression:u.reason.expression,kind:rule.kind,targets:rule.targets ?? [rule.target],condition:rule.condition,
      evidence:business.evidence,rationale:rule.rationale,before,status,unchanged:same,
      ...(prior?.staleReason && {staleReason:prior.staleReason})})
    if (same) unchanged.push(u.id)
    else changes.push(next)
  }
  // Bind approval to the reviewed bytes and derived facts. Time and actor
  // metadata may change between the read-only preview and the import.
  const reviewDigest = digest([generation,work.snapshotSha,work.pluginsSha,items,
    changes.map(({provenance,claimDigest,...decision})=>decision)])
  return {items,reviewDigest,changes,unchanged}
}

export const previewBindings = stage('uncertainty.previewBindings',(work,ctx)=>{
  const {items,reviewDigest} = plan(work,ctx)
  return {items,reviewDigest,snapshotSha:work.snapshotSha}
},{outputSchema:record})

export const importBindings = stage('uncertainty.importBindings',(work,ctx)=>{
  const {items,reviewDigest,changes,unchanged} = plan(work,ctx)
  const required = items.some(i=>i.before==='stale')
  ensure(!required && !ctx.args.reviewDigest || ctx.args.reviewDigest===reviewDigest,
    'BINDING_REVIEW_REQUIRED','Run bindings preview and pass its current --review-digest to approve these bindings')
  for (const decision of changes) ctx.store.resolution(decision)
  work.change = {reviewDigest,imported:changes.map(r=>r.uncertaintyId),unchanged,
    resolved:items.filter(i=>i.status==='resolved').length,partial:items.filter(i=>i.status==='partial').length}
  return work
},{mode:'write'})
