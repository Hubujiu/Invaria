// Shared, deterministic projections. Keep dependency reachability separate from
// confirmed call paths and from explicitly unresolved dispatch alternatives.
import { compare } from './snapshot.mjs'
import { moduleLinks, describeLink } from './dependencies.mjs'
import { indexModel } from './route.mjs'

const current=(model,d)=>!d.variant || d.variant===model.variant

// These three lists are ordered by physical location by the fact compiler.
// Merge their cursors so a high-fanout query holds only its requested page.
const stride=128
const refPages=new WeakMap()
const occurrence=s=>s.proof?.occurrence??1
const order=(a,b)=>compare(a.file,b.file)||a.line-b.line||a.column-b.column||occurrence(a)-occurrence(b)
function* references(facts,kind,checkpoint) {
  const lists=[]
  if(!kind || kind==='call')lists.push({sites:facts.calls,index:0,as:'call'})
  if(!kind || kind==='reference')lists.push({sites:facts.references??[],index:0,as:'reference'})
  if(!kind || !['call','reference'].includes(kind))lists.push({sites:facts.accesses,index:0})
  if(checkpoint)for(const [i,group] of lists.entries())group.index=checkpoint[i]
  while(true){
    let source,site
    for(const group of lists) {
      const row=group.sites[group.index]
      if(row && (!site || order(row,site)<0)){ source=group; site=row }
    }
    if(!site)return
    const type=source.as??site.kind
    if(!kind||type===kind)yield [type,site,lists]
    source.index++
  }
}

export function referenceSites(model,{target,direction='in',kind,module,offset,limit}) {
  const {symbols,files}=indexModel(model)
  const entity=model.entities.find(e=>e.id===target)
  const file=typeof target==='string' && Object.hasOwn(model.sources,target)
  const moduleScope=typeof target==='string' && target.endsWith('#<module>') &&
    Object.hasOwn(model.sources,target.slice(0,-9))
  if(!file && !entity && !moduleScope && !symbols.has(target))
    throw Error('Use an exact entity, source path or symbol ID from find')
  if(!['in','out'].includes(direction))throw Error('Use direction in or out')
  if(kind!==undefined && !['call','reference','write','read','unknown'].includes(kind))
    throw Error('Use kind call, reference, write, read or unknown')
  if(module!==undefined && !model.modules.some(m=>m.id===module))throw Error('Unknown module')
  const inbound=direction==='in', anchor=entity?.binding??target
  // Keep cursors every 128 matching sites for the most recent query only.
  // A pinned reader can jump to an arbitrary page without rescanning all
  // facts or retaining a second graph. Different builds use separate models.
  const key=JSON.stringify([target,direction,kind,module])
  const previous=refPages.get(model)
  const cached=previous?.key===key
  const checkpoints=cached?previous.checkpoints:[]
  const block=Math.floor(offset/stride)
  const rows=[]
  let matched=cached?block*stride:0
  if(!cached || offset<previous.total)for(const [type,site,lists] of references(model.facts,kind,checkpoints[block])) {
    const to=site.to??site.binding
    if(file?(inbound?symbols.get(to)?.file:site.file)!==target:(inbound?to:site.from)!==anchor)continue
    const peer=files.get(inbound?site.file:symbols.get(to)?.file)
    if(module!==undefined && peer!==module)continue
    if(!cached && matched%stride===0)checkpoints.push(lists.map(g=>g.index))
    if(matched++<offset || rows.length===limit)continue
    const {from,file:src,line,column,method,resolution,context,via,library,database,proof}=site
    rows.push({kind:type,from,to,file:src,line,column,peer,method,context,resolution,via,library,database,
      ...(proof ? {proof}:{})})
    if(cached && (rows.length===limit || matched===previous.total))break
  }
  const total=cached?previous.total:matched
  if(!cached)refPages.set(model,{key,checkpoints,total})
  // A diagnostic can refer to a call, access, or an enclosing declaration.
  // Report co-located findings only. Never infer an extra edge from one.
  if(rows.length && model.diagnostics.length)addFindings(model,rows)
  return {target,direction,...(entity?{binding:entity.binding,owner:entity.owner}:{}),
    total,offset,next:offset+limit<total?offset+limit:undefined,rows}
}

