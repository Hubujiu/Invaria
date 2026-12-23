import { defineOp } from '../../core/op.mjs'
import { boolean, choice, integer, list, object, record, scopes, string, Uncertainty } from '../../core/schema.mjs'
import { bindingsFor, businessContext, businessInputs, managedProposal, opinionBasis, opinionEvidence, proposalBasis, superseded } from '../../core/business.mjs'
import { withReview } from '../../core/review-files.mjs'
import { targets } from '../../core/overlay.mjs'
import { destination, publish } from '../../core/publish.mjs'
import { bindingsFile, limits, snapshot } from '../../core/snapshot.mjs'
import { bySite, digest, ensure, group, json, stable } from '../../core/util.mjs'
import { contextReader } from '../../ai/context.mjs'
import { analyzeBatch, reconcile } from '../../ai/review.mjs'

const selection = {
  variant:string,scope:choice(...scopes),effect:choice('may-call','may-write','may-read','unknown-effect'),
  module:string,plugin:string,generationId:integer,staleOnly:boolean,
  ids:{...list(Uncertainty.properties.id),uniqueItems:true,minItems:1,maxItems:512},
  offset:{type:'integer',minimum:0,maximum:67108864}
}
const rank = {block:0,review:1,warn:2,none:3}
const priority = (a,b)=>Number(b.expired)-Number(a.expired) ||
  rank[a.issue.action]-rank[b.issue.action] || bySite(a.issue,b.issue)

// A normal batch advances past unchanged negative opinions. Explicit IDs
// request another look. A stale-only pass also skips other unchanged votes
// except failures, which must be retryable without a further source edit.
const skipUnchanged = (args,status)=>args.staleOnly ? status!=='failed' :
  !args.ids?.length && status==='no-write'

function current(store,args,root) {
  const latest = store.latest()
  ensure(latest.generationId,'NO_GENERATION','Run sync first')
  ensure(!args.generationId || args.generationId===latest.generationId,'GENERATION_CHANGED','Run sync and retry')
  if (root) ensure(snapshot(root,undefined,latest.roots).snapshotSha===latest.snapshotSha,
    'SNAPSHOT_CHANGED','Sources or configuration have changed. Run sync before generating proposals.')
  return latest
}

