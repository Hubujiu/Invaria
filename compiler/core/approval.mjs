import {exclusionProof,locationKind,memoryState} from './access-contract.mjs'
import { matchesEffect, relationEvidence } from './relations.mjs'
import { ensure } from './util.mjs'

export const pending = u => !['resolved','dismissed'].includes(u.status)

// A method has the same obligations when the receiver was returned,
// re-exported or passed in. Derive them before inspecting the proposed edges.
const hasReceiverEffects = flow=>flow?.role==='receiver' && !!flow.effects?.length

// These checks apply equally to the single-issue API, the binding planner,
// imported decisions and replay after undo. A partial suggestion adds no
// active edge. A dismissal, like a resolution, removes the open frontier.
export function needsHuman(u,status,business,receipt,extra) {
  if (!['resolved','dismissed'].includes(status)) return false
  const {flow,candidateSetClosed} = u.evidence
  // Search results may identify a nearby definition, but cannot stand in
  // for the missing link or independently establish a dispatch.
  if (u.evidence.missingLinkKey || !candidateSetClosed && u.evidence.symbolHints?.length) return true
  if (u.localReview || u.evidence.dispatchBlocked || u.evidence.dispatchWindows || u.evidence.dispatchInvalidated || u.subject.propertyOperation ||
      flow?.consumption || flow?.callback ||
      u.evidence.inputGaps || flow?.inputGaps || flow?.unboundInputs || flow?.parameter && flow.targets.length>1) return true
  if (['may-write','may-escape'].includes(u.subject.effectBound) || flow?.effects?.some(e=>e.kind==='write') ||
      u.subject.kind==='call' && extra.accesses?.length ||
      extra.accesses?.some(a=>a.kind==='write')) return true
  if (hasReceiverEffects(flow) || flow?.role==='receiver' && u.subject.kind==='access') return true
  // An existing independent opinion cannot be converted to a direct AI
  // approval by removing the generated declaration or its analysis field.
  return business?.analysis ? !candidateSetClosed : !!receipt
}

export {locationKind}

// A path operand without an established type may refer to either kind of
// storage. A child expression still designates its enclosing directory.
export function openPath(flow) {
  return flow?.operand?.object==='path' && !flow.pathRelation && flow.resourceKind!=='directory'
}

// A decision covers an operation, not one invocation of a shared helper.
// Omitting an independently supplied input would erase that caller's open
// question and could produce a false negative in both policy and queries.
function coversInputs(u,extra) {
  const {flow} = u.evidence
  if (flow?.unboundInputs || flow?.pathReview) return false
  // A witnessed path operand cannot be exchanged for a different owner's
  // location just because both locations have the same kind. An anonymous
  // path still admits a reviewed binding in its compatible domain.
  const rooted = flow?.resourceKind && flow.operand && flow.paths?.length
  const witnessed = flow?.contract && flow.targets.length &&
    (flow.contract.result || flow.contract.role!=='receiver')
  if (flow?.callback && (!flow.targets.length || flow.inputGaps)) return false
  if (!rooted && !witnessed && !hasReceiverEffects(flow) && !flow?.callback && !flow?.parameter &&
      !(flow?.targets?.length && flow.steps?.some(step=>step.viaResult))) return true
  if (flow.truncated) return false
  // An additional target has no argument at any of these call sites. A
  // complete review would otherwise make it active on every path. A partial
  // review may still document other possibilities for investigation.
  if (flow.role==='invoke') return !extra.accesses?.length &&
    flow.targets.every(id=>extra.calls?.some(c=>c.to===id)) &&
    extra.calls?.every(c=>flow.targets.includes(c.to))
  const has = (id,kind)=>extra.accesses?.some(a=>a.binding===id && a.kind===kind)
  if (flow.effects) return !extra.calls?.length && flow.effects.every(e=>has(e.target,e.kind)) &&
    extra.accesses?.every(a=>flow.effects.some(e=>e.kind===a.kind && e.target===a.binding))
  const bound = u.subject.effectBound
  if (u.subject.kind==='access' && ['may-read','may-write'].includes(bound))
    return flow.targets.every(id=>has(id,bound.slice(4))) && extra.accesses?.every(a=>flow.targets.includes(a.binding))
  return true
}

