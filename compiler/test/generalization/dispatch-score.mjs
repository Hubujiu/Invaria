import {group,stable} from '../../core/util.mjs'
import {agreed,at,compareEffects,includes,outcome,position,same,target,uniqueRows,within,yes} from './outcomes.mjs'

// Evaluate an invocation at its exact expression independently of any
// possible enclosing route or downstream resource. A local alternative at
// an external operation is a different error from a missed callback.
function eventCalls(a,b,row,issues,items,flags) {
  const {site} = row, local = a.kind==='local', kind = agreed(a.kind,b.kind)
  if (kind==='disputed' || !same(a.target,b.target)) flags.push({site,type:'callDispute'})
  if (kind==='local' || kind==='constructor') {
    const truth = same(a.target,b.target)?'yes':'disputed'
    items.push(outcome(kind,site,truth,includes(row.calls,a.target),includes(row.candidates,a.target),
      {target:target(a.target),...(a.nominal && {nominal:true})}))
  }
  if (kind==='callback') {
    // This checks for an open invocation frontier, never whether the
    // callback is guaranteed to execute or all its targets are known.
    const boundary = issues.some(u=>u.kind!=='conditional-inactive' &&
      (u.subject==='call' && u.bound!=='may-escape' || u.role==='invoke'))
    items.push(outcome('callback',site,'yes',boundary,false,{source:a.callback}))
    for (const t of a.candidates ?? []) {
      items.push(outcome('callbackTarget',site,'yes',includes(row.calls,t),includes(row.candidates,t),
        {target:target(t),singleReference:true}))
    }
  }
  if (kind==='external' || kind==='conversion') {
    items.push(outcome('externalAsLocal',site,'no',row.calls.length,row.candidates.length))
  }
  for (const [bucket,addresses] of [['confirmed',row.calls],['candidate',row.candidates]]) {
    for (const address of addresses) {
      if (at(address,a.target) || a.candidates?.some(t=>at(address,t))) continue
      const type = local && kind==='local' && same(a.target,b.target) ? 'otherLocal' :
        kind==='literal' ? 'literal' : kind==='external' || kind==='conversion' ? 'externalAsLocal' : 'outsideCall'
      flags.push({site,type,bucket,address})
    }
  }
}

function routeCalls(a,b,row,items,flags) {
  const {site} = row
  const truth = same(a.handler,b.handler)?'yes':'disputed'
  const handler = includes(row.inputs,a.handler)
  const entry = a.entry ?? a.handler
  items.push(outcome('handler',site,truth,handler,false,{target:target(a.handler)}))
  items.push(outcome('referenceInside',site,truth,includes(row.referencesInside,a.handler),false))
  items.push(outcome(a.entry?'wrappedEntry':'plainEntry',site,same(entry,b.entry ?? b.handler)?'yes':'disputed',
    includes(row.entries ?? row.inputs,entry),false,{target:target(entry)}))
  items.push(outcome('registrationAsExecution',site,truth==='yes'?'no':'disputed',
    includes(row.calls,a.handler) || includes(row.calls,a.entry),includes(row.candidates,a.handler) ||
    includes(row.candidates,a.entry)))
  for (const address of row.inputs) if (!at(address,a.handler) && !at(address,a.entry)) {
    flags.push({site,type:'otherInput',address})
  }
  const selected = row.effects.filter(e=>at(e.input,a.handler))
  if (selected.length>1) flags.push({site,type:'ambiguous',count:selected.length})
  return handler && selected.length===1 ? selected[0] : undefined
}