// A high-fanout violation can have as many diagnostics as references.
// Sort just their integer offsets, stably preserving ties and the model.
const byPosition=new WeakMap()
function addFindings(model,rows) {
  const diagnostics=model.diagnostics
  let positions=byPosition.get(diagnostics)
  if(!positions){
    positions=new Uint32Array(diagnostics.length)
    for(let i=0;i<positions.length;i++)positions[i]=i
    positions.sort((a,b)=>order(diagnostics[a],diagnostics[b]))
    byPosition.set(diagnostics,positions)
  }
  for(const row of rows) {
    let low=0,high=positions.length,count=0
    while(low<high) {
      const mid=(low+high)>>>1
      if(order(diagnostics[positions[mid]],row)<0)low=mid+1
      else high=mid
    }
    for(let i=low;i<positions.length;i++) {
      const d=diagnostics[positions[i]]
      if(order(d,row))break
      if(current(model,d) && ++count<=8)(row.findings??=[]).push(d.id)
    }
    if(count>8)row.findingCount=count
  }
}

export function moduleDependencies(model,module) {
  if(module!==undefined && !model.modules.some(m=>m.id===module))throw Error('Unknown module')
  const {files,symbols}=indexModel(model)
  const observed=model.boundaries?.observed??moduleLinks(model.facts,files,symbols).map(describeLink)
  const findings=new Map()
  for(const d of model.diagnostics)if(current(model,d) && d.dependency) {
    for(const {from,to} of d.dependency.path??[d.dependency]) {
      const key=from+':'+to
      if(!findings.has(key))findings.set(key,[])
      findings.get(key).push(d.id)
    }
  }
  return observed.filter(d=>!module || d.from===module || d.to===module)
    .map(d=>({...d,findings:findings.get(d.from+':'+d.to)}))
}

export function possibleCalls(model,visited,max=Infinity) {
  const rows=[]
  let depthLimited=false
  for(const d of model.diagnostics)if(current(model,d) && d.status==='unknown' && d.proof?.candidates) {
    // A potential call is itself one step beyond its confirmed target.
    const candidates=d.proof.candidates.filter(c=>{
      if(!c.target || !visited.has(c.target))return false
      if(visited.get(c.target)<max)return true
      depthLimited=true
      return false
    })
    if(candidates.length)rows.push({id:d.id,file:d.file,line:d.line,column:d.column,
      kind:'possible',targets:candidates.map(c=>c.target)})
  }
  return {rows,depthLimited}
}

export function testHints(model,entities) {
  return (model.contracts??[]).filter(c=>c.verification && entities.has(c.entity)).map(c=>({
    contract:c.id,test:c.verification.test,state:c.verification.state
  }))
}

// Traverse only resolved calls and the terminal access. A reference is not an
// invocation. Prefer an actual mutation over a read in the same function.
export function tracePath(model,start,end,max) {
  const {symbols,edges,incoming}=indexModel(model)
  const goal=symbols.has(end)?end:model.entities.find(e=>e.id===end)?.binding
  if(symbols.get(start)?.kind!=='function' || !symbols.has(goal))
    throw Error('Use an exact function ID and a target symbol ID or entity')
  const pending=new Map([[start,{depth:0}]])
  let limited=false
  const terminal=new Map()
  // The reverse index orders writes before reads for the same binding.
  if(symbols.get(goal).kind==='state')for(const site of incoming.get(goal)??[])
    if((site.kind==='write'||site.kind==='read') && !terminal.has(site.from))terminal.set(site.from,site)
  for(const [id,row] of pending) {
    if(pending.has(goal))break
    const visit=(to,site)=>{
      if(pending.has(to))return
      if(row.depth===max) {limited=true;return}
      pending.set(to,{depth:row.depth+1,site})
    }
    if(terminal.has(id))visit(goal,terminal.get(id))
    for(const call of edges.get(id)??[])visit(call.to,call)
  }
  const rows=[]
  if(pending.has(goal))for(let id=goal;id!==start;) {
    const {site:s,depth}=pending.get(id)
    rows.push({distance:depth,from:s.from,to:id,kind:s.kind??'call',file:s.file,line:s.line,column:s.column,
      via:s.via,resolution:s.resolution,proof:s.proof,method:s.method,database:s.database,library:s.library})
    id=s.from
  }
  return {start,end,found:pending.has(goal),depthLimited:limited && !pending.has(goal),rows:rows.reverse()}
}

