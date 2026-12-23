import { evidenceDigest, withinCandidates } from './facts.mjs'
export { evidenceDigest } from './facts.mjs'
import { digest, ensure, siteOf, stable } from './util.mjs'
import { Resolution, supplementalFacts, validate } from './schema.mjs'
import { businessDrift, reviewed } from './business.mjs'
import { accountsForOperation, needsHuman } from './approval.mjs'
import { callableTarget } from './relations.mjs'
import { activationEvidence } from './activation.mjs'
import { operandEvidence } from './path-origin.mjs'
import { reviewedContract } from './access-contract.mjs'
import { withReview } from './review-files.mjs'

export { targets } from './facts.mjs'

const destinations = extra=>[...(extra.calls ?? []),...(extra.accesses ?? [])].map(e=>e.to ?? e.binding)

export function supplied(input,u,symbols,view) {
  ensure([input.to,input.binding,input.supplementalFacts].filter(Boolean).length === 1,
    'INVALID_RESOLUTION','Supply one target, binding or supplementalFacts object')
  const from = u.enclosing
  const facts = input.supplementalFacts ?? (input.to ? { calls:[{ from,to:input.to }] } :
    { accesses:[{ from,binding:input.binding,kind:input.kind }] })
  validate(supplementalFacts,facts,'supplementalFacts','INVALID_RESOLUTION')
  const edges = [...(facts.calls ?? []),...(facts.accesses ?? [])]
  ensure(edges.length > 0 && new Set(edges.map(stable)).size === edges.length,'INVALID_RESOLUTION','Empty or duplicate supplemental facts')
  ensure(withinCandidates(view,u,destinations(facts)),'INVALID_RESOLUTION','Target outside the closed candidate set')
  for (const e of edges) {
    ensure(e.from === from,'INVALID_RESOLUTION','Edge must start at ' + from)
    const target = symbols.get(e.to ?? e.binding)
    ensure(e.to ? target?.kind === 'function' : ['resource','state'].includes(target?.kind),
      'INVALID_RESOLUTION','Unknown or incompatible target ' + (e.to ?? e.binding))
    if (e.to) ensure(callableTarget(u.evidence,e.to,target),'INVALID_RESOLUTION',
      'No compatible dispatch or consumption for '+e.to)
  }
  return facts
}

function boundEvidence(u,extra,symbols,structural,business) {
  const original = evidenceDigest(u,extra,symbols,structural)
  const standard = business ? digest([original,business]) : original
  return u.localReview ? digest([standard,'local-review',u.localReview.digest]) : standard
}

// This detects accidental edits to exported claims, including status, actor
// and read/write kind. It does not authenticate the author of a review file.
export const claimDigest = ({claimDigest,...row}) => digest(row)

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
  uncertainty = withReview(uncertainty,context,facts,symbols,resolution.supplementalFacts,resolution.business?.evidence)
  const structural = !!resolution.boundAstDigest
  if (structural ? resolution.boundAstDigest!==uncertainty.astDigest :
      resolution.boundCodeDigest!==uncertainty.codeDigest) return 'code-changed'
  if (!withinCandidates(facts,uncertainty,destinations(resolution.supplementalFacts))) return 'evidence-changed'
  if (resolution.boundEvidenceDigest !== boundEvidence(uncertainty,resolution.supplementalFacts,symbols,structural,resolution.business)) {
    // A provider can also be explicit evidence in a business declaration.
    // Report the more specific reason when that evidence changed too.
    if (resolution.business && businessDrift(resolution.business,uncertainty,facts,symbols,context)==='business-evidence-changed')
      return 'business-evidence-changed'
    return 'evidence-changed'
  }
  if ((structural || resolution.boundDependencyDigest) &&
      resolution.boundDependencyDigest!==uncertainty.dependencyDigest) return 'dependency-changed'
  if (resolution.business) {
    const reason = businessDrift(resolution.business,uncertainty,facts,symbols,context)
    if (reason) return reason
  }
  const {status,supplementalFacts:extra,provenance,business} = resolution
  if (provenance.actor==='ai' && needsHuman(uncertainty,status,business,reviewed(context,uncertainty,facts?.variant),extra))
    return 'review-required'
  if (!accountsForOperation(uncertainty,status,extra,symbols,{actor:provenance.actor,business,facts})) return 'evidence-changed'
}
export function revalidated(resolution,uncertainty,symbols,context,facts) {
  if (!resolution || ['stale','pending'].includes(resolution.status)) return resolution
  const staleReason = driftReason(resolution,uncertainty,symbols,context,facts)
  if (!staleReason) return resolution
  return staleDecision(resolution,staleReason)
}

export function staleDecision(resolution,staleReason) {
  const stale = { ...resolution,status:'stale',previousStatus:resolution.status,staleReason }
  return {...stale,claimDigest:claimDigest(stale)}
}

export function overlay(facts,resolutions,symbols,context) {
  const calls = [...facts.calls], accesses = []
  for (const access of facts.accesses) {
    // L2 retains one syntax operation. Both effects reach the active
    // model, anchored at the operand and at the enclosing update.
    if (access.previous) {
      const {previous,...write} = access
      accesses.push({...write,...previous,kind:'read',implicit:'previous-value'})
    } else if (access.contract?.result) accesses.push({...access,kind:'read',implicit:'result-value'})
    accesses.push(access)
  }
  const uncertainties = facts.uncertainties.map(u => {
    const decision = revalidated(resolutions.get(u.id),u,symbols,context,facts)
    u = withReview(u,context,facts,symbols,decision?.supplementalFacts,decision?.business?.evidence)
    if (decision?.status === 'resolved') {
      const meta = { ...siteOf(u.site),uncertaintyId:u.id,provenance:decision.provenance.actor,
        ...(decision.business && {bindingId:decision.business.id}) }
      for (const c of decision.supplementalFacts.calls ?? [])
        calls.push({...c,...meta,...activationEvidence(u,c.to)})
      for (const a of decision.supplementalFacts.accesses ?? []) accesses.push({...a,...meta,
        ...reviewedContract(u.evidence.flow,a),
        ...(u.evidence.argumentSite && {argumentSite:u.evidence.argumentSite}),
        ...operandEvidence(u.evidence.flow,a.binding),
        ...(u.evidence.implicit && a.kind==='read' && {implicit:u.evidence.implicit})})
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
