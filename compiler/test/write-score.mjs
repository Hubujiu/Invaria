import assert from 'node:assert/strict'

export const writes = effect => effect==='write' || effect==='conditional-write'
export const effects = ['query','read','lock','write','conditional-write','unknown']
const ratio = (a,b) => b ? a/b : null

function checkTargets({id,effect,writeTargets,targetsComplete}) {
  assert(Array.isArray(writeTargets) && writeTargets.every(t=>typeof t==='string' && t.trim()) &&
    writeTargets.length===new Set(writeTargets).size,'Invalid writeTargets: '+id)
  assert(writes(effect) || !writeTargets.length,'Only positive decisions can claim writes: '+id)
  assert(targetsComplete===undefined || typeof targetsComplete==='boolean','Invalid targetsComplete: '+id)
  assert(!writes(effect) || !targetsComplete || writeTargets.length,'Missing claimed write target: '+id)
}

function referenceIds(sites) {
  assert(Array.isArray(sites),'Expected an array of references')
  const ids = new Set()
  for (const {id,effect,writeTargets=[],targetsComplete=true} of sites) {
    assert(typeof id==='string' && id.trim(),'Invalid reference ID')
    assert(!ids.has(id),'Duplicate reference: '+id)
    // A reference can establish absence of persistence without establishing
    // a query or a read, for example an assignment to an in-memory cache.
    assert(effects.includes(effect) || effect==='no-write','Unknown reference effect: '+effect)
    checkTargets({id,effect,writeTargets,targetsComplete})
    assert(writes(effect) || effect==='unknown' || targetsComplete,'Open target set on a negative reference: '+id)
    ids.add(id)
  }
  return ids
}

function predictionIndex(predictions,sites) {
  assert(Array.isArray(predictions),'Expected an array of predictions')
  const ids = referenceIds(sites)
  const index = new Map()
  for (const row of predictions) {
    const {id,effect,writeTargets=[],targetsComplete} = row
    assert(ids.has(id),'ID outside the frozen cohort: '+id)
    assert(!index.has(id),'Duplicate prediction: '+id)
    assert(effects.includes(effect),'Unknown predicted effect: '+effect)
    checkTargets({id,effect,writeTargets,targetsComplete})
    index.set(id,{effect,writeTargets,targetsComplete:targetsComplete ?? (!writes(effect) || !!writeTargets.length)})
  }
  return index
}

// Score the write decision and (site, model) pairs separately. A correct yes
// with the wrong model earns no credit for the affected resource.
export function scoreReferences(sites,predictions) {
  const index = predictionIndex(predictions,sites)
  const reference = {write:0,nonWrite:0,unknown:0}
  const decisions = {tp:0,fp:0,tn:0,fn:0,abstained:0,abstainedWrites:0,abstainedNonWrites:0}
  const targets = {tp:0,fp:0,fn:0,abstained:0,exact:0,wrong:0,incomplete:0,unverified:0}
  const errors = [], byEffect = {}
  for (const row of sites) {
    const {id,effect,writeTargets:expected=[],targetsComplete=true} = row
    const predicted = index.get(id) ?? {effect:'unknown',writeTargets:[],targetsComplete:false}
    const actual = predicted.effect
    const bucket = byEffect[effect] ??= {}
    bucket[actual] = (bucket[actual] ?? 0)+1
    if (effect==='unknown') {
      reference.unknown++
      errors.push({id,reason:'unverified-reference'})
      continue
    }
    const positive = writes(effect), claimed = writes(actual)
    reference[positive?'write':'nonWrite']++
    if (actual==='unknown') {
      decisions.abstained++
      decisions[positive?'abstainedWrites':'abstainedNonWrites']++
      targets.abstained += expected.length
      errors.push({id,reason:index.has(id)?'abstained':'missing-prediction',expected,expectedWrite:positive})
      continue
    }
    const decision = positive ? (claimed?'tp':'fn') : (claimed?'fp':'tn')
    decisions[decision]++
    const missing = expected.filter(t=>!predicted.writeTargets.includes(t))
    const extra = predicted.writeTargets.filter(t=>!expected.includes(t))
    targets.tp += expected.length-missing.length
    if (targetsComplete) targets.fp += extra.length
    else targets.unverified += extra.length
    const incomplete = claimed && !predicted.targetsComplete
    if (incomplete) targets.abstained += missing.length
    else targets.fn += missing.length
    if (positive && claimed) {
      if (incomplete || !targetsComplete) targets.incomplete++
      else if (missing.length || extra.length) targets.wrong++
      else targets.exact++
    }
    if (positive!==claimed || incomplete || !targetsComplete || missing.length || extra.length) {
      errors.push({id,decision,...(incomplete ? {unreported:missing}:{missing}),
        ...(targetsComplete ? {extra}:{unverified:extra})})
    }
  }
  const known = reference.write+reference.nonWrite
  decisions.coverage = ratio(known-decisions.abstained,known)
  for (const counts of [decisions,targets]) {
    counts.precision = ratio(counts.tp,counts.tp+counts.fp)
    counts.recall = ratio(counts.tp,counts.tp+counts.fn)
  }
  decisions.overallRecall = ratio(decisions.tp,reference.write)
  targets.overallRecall = ratio(targets.tp,targets.tp+targets.fn+targets.abstained)
  return {total:sites.length,reference,decisions,targets,byEffect,errors}
}
