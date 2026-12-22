import { digest, siteOf } from './util.mjs'

export function targets(facts) {
  return new Map([...facts.symbols,...facts.resources].map(s => [s.id,s]))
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
export function driftReason(resolution,uncertainty,symbols) {
  const structural = !!resolution.boundAstDigest
  if (structural ? resolution.boundAstDigest!==uncertainty.astDigest :
      resolution.boundCodeDigest!==uncertainty.codeDigest) return 'code-changed'
  if (resolution.boundEvidenceDigest !== evidenceDigest(uncertainty,resolution.supplementalFacts,symbols,structural))
    return 'evidence-changed'
  if ((structural || resolution.boundDependencyDigest) &&
      resolution.boundDependencyDigest!==uncertainty.dependencyDigest) return 'dependency-changed'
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
