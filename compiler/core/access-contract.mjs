import {digest,ensure} from './util.mjs'

// A contract describes one operand of one operation, never the reach
// of the whole expression. Other arguments, callbacks and unrecognised
// dispatches retain their own evidence and can still block a negative.
export function checkContract({contract,kind,argumentSite,previous,resourceKind,operand},id) {
  if (!contract) return
  const {basis,role,result}=contract
  const receiver=role==='receiver'
  ensure(!resourceKind && !operand && (receiver || argumentSite && kind===(role==='source'?'read':'write')) &&
    (!['field','index'].includes(basis) || receiver) &&
    (!result || receiver && kind==='write' && !previous && ['protocol','intrinsic'].includes(basis)),
  'PLUGIN_CONTRACT',id+': inconsistent operand, direction or result')
}

// A previously computed flow can be shared by multiple expressions.
// Seal each use separately. Discarding a return value must not change
// the meaning of an earlier or later use of the same method.
export function observedContract(flow,{contract,method}) {
  if (!contract) return flow
  const proof={...contract,method}
  return {...flow,contract:proof,digest:digest([flow.digest,'operand',proof])}
}

export function returnedContract(operations,method) {
  const rows=operations?.filter(op=>op.method===method)
  if (rows?.length===1 && rows[0].kind==='write' && rows[0].result)
    return {basis:'protocol',role:'receiver',result:rows[0].result}
}

// For a dynamic call the provider, hence also the result contract, may
// differ between arguments. A method replacement revokes its contract.
export function resultEffects(flow,use,symbols) {
  if (!use.resultUsed || !flow.effects) return flow
  const reads=[]
  for (const {kind,target,method} of flow.effects) if (kind==='write') {
    const contract=returnedContract(symbols.get(target)?.operations,method)
    if (contract) reads.push({kind:'read',target,method,result:contract.result})
  }
  if (!reads.length) return flow
  const effects=[...flow.effects,...reads]
  return {...flow,effects,digest:digest([flow.digest,'returned-input',effects])}
}

export function reviewedContract(flow,access) {
  if (flow?.contract) {
    const {method,...contract}=flow.contract
    return {method,contract}
  }
  const edge=flow?.effects?.find(e=>e.kind===access.kind && e.target===access.binding && e.result)
  if (edge) return {method:edge.method,contract:{basis:'protocol',role:'receiver',result:edge.result},implicit:'result-value'}
}

export function locationKind(s) {
  return s?.location?.kind ?? (s?.slot?.kind==='file' ? 'file' : undefined)
}

export function memoryState(s) {
  return s?.kind==='state' && !s.slot?.provisional && !locationKind(s) &&
    ['value','collection'].includes(s.slot?.kind)
}

// The unit of exclusion is one observed operand. An open call, an
// unresolved alias or a candidate list by itself has no negative force.
// Never use the scope selected by policy, the absence of a path, a
// reviewer's suggestion, or the name of a method to establish a bound.
export function exclusionProof(u,target,kind,symbols) {
  if (!target || u.layer!=='language' || u.kind!=='mutable-alias' ||
      u.subject.kind!=='access' || u.localReview || u.resolution || u.storageUses || u.relatedResources ||
      u.providerWrites || u.subject.propertyOperation || u.subject.parameter || u.subject.possibleTargets) return
  const {flow,missingLinkKey,symbolHints,inputGaps,dispatchWindows,dispatchInvalidated,dispatchBlocked}=u.evidence
  if (flow?.role!=='receiver' || !flow.declared || flow.truncated || flow.unboundInputs || flow.parameter ||
      flow.steps?.length || flow.targets.length!==1 || flow.targets[0]!==u.subject.targetSymbol ||
      flow.pathReview || flow.inputGaps || flow.inputGapCount || flow.effects || flow.callback || flow.consumption ||
      missingLinkKey || symbolHints?.length || inputGaps || dispatchWindows || dispatchInvalidated || dispatchBlocked ||
      u.evidence.setDigest || u.evidence.candidateCount>u.evidence.candidates?.length ||
      u.evidence.candidates?.some(c=>c.symbolId!==flow.targets[0])) return
  const source=symbols.get(flow.targets[0])
  if (!source || source.possibleAliases || source.slot?.provisional || target.slot?.provisional ||
      target.possibleAliases) return
  const {effectBound}=u.subject
  const direction=effectBound==='may-read'?'read':effectBound==='may-write'?'write':undefined
  const code=u.reason?.code
  if (direction==='read' ? !['VALUE_READ','UPDATE_INPUT','RESULT_INPUT'].includes(code) :
      direction!=='write' || code!=='VALUE_WRITE') return
  const proof={binding:source.id,kind:direction}
  // Apply the same address-space distinction as complete reviews. A
  // path carrier and the file it designates are separate logical objects.
  if (flow.operand && locationKind(source) && memoryState(target))
    return {...proof,reason:'storage-domain'}
  const {contract}=flow
  if (!memoryState(source) || !['field','index','intrinsic'].includes(contract?.basis)) return
  if (locationKind(target)) return {...proof,reason:'storage-domain'}
  if (memoryState(target) && contract.basis==='field' &&
      source.file===target.file && source.slot.owner===target.slot.owner &&
      source.slot.member!==target.slot.member && source.slot.kind==='value' && target.slot.kind==='value')
    return {...proof,reason:'distinct-field'}
  if (direction!==kind) return {...proof,reason:'direction'}
}