function selectBatch(args,store,root) {
  const latest = current(store,args,root)
  const variants = store.variants()
  ensure(!args.variant || variants.includes(args.variant),'NO_GENERATION','Unknown build variant')
  const requested = new Set(args.ids)
  const {offset=0,limit=8} = args
  const queue = [], lookup = new Map(), seen = new Set()
  const receipts = store.reviewInputs(true)
  if (args.staleOnly && !requested.size && !receipts.size &&
      !store.resolutions().some(row=>row.status==='stale') &&
      ![...businessContext(store.bindingsText()).rules.values()].some(managedProposal))
    return {generationId:latest.generationId,snapshotSha:latest.snapshotSha,offset,total:0,items:[]}
  // The model supplies prioritization only. Inputs to both analysts are
  // always the committed L2 uncertainty, never its resolution or overlay.
  for (const variant of args.variant?[args.variant]:variants) {
    const model = store.view('model',variant)
    const candidates = model.uncertainties.filter(u=>{
      if (requested.size && !requested.has(u.id)) return false
      seen.add(u.id)
      return ['pending','stale'].includes(u.status) && u.kind!=='conditional-inactive' &&
        !['escalated','confirmed-risk','dismissed'].includes(u.resolution?.previousStatus) &&
        ['call','resource','access'].includes(u.subject.kind) && u.subject.effectBound!=='may-escape' &&
        (!args.scope || args.scope===u.scope) && (!args.effect || args.effect===u.subject.effectBound) &&
        (!args.module || args.module===u.module) && (!args.plugin || args.plugin===u.plugin)
    })
    if (!candidates.length) continue
    const facts = store.view('facts',variant), symbols = targets(facts)
    const raw = new Map(facts.uncertainties.map(u=>[u.id,u]))
    const business = businessInputs({reuse:true,builds:[{facts}]},store,receipts.size>0)
    for (const issue of candidates) {
      const u = raw.get(issue.id)
      const matches = bindingsFor(business,u,variant)
      const rule = matches.length===1 && matches[0]
      const managed = rule && managedProposal(rule)
      const activeDraft = managed && rule.analysis.basisDigest===proposalBasis(rule,u,facts,symbols,business)
      const retry = managed && superseded(rule,receipts.get(u.id))
      const expired = issue.status==='stale' || !!managed && (!activeDraft || retry)
      if (args.staleOnly && !expired && !receipts.has(u.id)) continue
      // A draft for the new inputs is already awaiting approval. Avoid
      // re-running the model when watch observes our own publication.
      if (activeDraft && !retry || !expired && matches.length && !managed) continue
      queue.push({variant,u,issue,expired,manual:!!(matches.length && !managed) ||
        !!(issue.resolution?.business && !managed)})
    }
    const read=contextReader(facts,store,business.local.excluded)
    lookup.set(variant,{read(u,issue) {
      const context=read(u,issue)
      const {localReview}=business.local.rows.length ?
        withReview(u,business,facts,symbols,{},opinionEvidence(context)) : u
      return {context,...(localReview && {localReview})}
    },basis:(input,u,receipt)=>opinionBasis(input,u,facts,symbols,business,receipt)})
  }
  ensure(!requested.size || requested.size===seen.size,'NO_UNCERTAINTY','Some requested positions do not exist in this variant')
  const items = []
  let total = 0
  for (const {variant,u,issue,expired,manual} of queue.sort(priority)) {
    const receipt = receipts.get(u.id)
    function materialize() {
      try { return lookup.get(variant).read(u,issue) }
      catch (error) {
        // A minified single line may not fit the prompt budget. Do not
        // send a clipped request or lose other sites in the same batch.
        if (error.code!=='AI_INVALID_CONTEXT') throw error
        return {context:{variant,issue:{id:u.id,site:u.site}},error:{code:error.code}}
      }
    }
    // A disputed, inconclusive or no-write assessment never creates a
    // resolution. Track its inputs too, so a later change can reveal a write.
    let job, changed = false
    if (receipt && !receipt.published && skipUnchanged(args,receipt.status)) {
      job = materialize()
      // The excerpts can be identical after a change to a selector guard,
      // imported constant or implementation outside a bounded source window.
      // Old receipts lacking a local basis are refreshed once when requested.
      changed = receipt.inputDigest!==digest(job.context) || !job.error &&
        receipt.basisDigest!==lookup.get(variant).basis(job.context,u,receipt)
      if (!changed) continue
    }
    if (args.staleOnly && !expired && !changed && receipt?.status!=='failed') continue
    if (total>=offset && items.length<limit)
      items.push({expired:expired || changed,manual,...(issue.localReview && {localReview:issue.localReview}),
        ...(job ?? materialize())})
    total++
  }
  return {generationId:latest.generationId,snapshotSha:latest.snapshotSha,offset,total,items,
    ...(offset+limit<total && {nextOffset:offset+limit})}
}

export const contexts = defineOp({
  id:'uncertainty.bindingContexts',mode:'read',
  inputSchema:object({...selection,limit:{...integer,maximum:32}}),outputSchema:record,
  execute:(args,{store})=>selectBatch(args,store)
})

export const reviews = defineOp({
  id:'uncertainty.bindingReviews',mode:'read',outputSchema:record,
  inputSchema:object({id:Uncertainty.properties.id,variant:string,limit:{...integer,maximum:50},offset:selection.offset}),
  execute:(args,{store})=>store.reviews(args)
})

// No writer or long-lived reader is held during model inference. Providers
// are selected only by trusted host configuration, never by command input.
export async function prepareGeneration(args,{read,analysts,signal}) {
  signal?.throwIfAborted()
  const batch = await read((store,root)=>{
    const selected = selectBatch(args,store,root)
    for (const job of selected.items) job.reviewVersion = store.reviewVersion(job.context.issue.id)
    return selected
  })
  const requests = batch.items.filter(x=>!x.error).map(x=>x.context)
  const responses = await analyzeBatch(requests,analysts,args.concurrency,signal)
  let index = 0
  const votes = batch.items.map(({error})=>error ? {status:'failed',reason:error.code} : responses[index++])
  return {...batch,votes}
}

