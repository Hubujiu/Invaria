import { digest, ensure, siteOf, stable } from './util.mjs'
import { Resolution, supplementalFacts, validate } from './schema.mjs'
import { businessDrift } from './business.mjs'

export function targets(facts) {
  return new Map([...facts.symbols,...facts.resources].map(s => [s.id,s]))
}

export function supplied(input,u,symbols) {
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

// Include signatures for both the candidate set and any manually supplied
// target. Moving a declaration without changing its identity is harmless.
export function evidenceDigest(u, supplemental, symbols, structural=!!u.astDigest) {
  const describe = id => {
    const s = symbols.get(id)
    return s ? [id,s.kind,s.signature,s.table,...(structural ? [s.astDigest,s.database] : [])] : [id,null]
  }
  // expression is an excerpt, including comments and whitespace. When
  // syntax is available its tokens are already covered by the scope digest.
  const {expression,...reason} = u.reason
  // Macro origin and spelling may move with the definition. Clang scopes
  // include the macro tokens and expanded cursor tree independently of line.
  const location = site => structural && u.evidence.expansionDigest ? [site?.file,u.evidence.expansionDigest] : site
  return digest([u.subject,structural ? reason : u.reason,location(u.evidence.origin),location(u.evidence.spelling),
    u.evidence.setDigest,u.evidence.candidateSetClosed,
    u.evidence.candidates.map(c => c.symbolId ? describe(c.symbolId) : [c.file,c.name,c.line,c.column]),
    ...(u.evidence.symbolHints ?? []).map(h=>[h.provider,describe(h.symbolId)]),
    ...(supplemental.calls ?? []).map(c => describe(c.to)),
    ...(supplemental.accesses ?? []).map(c => describe(c.binding))])
}
function boundEvidence(u,extra,symbols,structural,business) {
  const original = evidenceDigest(u,extra,symbols,structural)
  return business ? digest([original,business]) : original
}

// This detects accidental edits to exported claims, including status, actor
// and read/write kind. It does not authenticate the author of a review file.
export const claimDigest = ({claimDigest,...row}) => digest(row)

export function requireReviewer(prior,actor) {
  if (!prior || actor==='human') return
  const escalated = prior.status==='escalated' || prior.previousStatus==='escalated'
  ensure(!escalated && !(prior.business && prior.provenance.actor==='human'),
    'HUMAN_REQUIRED','A human must review '+prior.uncertaintyId)
}

export function makeDecision(u,symbols,extra,{status,rationale,actor,actorId,confidence,business}) {
  const row = {
    uncertaintyId:u.id,status,rationale,boundCodeDigest:u.codeDigest,
    ...(u.astDigest && {boundAstDigest:u.astDigest}),
    ...(u.dependencyDigest && {boundDependencyDigest:u.dependencyDigest}),
    ...(business && {business}),
    boundEvidenceDigest:boundEvidence(u,extra,symbols,!!u.astDigest,business),supplementalFacts:extra,
    provenance:{actor,...(actorId && {actorId}),...(confidence && {confidence}),updatedAt:new Date().toISOString()}
  }
  return validate(Resolution,{...row,claimDigest:claimDigest(row)},'decision','INVALID_RESOLUTION')
}

export function driftReason(resolution,uncertainty,symbols,context,facts) {
  const structural = !!resolution.boundAstDigest
  if (structural ? resolution.boundAstDigest!==uncertainty.astDigest :
      resolution.boundCodeDigest!==uncertainty.codeDigest) return 'code-changed'
  if (resolution.boundEvidenceDigest !== boundEvidence(uncertainty,resolution.supplementalFacts,symbols,structural,resolution.business))
    return 'evidence-changed'
  if ((structural || resolution.boundDependencyDigest) &&
      resolution.boundDependencyDigest!==uncertainty.dependencyDigest) return 'dependency-changed'
  if (resolution.business) return businessDrift(resolution.business,uncertainty,facts,symbols,context)
}
export function revalidated(resolution,uncertainty,symbols,context,facts) {
  if (!resolution || ['stale','pending'].includes(resolution.status)) return resolution
  const staleReason = driftReason(resolution,uncertainty,symbols,context,facts)
  if (!staleReason) return resolution
  const stale = { ...resolution,status:'stale',previousStatus:resolution.status,staleReason }
  return {...stale,claimDigest:claimDigest(stale)}
}

export function overlay(facts,resolutions,symbols,context) {
  const calls = [...facts.calls], accesses = [...facts.accesses]
  const uncertainties = facts.uncertainties.map(u => {
    const decision = revalidated(resolutions.get(u.id),u,symbols,context,facts)
    if (decision?.status === 'resolved') {
      const meta = { ...siteOf(u.site),uncertaintyId:u.id,provenance:decision.provenance.actor,
        ...(decision.business && {bindingId:decision.business.id}) }
      for (const c of decision.supplementalFacts.calls ?? []) calls.push({...c,...meta})
      for (const a of decision.supplementalFacts.accesses ?? []) accesses.push({...a,...meta})
    }
    if (decision?.status==='partial') {
      const extra = decision.supplementalFacts
      const businessTargets = [...(extra.calls ?? []),...(extra.accesses ?? [])].map(e=>e.to ?? e.binding)
      return {...u,status:'partial',resolution:decision,businessTargets}
    }
    return { ...u,status:decision?.status ?? 'pending',...(decision && {resolution:decision}) }
  })
  return { calls, accesses, uncertainties }
}
