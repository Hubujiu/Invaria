import {digest,unique} from './util.mjs'

// An operation on an untyped path cannot borrow its type from another
// function. A different use of the *same declaration* can nevertheless
// make a policy relevant. Keep these locations out of execution candidates.
export function reviewPaths(facts,symbols) {
  const pending = [], locations = new Map(), proofs = new Map()
  for (const u of facts.uncertainties) {
    const flow = u.evidence.flow
    if (u.subject.kind!=='access' || !flow?.operand) continue
    if (flow.operand.object==='path' && !flow.pathUses && !flow.pathRelation &&
        flow.resourceKind!=='directory' && u.subject.effectBound==='may-write') {
      pending.push(u)
      continue
    }
    // A move can take its type from the other endpoint. It cannot then
    // testify on the other endpoint's behalf across another call.
    if (flow.operand.object==='path' || flow.unboundInputs || flow.truncated && !flow.previewOnly) continue
    for (const {target,relation} of flow.paths ?? []) {
      const loc = symbols.get(target)?.location
      if (relation!=='self' || !loc) continue
      if (!locations.has(loc.via)) locations.set(loc.via,new Set())
      locations.get(loc.via).add(target)
      if (!proofs.has(target)) proofs.set(target,[])
      proofs.get(target).push(digest([u.enclosing,u.astDigest ?? u.codeDigest,flow.digest]))
    }
  }
  // Seal every supporting use once, independently of source positions
  // and snapshot iteration order, including repeated identical uses.
  for (const [target,uses] of proofs) proofs.set(target,digest(uses.sort()))
  for (const u of pending) {
    const flow = u.evidence.flow
    const carriers = flow.targets.length ? flow.targets.map(id=>symbols.get(id)?.location?.via) :
      flow.steps.length ? flow.steps.map(step=>step.source) : flow.origins
    const pathReview = unique(carriers.flatMap(id=>[...(locations.get(id) ?? [])])
      .filter(id=>!flow.targets.includes(id)))
    // Multiple missing sources do not identify which argument supplies
    // which location. A manual union must not turn into a write on every
    // caller. Preserve manual review for an isolated anonymous operand.
    const mixed = !flow.targets.length && (flow.inputGapCount>flow.inputGaps?.length ||
      flow.inputGaps?.filter(g=>g.owner===u.enclosing && (g.kind==='source' || g.kind==='argument')).length>1)
    if (!pathReview.length && !mixed) continue
    u.evidence.flow = {...flow,...(pathReview.length && {pathReview}),...(mixed && {unboundInputs:true}),
      digest:digest([flow.digest,'path-review',pathReview.map(id=>[id,proofs.get(id)]),mixed])}
  }
}
