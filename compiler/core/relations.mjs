import { position } from './util.mjs'

// Shared by the review pipeline and the offline path walker. These functions
// read only the issue and declarations in its original build. The projection
// may list a wider set for inspection than it can traverse as an operation.
export function isOperation(u) {
  return u.kind!=='conditional-inactive' && u.subject.effectBound!=='may-escape' &&
    ['call','access','resource'].includes(u.subject.kind)
}

// The callable's body is distinct from the object returned by invoking it.
export function executionMatches(symbol,flow) {
  if (!symbol?.execution) return true
  return flow?.role==='invoke' && (flow.consumption===symbol.execution ||
    flow.consumption==='any' && ['sync','async'].includes(symbol.execution))
}

export function callableTarget(evidence,id,symbol) {
  return symbol?.kind==='function' && !evidence?.dispatchInvalidated?.includes(id) &&
    executionMatches(symbol,evidence?.flow)
}

// A relation can be inspected or proposed when this returns an edge. The
// same guard is used for static alternatives, drafts, partial decisions and
// old approvals. Only a separate coverage check can close the operation.
export function relationEvidence(u,kind,to,symbol) {
  const {dispatchWindows,dispatchBlocked,flow,update,implicit} = u.evidence
  if (dispatchBlocked || !isOperation(u)) return
  const call = kind==='call'
  if (call ? !callableTarget(u.evidence,to,symbol) :
      !['read','write'].includes(kind) || !['state','resource'].includes(symbol?.kind)) return
  if (flow?.callback && (!call || !flow.targets.includes(to))) return
  const ranges = dispatchWindows?.find(w=>w.target===to)?.ranges
  if (dispatchWindows && (!call || !ranges)) return
  // The initial read and the write-back of a compound operation have
  // independent sites. A partial suggestion must respect that distinction.
  const {effectBound} = u.subject
  const observed = u.subject.kind==='access' && flow?.role==='receiver' &&
    ['may-read','may-write'].includes(effectBound)
  if (update || implicit==='previous-value' || flow?.contract?.result) {
    if (call || effectBound!=='may-'+kind) return
  } else if (observed && !call && effectBound!=='may-'+kind) return
  return {kind,to,...(ranges && {dispatchRanges:ranges})}
}

// An open resource question can carry a conservative upper bound before
// an operation has been identified. A human may attest to a read of that
// exact resource at this site. A reusable rule, another target or a write
// witness cannot be justified by that observation.
function reviewedRead(u,{extra,symbols,facts}) {
  const {targetSymbol,propertyOperation,possibleTargets} = u.subject
  const {candidates,candidateSetClosed,...details} = u.evidence
  const resource = symbols.get(targetSymbol)
  if (u.layer!=='framework' || propertyOperation || possibleTargets || candidateSetClosed!==false ||
      candidates.length!==1 || candidates[0].symbolId!==targetSymbol || Object.keys(details).length ||
      resource?.kind!=='resource' || resource.fileFields?.length || u.storageUses?.length ||
      u.relatedResources?.length || u.providerWrites?.length || !facts ||
      extra.calls?.length || extra.accesses?.length!==1 || extra.accesses[0].binding!==targetSymbol) return false
  const write = row=>row.from===u.enclosing && row.kind==='write' && !position(row,u.site)
  return !facts.operations.some(write) && !facts.accesses.some(write)
}

// A method call can stand for one access kind if every supplied receiver
// has that same contract. The actual reviewed targets are checked separately.
export function matchesEffect(u,kind,direct) {
  const {effectBound} = u.subject, {flow} = u.evidence
  if (direct && u.subject.kind==='resource' && effectBound==='may-write' && kind==='read')
    return reviewedRead(u,direct)
  // The single-site API can record a human's observed downstream accesses
  // for an otherwise unbound call. A reusable declaration has no such
  // observation. Neither path can change a witnessed read into a write.
  if (direct && u.subject.kind==='call' && !flow && !u.evidence.candidateSetClosed &&
      ['may-call','unknown-effect'].includes(effectBound)) return true
  if (u.subject.kind==='call' && kind!=='call') return !!(
    effectBound==='may-call' && flow?.role==='receiver' && (flow.parameter || direct) &&
    !flow.truncated && !flow.unboundInputs && !flow.inputGaps && !u.evidence.inputGaps &&
    flow.targets.length && flow.effects?.length &&
    (direct ? flow.effects.some(e=>e.kind===kind) :
      flow.effects.length===flow.targets.length && flow.effects.every(e=>e.kind===kind)) &&
    flow.targets.every(id=>flow.effects.some(e=>e.target===id)))
  return isOperation(u) && (u.subject.kind==='call' || kind!=='call') &&
    (effectBound==='unknown-effect' || effectBound==='may-'+kind)
}

// Declarations contribute review scope. Only a use with an identified
// source and destination can also contribute a possible secondary write.
export function storageUse(u,use,symbols) {
  const provider = symbols.get(use.from)
  return u.subject.effectBound==='may-write' && !!use.storage &&
    (provider?.kind==='function' || use.from===u.enclosing) &&
    ['state','resource'].includes(symbols.get(use.storage)?.kind)
}