// The first labeler supplied a catalog of resource ranges. The second
// supplied declaration lines. Keep disagreements and extra declarations
// visible even if neither engine has a prediction at the site.
function writes(a,b,definitions,staticWrites,candidates,complete,items,flags) {
  const {site} = a
  const ranges = Object.entries(definitions)
  const key = address=>{
    const matches = ranges.filter(([,s])=>within(address,s))
    return matches.length===1 ? matches[0][0] : undefined
  }
  const other = new Set()
  for (const point of b.writes) {
    const address = target(point), name = key(address)
    if (name) other.add(name)
    else flags.push({site,type:'outsideReference',address})
  }
  const confirmed = new Set(), possible = new Set()
  for (const [bucket,addresses,seen] of [['confirmed',staticWrites,confirmed],['candidate',candidates,possible]]) {
    for (const address of uniqueRows(addresses)) {
      const name = key(address)
      if (name) seen.add(name)
      else flags.push({site,type:'outsideWrite',bucket,address})
    }
  }
  const judgments = new Set()
  for (const [resource] of ranges) {
    const ref = a.writes.includes(resource), alt = other.has(resource)
    const truth = compareEffects({...a,positive:ref},{...b,positive:alt})
    judgments.add(truth)
    items.push(outcome('writeTarget',site,truth,confirmed.has(resource),possible.has(resource),{
      resource,...(ref!==alt && {primary:ref,second:alt}),...(complete && {complete:true})}))
  }
  const truth = judgments.has('yes') ? 'yes' :
    judgments.has('disputed') || other.size!==b.writes.length ? 'disputed' :
    judgments.has('unknown')?'unknown':'no'
  // This is strictly the site-level flag. A write to the wrong resource
  // can never satisfy the per-resource measure above.
  items.push(outcome('writeSite',site,truth,confirmed.size,possible.size,{...(complete && {complete:true})}))
  if (a.open || b.open) flags.push({site,type:'open'})
  if (b.doubtful) flags.push({site,type:'doubtful'})
}

export function evaluateDispatch(data,rows,metadata,items,flags) {
  const {group,primary,second,definitions} = data
  for (const row of rows) {
    const {site} = row, a = primary[site], b = second[site]
    const issues = row.issues.map(id=>metadata.issues[id])
    for (const issue of issues) if (issue.truncated) flags.push({site,type:issue.truncated})
    if (row.collision) flags.push({site,type:'collision'})
    for (const edge of row.unattributed ?? []) flags.push({site,type:'unattributed',edge})
    if (group==='routes') {
      const handler = routeCalls(a,b,row,items,flags)
      if (handler?.truncated) flags.push({site,type:'truncated'})
      const effects = list=>(list ?? []).filter(e=>e.kind==='write').map(e=>e.target)
      writes(a,b,definitions,effects(handler?.confirmed),effects(handler?.possible),
        handler?.complete && !handler.truncated,items,flags)
    } else {
      eventCalls(a,b,row,issues,items,flags)
      writes(a,b,definitions,[...row.writes,...(row.indirectWrites ?? [])],
        [...(row.possibleWrites ?? []),...(row.possibleIndirectWrites ?? [])],false,items,flags)
    }
  }
}

export function evaluateDelegates(data,rows,metadata,items,flags) {
  const {sites,primary,second} = data
  for (const row of rows) {
    const {site} = row, s = sites[site], a = primary[site], b = second[site]
    items.push(outcome('parameterPath',site,agreed(yes(a.bound),yes(b.bound)),false,includes(row.passed,s.candidate),
      {target:target(s.candidate),timing:agreed(a.timing,b.timing)}))
    for (const address of row.passed) {
      if (!sites.some(t=>stable([position(t),position(t.via),t.slot])===stable([position(s),position(s.via),s.slot]) &&
          at(address,t.candidate))) flags.push({site,type:'outsidePath',address})
    }
  }
  const projected = []
  for (const list of group(rows,r=>stable(position(sites[r.site]))).values()) {
    const [{site}] = list
    const calls = uniqueRows(list.flatMap(r=>r.calls))
    const candidates = uniqueRows(list.flatMap(r=>r.candidates))
    const ids = new Set(list.flatMap(r=>r.issues))
    for (const id of ids) if (metadata.issues[id].truncated) flags.push({site,type:metadata.issues[id].truncated})
    for (const address of uniqueRows([...calls,...candidates])) {
      if (!list.some(r=>at(address,sites[r.site].candidate))) flags.push({site,type:'outsideInvocation',address})
    }
    items.push(outcome('assumedInvocation',site,'no',calls.length,false))
    const keys = group(list,r=>stable(target(sites[r.site].candidate).slice(0,3)))
    for (const batch of keys.values()) {
      const indices = batch.map(r=>r.site)
      const s = sites[indices[0]]
      const positive = labels=>yes(indices.some(i=>labels[i].bound))
      const truth = agreed(positive(primary),positive(second))
      const extra = {target:target(s.candidate),indices}
      items.push(outcome('parameterTarget',indices[0],truth,false,includes(candidates,s.candidate),extra))
      projected.push({site:indices[0],truth,indices,dispatch:list.map(r=>r.site),candidate:s.candidate})
    }
  }
  return projected
}