export function coverageRows(model) {
  const groups=new Map(),counts=[]
  for(const adapter of model.facts.adapters??[]) {
    const row={adapter:adapter.id,engine:adapter.engine,files:adapter.files.length,
      functions:0,signatures:0,calls:0,writes:0,reads:0,uncertainAccesses:0,unresolved:0,
      inactiveRanges:0,entries:0,writePaths:0,unknown:0,violations:0}
    counts.push(row)
    for(const file of adapter.files)groups.set(file,row)
  }
  const add=(site,key)=>{const group=groups.get(site?.file);if(group)group[key]++}
  for(const s of model.facts.symbols)if(s.kind==='function'){
    add(s,'functions')
    if(s.signature)add(s,'signatures')
  }
  for(const c of model.facts.calls)add(c,'calls')
  for(const a of model.facts.accesses)add(a,({write:'writes',read:'reads',unknown:'uncertainAccesses'})[a.kind])
  for(const p of model.facts.problems)add(p,'unresolved')
  for(const skipped of model.facts.skipped??[])add(skipped,'inactiveRanges')
  const {symbols}=indexModel(model)
  let missingEntries=0,otherDiagnostics=0
  for(const e of model.entities)for(const [i,id] of e.targets.entries()) {
    if(!symbols.has(id))missingEntries++
    add(symbols.get(id),'entries')
    if(e.paths?.[i])add(symbols.get(id),'writePaths')
  }
  for(const d of model.diagnostics)if(current(model,d)) {
    if(!groups.has(d.file))otherDiagnostics++
    add(d,d.status==='unknown'?'unknown':'violations')
  }
  return {missingEntries,otherDiagnostics,rows:counts}
}

// Both snapshots are required: a removed file has no callers in the head.
// Walk file dependencies conservatively, including initialization and imports.
// This is a test-selection aid only. A signed test subject still covers all inputs.
export function affectedFiles(model,changed,sources) {
  const {files,symbols}=indexModel(model)
  const reverse=new Map()
  function link(site,target) {
    if(!target || target===site.file)return
    if(!reverse.has(target))reverse.set(target,new Set())
    reverse.get(target).add(site.file)
  }
  for(const site of model.facts.calls)link(site,symbols.get(site.to)?.file)
  for(const site of model.facts.references??[])link(site,symbols.get(site.to)?.file)
  for(const site of model.facts.accesses)link(site,symbols.get(site.binding)?.file)
  for(const site of model.facts.imports)link(site,site.target)
  const seen=new Map()
  for(const f of changed)if(Object.hasOwn(sources,f))seen.set(f,0)
  const entities=new Set(),modules=new Set()
  for(const [f,depth] of seen) {
    if(files.has(f))modules.add(files.get(f))
    for(const caller of reverse.get(f)??[])if(!seen.has(caller))seen.set(caller,depth+1)
  }
  const ids=new Map()
  for(const e of model.entities) {
    for(const id of [e.binding,...e.targets]) {
      if(id) {
        if(!ids.has(id))ids.set(id,[])
        ids.get(id).push(e.id)
      }
      if(seen.has(symbols.get(id)?.file))entities.add(e.id)
    }
  }
  for(const s of [...model.facts.calls,...model.facts.accesses,...model.facts.references??[]])
    if(seen.has(s.file))for(const e of ids.get(s.to??s.binding)??[])entities.add(e)
  const rows=[...seen].map(([file,distance])=>({file,distance}))
    .sort((a,b)=>a.distance-b.distance||compare(a.file,b.file))
  return {entities:[...entities].sort(compare),modules:[...modules].sort(compare),rows}
}
