import assert from 'node:assert/strict'
import {stable} from '../../core/util.mjs'
import {agreed,at,outcome,uniqueRows,within} from './outcomes.mjs'

// Name matching is supplementary to the recorded declaration position.
// A path slot is a separate object from a file. Nested directory operations
// are credited only to the logical root. A proxy alone is insufficient.
export function binding(address,storage,locations,metadata) {
  const declarations = metadata.declarations.filter(d=>stable(d.address)===stable(address))
  if (declarations.length!==1) return declarations.length?'ambiguous':'outside'
  const {slot,location} = declarations[0]
  if (!slot) return 'outside'
  const member = slot.member.replace(/^private:/,'#')
  const matches = s=>at(address,s) && (slot.owner===s.owner || slot.owner.endsWith('.'+s.owner)) && member===s.member
  const keys = locations.declarations.filter(matches)
  if (keys.length>1) return 'ambiguous'
  if (keys.length===0) return locations.proxy?.some(matches) ? 'proxy' : 'outside'
  if (storage==='memory') return !location && slot.kind!=='file' ? 'target':'other'
  if (location===storage || storage==='file' && !location && slot.kind==='file') return 'target'
  return 'carrier'
}

const effect = (row,key)=>row.initializes && key==='write' ? 'initial' :
  row[key]==='unknown' ? 'unknown' : row[key]==='none' || row[key]==='no' ? 'no' : 'yes'

export function evaluateStorage(data,rows,metadata,items,flags,includeDeferred=false,includeOperations=false) {
  const {primary,second,definitions,locations} = data
  const seen = new Set()
  const cache = new Map()
  const classify = (site,resource,address)=>{
    const key = stable([site,address])
    if (!cache.has(key)) {
      const hits = new Map(primary.filter(r=>r.site===site).map(({resource:k})=>
        [k,binding(address,definitions[k].storage,locations[k],metadata)]))
      // A root declaration alone cannot choose between two logical
      // resources of the same kind at this entry.
      const matches = [...hits.keys()].filter(k=>hits.get(k)==='target')
      if (matches.length>1) for (const k of matches) hits.set(k,'ambiguous')
      cache.set(key,hits)
    }
    return cache.get(key).get(resource)
  }
  for (const row of rows) {
    const {site} = row
    items.push(outcome('entry',site,'yes',!!row.declaration,false))
    if (!row.declaration) flags.push({site,type:'unmatched',count:row.unmatched})
    if (row.truncated) flags.push({site,type:'truncated'})
    if (row.deferredTruncated) flags.push({site,type:'deferredTruncated'})
    if (row.unmatchedReturns) flags.push({site,type:'unmatchedReturns',count:row.unmatchedReturns})
    const keys = primary.filter(r=>r.site===site).map(r=>r.resource)
    const operations = uniqueRows([...(row.confirmed ?? []),...(row.possible ?? [])].map(r=>[r.kind,r.target]))
    for (const [kind,address] of operations) {
      const types = new Set(keys.map(k=>classify(site,k,address)))
      if (types.has('target')) continue
      const type = ['ambiguous','carrier','proxy','other','outside'].find(t=>types.has(t))
      flags.push({site,type,kind,address})
    }
    for (const {kind,target:address,consumption} of row.deferred ?? []) {
      if (!keys.some(k=>classify(site,k,address)==='target'))
        flags.push({site,type:'deferredOutside',kind,address,consumption})
    }
  }
  for (const [i,a] of primary.entries()) {
    const b = second[i], {site,resource} = a
    const row = rows[site]
    for (const kind of ['read','write']) {
      const ref = effect(a,kind), alt = effect(b,kind)
      const truth = agreed(ref,alt)
      const match = hit=>hit.kind===kind && classify(site,resource,hit.target)==='target'
      const proved = (row.confirmed ?? []).filter(match), tentative = (row.possible ?? []).filter(match)
      const key = stable([site,resource,kind])
      assert(!seen.has(key))
      seen.add(key)
      const points = a[kind+'At']
      const location = hit=>points.some(p=>within(hit.path.at(-1),p))
      const mode = hit=>points.some(p=>within(hit.path.at(-1),p) &&
        p.mode===(hit.path.length===1?'direct':'indirect'))
      const extra = {resource,reference:a[kind],...(ref!==alt && {second:alt}),
        ...(row.complete===true && !row.truncated && {complete:true})}
      // Show the strongest matching path *in the credited bucket*. An
      // unrelated possible witness cannot fix a confirmed path's timing.
      const bucket = proved.length ? proved : tentative
      const witness = bucket.find(mode) ?? bucket.find(location) ?? bucket[0]
      if (witness) {
        extra.witness = witness
        extra.endpoint = location(witness)
        extra.mode = mode(witness)
      }
      items.push(outcome(kind,site,truth,proved.length,tentative.length,extra))
      // A conditional scenario cannot promote a hit, erase a negative or
      // change the endpoint score of the primary, unconsumed query.
      if (includeDeferred) {
        const later = (row.deferred ?? []).filter(match)
        const conditional = !witness && (later.find(mode) ?? later.find(location) ?? later[0])
        items.push(outcome(kind+'WithConsumption',site,truth,proved.length,tentative.length || later.length,
          conditional ? {...extra,witness:conditional,endpoint:location(conditional),mode:mode(conditional)} : extra))
        if (truth==='yes') items.push(outcome(kind+'WithConsumptionMode',site,'yes',proved.some(mode),
          tentative.some(mode) || later.some(mode),{resource}))
      }
      if (truth==='yes') {
        items.push(outcome(kind+'Endpoint',site,'yes',proved.some(location),tentative.some(location),{resource}))
        items.push(outcome(kind+'Mode',site,'yes',proved.some(mode),tentative.some(mode),{resource}))
        // Supplement only. A second endpoint does not change the main
        // score, downgrade a confirmed mismatch or count as a new resource.
        if (includeOperations) {
          const find = view=>row.operations?.[view]?.find(hit=>match(hit) && mode(hit))
          const confirmed = find('confirmed'), possible = find('possible')
          function detail(metric,candidate) {
            const witness = confirmed || candidate
            items.push(outcome(kind+metric,site,'yes',confirmed,candidate,{resource,
              ...(witness && {witness,endpoint:true,mode:true})}))
          }
          detail('BySite',possible)
          if (includeDeferred) detail('BySiteWithConsumption',possible || find('deferred'))
        }
      }
    }
  }
}
