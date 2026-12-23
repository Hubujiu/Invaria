import { eachBuild } from '../../core/stage.mjs'
import { ensure } from '../../core/util.mjs'
import { staleDecision } from '../../core/overlay.mjs'
import { assignModules, bindEntities } from './bindings.mjs'
import { scopeUncertainties } from './uncertainties.mjs'

// The L2 record intentionally has no policy or reviewer-dependent scope.
// In particular a reassigned parameter can lose all of its value-flow
// evidence. Absence of a candidate must never authorize that dispatch.
function openInvocation(u) {
  return u.subject.kind==='call' && !u.evidence.candidateSetClosed &&
    (u.kind==='dynamic-dispatch' || u.kind==='mutable-alias' || u.subject.parameter ||
      u.evidence.flow?.role==='invoke' && u.evidence.flow.parameter)
}

function protectedSite(u) {
  return u.scope==='CRITICAL_PROTECTED' || u.entities.length>0
}

// An AI decision can hide the very frontier that required review, or
// introduce a call reaching a protected entity several hops downstream.
// Use the existing owner, argument and branch analysis on both graphs.
// Neither scratch model is published or written into the language facts.
export function protectedApprovals(build,work,store,rows,preview) {
  const ids = new Set(), blocked = new Set()
  if (!rows.size || !Object.keys(store.policy()?.entities ?? {}).length) return blocked
  for (const u of build.facts.uncertainties) {
    const row = rows.get(u.id)
    if (row && (row.provenance.actor==='ai' || preview?.has(u.id)) &&
        ['resolved','dismissed'].includes(row.status) && openInvocation(u)) ids.add(u.id)
  }
  if (!ids.size) return blocked
  function scoped(decisions) {
    const sample = {...build}
    assignModules(sample,work,store,decisions)
    bindEntities(sample)
    scopeUncertainties(sample,work,{store})
    return sample.model.uncertainties.filter(u=>ids.has(u.id))
  }
  const active = new Map(rows)
  let current = scoped(active)
  // An older decision might already have expired for a more specific
  // reason. Preserve that reason and exclude it from this comparison.
  for (const u of current) if (!['resolved','dismissed'].includes(u.status)) ids.delete(u.id)
  if (!ids.size) return blocked
  const before = new Map(active)
  for (const id of ids) before.delete(id)
  const original = new Set(scoped(before).filter(protectedSite).map(u=>u.id))
  for (;;) {
    const denied = current.filter(u=>ids.has(u.id) && (original.has(u.id) || protectedSite(u)))
    if (!denied.length) return blocked
    for (const {id} of denied) {
      blocked.add(id)
      ids.delete(id)
      active.set(id,staleDecision(active.get(id),'review-required'))
    }
    if (!ids.size) return blocked
    // Withdrawing one edge can reopen paths suppressed by that decision.
    current = scoped(active)
  }
}

export const assign = eachBuild('l1.assignModules',(build,work,{store})=>{
  const rows = new Map(store.resolutions().map(row=>[row.uncertaintyId,row]))
  for (const id of protectedApprovals(build,work,store,rows)) {
    // Reject new claims atomically. Existing approvals can lose their
    // evidence after a source, policy or decision edit, including undo.
    const requested = work.change?.actor==='ai' && work.change.id===id ||
      Array.isArray(work.change?.imported) && work.change.imported.includes(id)
    ensure(!requested,'HUMAN_REQUIRED','A human must review '+id)
    const stale = staleDecision(rows.get(id),'review-required')
    rows.set(id,stale)
    work.expiredApprovals ??= []
    work.expiredApprovals.push(stale)
  }
  assignModules(build,work,store,rows)
})