// For an observed operation the kind is known, even when its receiver is
// open. Other upper bounds (e.g. a dynamic call) can admit other outcomes.
export function accountsForOperation(u,status,extra,symbols,review) {
  if (u.localReview?.missing && ['resolved','dismissed'].includes(status)) return false
  const direct = review?.actor==='human' && !review.business && {extra,symbols,facts:review.facts}
  for (const {to} of extra.calls ?? []) {
    const edge=relationEvidence(u,'call',to,symbols.get(to))
    if (!edge || status==='resolved' && (edge.dispatchRanges || !matchesEffect(u,'call'))) return false
  }
  for (const {kind,binding} of extra.accesses ?? [])
    if (!relationEvidence(u,kind,binding,symbols.get(binding)) || status==='resolved' &&
        (!matchesEffect(u,kind,direct) || exclusionProof(u,symbols.get(binding),kind,symbols))) return false
  if (status==='resolved' && !coversInputs(u,extra)) return false
  const {flow} = u.evidence
  if (status!=='resolved' || u.subject.kind!=='access' || flow?.role!=='receiver') return true
  const effect = u.subject.effectBound
  if (!['may-read','may-write'].includes(effect)) return true
  // Each observed operand has its own approval. Adding one valid access
  // must not authorize another operand, a call, or an incompatible domain.
  if (extra.calls?.length || !extra.accesses?.length) return false
  const receivers = flow.targets.map(id=>symbols.get(id))
  const kinds = new Set(receivers.map(locationKind).filter(Boolean))
  if (!kinds.size && openPath(flow)) {
    kinds.add('file')
    kinds.add('directory')
  } else if (!kinds.size && flow.resourceKind) kinds.add(flow.resourceKind)
  // A known memory operation cannot be satisfied by file I/O alone. An
  // unknown alias, a provisional slot or an incomplete search cannot make
  // that distinction. A shortened evidence preview still has all targets.
  const memoryOnly = !kinds.size && receivers.length>0 && (!flow.truncated || flow.previewOnly) &&
    receivers.every(memoryState)
  return extra.accesses.every(a=>{
    const kind = locationKind(symbols.get(a.binding))
    return kinds.size ? kinds.has(kind) : !memoryOnly || !kind
  })
}

export function checkCompletion(u,status,extra,symbols,review) {
  ensure(accountsForOperation(u,status,extra,symbols,review),'INVALID_RESOLUTION',
    u.id+(u.localReview?.missing ? ': required local review files are missing from this snapshot' :
      u.subject.effectBound==='may-escape' ? ': a value escape cannot establish an invocation or access' :
      u.evidence.dispatchBlocked ? ': this dispatch has no executable window before the wait' :
      u.evidence.dispatchInvalidated ? ': the original dispatch evidence no longer applies' :
      u.evidence.dispatchWindows ? ': only partial calls with an observed dispatch window are supported' :
      u.evidence.flow?.pathReview ? ': another operation uses the same path with a different or unverified type, leave it partial' :
      u.evidence.flow?.callback ? ': include only the callable inputs of this argument, or leave the binding partial' :
      u.evidence.flow?.unboundInputs ? ': the supplied inputs cannot be separated, leave the binding partial' :
      status==='resolved' && !coversInputs(u,extra) ? ': include the observed effects of every supplied input or leave the binding partial' :
      u.evidence.update ? ': review each part of the update separately on compatible resources' :
      ': complete the observed operation on a compatible resource or leave the binding partial'))
}

export function checkApproval(u,status,business,receipt,extra,actor) {
  ensure(actor==='human' || !needsHuman(u,status,business,receipt,extra),'HUMAN_REQUIRED',
    'A human must review '+u.id)
}

export const requiresReviewer = prior=>prior && (prior.status==='escalated' ||
  prior.previousStatus==='escalated' || (prior.business && prior.provenance.actor==='human'))

export function requireReviewer(prior,actor,store,id) {
  if (actor==='human') return
  // Archival on disappearance is not a human decision to release a hold.
  ensure(!requiresReviewer(prior ?? store.archivedPrior(id)),'HUMAN_REQUIRED','A human must review '+id)
}
