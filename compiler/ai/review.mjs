import { createAnalysts, validateAnswer } from './analysts.mjs'
import { bindEvidence, businessContext, proposalBasis, ruleFacts, selectedBindings } from '../core/business.mjs'
import { staticCandidates } from '../core/facts.mjs'
import { supplied } from '../core/overlay.mjs'
import { acceptsRelation, accountsForOperation, checkCompletion } from '../core/approval.mjs'
import { digest, ensure, stable, unique } from '../core/util.mjs'
import { localReview } from '../core/review-files.mjs'

export async function analyzeBatch(contexts,analysts,concurrency=2,signal) {
  if (!contexts.length) return []
  const {proposer,reviewer} = analysts ?? createAnalysts()
  const pair = [proposer,reviewer]
  ensure(pair.every(a=>typeof a?.analyze==='function' && typeof a.id==='string' && /^[\w][\w.-]{0,95}$/.test(a.id)) &&
    proposer.id!==reviewer.id && proposer.analyze!==reviewer.analyze,
    'AI_CONFIG','Two independent analysts are required')
  // Give each reader an independent copy of the original material. No
  // language-model prompt, response or chat history passes between them.
  const results = []
  let cursor = 0
  async function worker() {
    while (cursor<contexts.length) {
      signal?.throwIfAborted()
      const index = cursor++, context = contexts[index]
      const votes = await Promise.allSettled(pair.map(async a=>
        validateAnswer(await a.analyze(structuredClone(context),{signal}),context)))
      signal?.throwIfAborted()
      const error = votes.find(v=>v.status==='rejected')
      if (error) {
        const code = error.reason?.code
        results[index] = {status:'failed',reason:/^AI_[A-Z_]{1,42}$/.test(code) ? code : 'AI_PROVIDER_FAILED'}
      } else {
        const [a,b] = votes.map(v=>v.value)
        results[index] = {proposer:proposer.id,reviewer:reviewer.id,proposal:a,review:b}
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(concurrency,contexts.length)},worker))
  return results
}

// A no-write answer is useful triage, never a dismissal, a read or proof
// that the uncertainty has no effects. Only positive relations enter P0.
export function reconcile(context,votes,u,facts,symbols,business) {
  if (votes.status==='failed') return votes
  const {proposer,reviewer,proposal:a,review:b} = votes
  const targets = unique(a.targets)
  if (a.effect==='unknown' || b.effect==='unknown') return {...votes,status:'abstained'}
  if (a.effect!==b.effect || stable(targets)!==stable(unique(b.targets)))
    return {...votes,status:'disputed'}
  const effect = u.subject.effectBound
  if (a.effect==='no-write') return {...votes,status:effect==='may-write'?'no-write':'abstained'}
  const compatible = u.subject.kind==='call' ? a.effect==='call' :
    ['access','resource'].includes(u.subject.kind) && ['read','write'].includes(a.effect)
  // A business-method candidate is still useful for a potential write,
  // but it cannot explain away the write effect (as in manual P0 rules).
  const matchesEffect = compatible && (effect==='unknown-effect' || effect==='may-'+a.effect)
  if (!acceptsRelation(u,a.effect,targets)) return {...votes,status:'abstained'}
  // Include the supplied definitions even if both readers missed one in
  // their citations. A changed guard or implementation must expire the rule.
  let evidence = unique([...a.evidence,...b.evidence,...context.sources.map(s=>s.symbol ?? s.file)])
  if (evidence.length>64) {
    // Both readers may cite a whole file as well as individual symbols.
    // A file already cited binds every byte plus its declarations' static
    // dependencies. Never drop a citation not covered by such a file.
    const cited = new Set(evidence)
    evidence = evidence.filter(id=>!cited.has(symbols.get(id)?.file))
  }
  const known = staticCandidates(facts,u)
  // Require both readers to claim completeness, and refuse to drop any
  // machine-known alternative, even when a set was marked open.
  const resource = symbols.get(u.subject.targetSymbol)
  const fields = resource?.fileFields
  const hints = context.issue.storageHints ?? []
  const storageCovered = hints.every(({storage,incomplete})=>
    storage && !incomplete && a.effect==='write' && targets.includes(storage)) &&
    targets.every(id=>{
      const target = symbols.get(id)
      if (target?.storage!=='django-file') return true
      if (target.storageConfig?.incomplete || target.storageInputsIncomplete) return false
      return hints.some(h=>h.storage===id)
    })
  // A star import or class-relative manager can dispatch elsewhere. A
  // subclass may also replace an inherited file field or its descriptor.
  const open = u.evidence.flow || u.evidence.inputGaps || u.evidence.dispatchWindows || u.evidence.dispatchInvalidated ||
    u.subject.viaModule || u.classReceiver || u.providerWrites?.length || u.providerModules?.length ||
    resource?.inherited && fields?.length
  const rule = {id:'ai.'+u.id,variant:facts.variant,from:u.enclosing,uncertaintyId:u.id,
    kind:a.effect,targets,evidence,complete:false,rationale:a.rationale}
  // A unanimous claim can exceed the representable scope of a decision.
  // Do the same check as preview before writing the managed draft.
  // A locally bound deployment or routing file was deliberately withheld
  // from both readers. Agreement cannot establish its contents.
  const local = localReview(business,u,facts,symbols,targets,evidence)
  rule.complete = matchesEffect && a.complete && b.complete && !context.truncated && !open && !local && storageCovered &&
    known.every(id=>targets.includes(id)) && accountsForOperation(u,'resolved',ruleFacts(rule,u,facts),symbols)
  const meta = {proposer,reviewer,reviewRationale:b.rationale,answersDigest:digest([a,b]),
    basisDigest:proposalBasis(rule,u,facts,symbols,business)}
  rule.analysis = {...meta,declarationDigest:digest([rule,meta])}
  // Run P0's selectors, effect/target validation and business evidence
  // binding before proposing a single byte to the working tree.
  const check = businessContext(JSON.stringify({version:1,bindings:[rule]}))
  check.indexes = business.indexes
  for (const {rule:verified} of selectedBindings(check,[{variant:facts.variant,facts}])) {
    const extra = supplied({supplementalFacts:ruleFacts(verified,u,facts)},u,symbols,facts)
    checkCompletion(u,rule.complete?'resolved':'partial',extra,symbols)
    bindEvidence(verified,u,facts,symbols,business)
  }
  return {...votes,status:rule.complete?'proposed':'partial',rule}
}
