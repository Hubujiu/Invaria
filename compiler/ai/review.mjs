import { createAnalysts, validateAnswer } from './analysts.mjs'
import { bindEvidence, businessContext, proposalGaps, proposalBasis, ruleFacts, selectedBindings } from '../core/business.mjs'
import { supplied } from '../core/overlay.mjs'
import { relationEvidence } from '../core/relations.mjs'
import { checkCompletion } from '../core/approval.mjs'
import { digest, ensure, stable, unique } from '../core/util.mjs'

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
  if (!targets.every(id=>relationEvidence(u,a.effect,id,symbols.get(id)))) return {...votes,status:'abstained'}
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
  const rule = {id:'ai.'+u.id,variant:facts.variant,from:u.enclosing,uncertaintyId:u.id,
    kind:a.effect,targets,evidence,complete:false,rationale:a.rationale}
  const gaps = proposalGaps(rule,u,facts,symbols,business,context)
  if (!a.complete) gaps.push('proposer-partial')
  if (!b.complete) gaps.push('reviewer-partial')
  rule.complete = !gaps.length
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
  return {...votes,status:rule.complete?'proposed':'partial',...(gaps.length && {coverageGaps:gaps}),rule}
}