export const generate = defineOp({
  id:'uncertainty.generateBindings',mode:'write',outputSchema:record,
  inputSchema:object({...selection,limit:{...integer,maximum:512},concurrency:{...integer,maximum:8},dryRun:boolean}),
  execute(args,{root,store,prepared,signal}) {
    signal?.throwIfAborted()
    const {items:jobs,votes,...meta} = prepared
    const latest = current(store,meta,root)
    ensure(latest.snapshotSha===meta.snapshotSha,'SNAPSHOT_CHANGED','The analyzed snapshot changed')
    // Unpublished opinions can change without a new generation or file.
    // Check the entire selection under the writer before accepting any vote.
    for (const {context,reviewVersion} of jobs)
      ensure(store.reviewVersion(context.issue.id)===reviewVersion,'REVIEW_CHANGED',
        'Another review finished for '+context.issue.id+'. Inspect bindings reviews before retrying.')
    const previousText = store.bindingsText()
    const original = businessContext(previousText)
    const rules = new Map(original.rules)
    const state = new Map(), items = [], generated = []
    for (const [index,{context,manual,expired}] of jobs.entries()) {
      const {variant,issue:{id}} = context
      if (!state.has(variant)) {
        const facts = store.view('facts',variant)
        const business = businessInputs({reuse:true,builds:[{facts}]},store,true)
        const issues = new Map(facts.uncertainties.map(u=>[u.id,u]))
        state.set(variant,{facts,business,symbols:targets(facts),issues})
      }
      const {facts,business,symbols,issues} = state.get(variant)
      let result
      try {
        result = reconcile(context,votes[index],issues.get(id),facts,symbols,business)
      } catch (error) {
        if (!['INVALID_BINDINGS','INVALID_RESOLUTION','STALE_PROPOSAL'].includes(error.code)) throw error
        result = {status:'failed',reason:error.code}
      }
      const {rule} = result
      if (rule && !manual) {
        const prior = rules.get(rule.id)
        ensure(!prior || managedProposal(prior) && prior.uncertaintyId===id && prior.variant===variant,
          'RESOLUTION_CONFLICT','Refusing to replace a manual declaration '+rule.id)
        rules.set(rule.id,rule)
        generated.push(rule.id)
      }
      const {localReview} = business.local.rows.length && context.sources ?
        withReview(issues.get(id),business,facts,symbols,{},rule?.evidence ?? opinionEvidence(context,result)) : jobs[index]
      const item = {id,variant,expired,manual,...(localReview && {localReview}),...result}
      if (!args.dryRun) {
        const {rule:ignored,...receipt} = item
        store.receipt({...receipt,analyzedGeneration:latest.generationId,
          ...(rule && !manual ? {declarationDigest:rule.analysis.declarationDigest} :
            context.sources && {basisDigest:opinionBasis(context,issues.get(id),facts,symbols,business,result)}),
          inputDigest:digest(context),published:!!rule && !manual})
      }
      items.push(item)
    }
    const config = {version:1,...(original.local.rows.length && {reviewFiles:original.local.rows}),
      bindings:[...rules.values()]}
    const counts = Object.fromEntries([...group(items,i=>i.status)].map(([key,rows])=>[key,rows.length]))
    const result = {...meta,counts,items,generated,written:false}
    // The next page is selected from the remaining queue. The original
    // offset would skip one unseen position for each item leaving this page.
    if (!args.dryRun && result.nextOffset!==undefined)
      result.nextOffset -= items.filter(i=>i.rule && !i.manual || skipUnchanged(args,i.status)).length
    if (generated.length) {
      const body = json(config)
      ensure(Buffer.byteLength(body)<=limits.config,'INVALID_BINDINGS','The merged bindings exceed 1 MiB')
      businessContext(body)
      if (!args.dryRun && stable(config.bindings)!==stable([...original.rules.values()])) {
        const dest = destination(root,bindingsFile,bindingsFile)
        publish([[dest,body]],{exclusive:previousText===null,verify:()=>current(store,meta,root)})
        result.file = dest
        result.written = true
      }
    }
    return result
  }
})

// Expiry is already committed and remains effective if a provider fails.
// Reporting a replacement never silently approves it or changes the verdict.
export async function reanalyze(result,args,services,dispatch) {
  if (!args.reanalyze) return result
  try {
    const batch = await dispatch('bindings generate',{
      generationId:result.generationId,staleOnly:true,limit:512
    },services)
    return {...result,reanalysis:batch}
  } catch (error) {
    return {...result,reanalysis:{error:{code:error.code ?? 'AI_FAILED',
      message:'Automatic reanalysis failed. Check configuration and retry bindings generate --stale-only.'}}}
  }
}
