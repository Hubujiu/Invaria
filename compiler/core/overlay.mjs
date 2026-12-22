import { digest, siteOf } from './util.mjs'

export function targets(facts) {
  return new Map([...facts.symbols,...facts.resources].map(s => [s.id,s]))
}

// Include signatures for both the candidate set and any manually supplied
// target. Moving a declaration without changing its identity is harmless.
export function evidenceDigest(u, supplemental, symbols) {
  const describe = id => {
    const s = symbols.get(id)
    return s ? [id,s.kind,s.signature,s.table] : [id,null]
  }
  return digest([u.subject,u.reason,u.evidence.origin,u.evidence.spelling,u.evidence.setDigest,u.evidence.candidateSetClosed,
    u.evidence.candidates.map(c => c.symbolId ? describe(c.symbolId) : [c.file,c.name,c.line,c.column]),
    ...(supplemental.calls ?? []).map(c => describe(c.to)),
    ...(supplemental.accesses ?? []).map(c => describe(c.binding))])
}
export function driftReason(resolution,uncertainty,symbols) {
  if (resolution.boundCodeDigest !== uncertainty.codeDigest) return 'code-changed'
  if (resolution.boundEvidenceDigest !== evidenceDigest(uncertainty,resolution.supplementalFacts,symbols))
    return 'evidence-changed'
}
export function revalidated(resolution,uncertainty,symbols) {
  if (!resolution || ['stale','pending'].includes(resolution.status)) return resolution
  const staleReason = driftReason(resolution,uncertainty,symbols)
  return staleReason ? { ...resolution,status:'stale',previousStatus:resolution.status,staleReason } : resolution
}

export function overlay(facts,resolutions,symbols) {
  const calls = [...facts.calls], accesses = [...facts.accesses]
  const uncertainties = facts.uncertainties.map(u => {
    const decision = revalidated(resolutions.get(u.id),u,symbols)
    if (decision?.status === 'resolved') {
      const meta = { ...siteOf(u.site),uncertaintyId:u.id,provenance:decision.provenance.actor }
      for (const c of decision.supplementalFacts.calls ?? []) calls.push({...c,...meta})
      for (const a of decision.supplementalFacts.accesses ?? []) accesses.push({...a,...meta})
    }
    return { ...u,status:decision?.status ?? 'pending',...(decision && {resolution:decision}) }
  })
  return { calls, accesses, uncertainties }
}
