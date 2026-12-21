import { excerpt, indexModel, routeData } from './route.mjs'
import { selectVariant, verdict } from './verdict.mjs'
import { literal, term } from './search.mjs'
import { limits } from './snapshot.mjs'
import { moduleDependencies, possibleCalls, coverageRows, tracePath, testHints, referenceSites } from './graph.mjs'

function integer(value,fallback,min,max) {
  if (value===undefined) return fallback
  if (!Number.isSafeInteger(value) || value<min || value>max) throw Error('Invalid range ('+min+'..'+max+')')
  return value
}
function page(rows,{offset,limit}) {
  const first = integer(offset,0,0,1000000)
  const last = first + integer(limit,8,1,30)
  return {total:rows.length,offset:first,next:last<rows.length?last:undefined,rows:rows.slice(first,last)}
}
function location(site) {
  return {file:site.file,line:site.line,column:site.column}
}

// Dispatching through one declaration can produce hundreds of obligations.
// Group only identical unresolved contracts, never a name, or a proven breach.
function callback(d) {
  if(d.status!=='unknown'||d.rule!=='UNRESOLVED')return
  const p=d.proof
  const declaration=p?.contract??(p?.kind==='callback'?p.origin:null)
  if(declaration)return {name:declaration.name??p.detail,...location(declaration)}
}

// Shared by the CLI and the MCP transport. Methods are pure and closed over
// a verified snapshot. A query never names a file on the host filesystem.
export function navigatorFor(model,{textIndex}={}) {
  const {files,symbols,incoming} = indexModel(model)
  const gate=verdict(model)
  const revision=(model.revision||model.digest)?.slice(0,12)
  const stamp={revision,status:gate.status,exit:gate.exit,requiresApproval:!!model.pr?.policy.requiresApproval}
  if(model.checks)Object.assign(stamp,{variant:model.variant,variants:model.checks.map(c=>c.id)})
  const catalog=[]
  function index(key,terms,row,doc) {
    catalog.push({key:key.toLowerCase(),terms:terms.filter(Boolean).map(s=>s.toLowerCase()),row,doc:doc?.toLowerCase()})
  }
  const affected=new Map(), bindings=new Map(), entries=new Map()
  for (const e of model.entities) {
    bindings.set(e.binding,e.id)
    for(const [i,id] of e.targets.entries())if(id) {
      if(!entries.has(id))entries.set(id,[])
      entries.get(id).push({entity:e.id,entry:e.entries[i]})
    }
    index(e.id,[e.owner,e.binding,...e.entries],{kind:'entity',id:e.id,owner:e.owner,binding:e.binding,entries:e.entries})
    for(const id of [e.binding,...e.targets]){
      if(!affected.has(id)) affected.set(id,[])
      affected.get(id).push(e.id)
    }
  }
  for(const a of model.facts.accesses){
    const id=bindings.get(a.binding)
    if(!id) continue
    if(!affected.has(a.from)) affected.set(a.from,[])
    if(!affected.get(a.from).includes(id)) affected.get(a.from).push(id)
  }
  for (const m of model.modules) {
    const note=m.note?.state==='current'?m.note:undefined
    index(m.id,[note?.title],{kind:'module',id:m.id,files:m.files.length},note?.text)
  }
  for (const f of Object.keys(model.sources)) index(f.split('/').at(-1),[f],{kind:'file',id:f,module:files.get(f)})
  for (const s of symbols.values()) index(s.name,[s.id,s.signature],{kind:s.kind,id:s.id,line:s.line,
    module:files.get(s.file),...(entries.has(s.id) && {routes:entries.get(s.id)})},s.doc)
  for(const c of model.contracts??[])if(c.verification)index(c.id,[c.entry,c.verification.test],
    {kind:'contract',id:c.id,target:c.target,test:c.verification.test,routes:entries.get(c.target),
      module:files.get(symbols.get(c.target)?.file)},c.verification.intent)
  function find({query='',limit,offset,module}={}) {
    const value=query.trim(), q=value.toLowerCase()
    if(query)term(query)
    const exact=[],prefix=[],docs=[],references=[],other=[]
    for(const item of catalog) {
      if(!q && item.row.kind!=='entity') continue
      if(module!==undefined && (item.row.module??item.row.owner??item.row.id)!==module)continue
      if(item.key===q || item.row.id.toLowerCase()===q) exact.push(item.row)
      else if(item.key.startsWith(q)) prefix.push(item.row)
      else if(item.doc?.includes(q)) {
        const rows=item.row.routes?docs:other
        rows.push({...item.row,reason:item.row.kind==='module'?'guide':item.row.kind==='contract'?'intent':'documentation'})
      } else if(item.terms.some(t=>t.includes(q))||item.key.includes(q))references.push(item.row)
    }
    const rows=[...exact,...prefix,...docs,...references,...other]
    if(q) {
      const seen=new Set(rows.filter(r=>r.kind==='file').map(r=>r.id))
      const hits=literal(model,files,textIndex,{query:value,module,first:0,count:Object.keys(model.sources).length,
        onePerFile:true,includeSource:false})
      for(const hit of hits.rows)if(!seen.has(hit.file))
        rows.push({kind:'source',id:hit.file,...hit,reason:'literal'})
    } else if(module!==undefined && !model.modules.some(m=>m.id===module))throw Error('Unknown module')
    return {...stamp,...page(rows,{offset,limit})}
  }
  function search({query,limit,offset,module,includeSource=true}) {
    return {...stamp,...literal(model,files,textIndex,{query,first:integer(offset,0,0,limits.bytes),
      count:integer(limit,8,1,30),module,includeSource})}
  }
  function refs({target,direction,kind,module,limit,offset}) {
    return {...stamp,...referenceSites(model,{target,direction,kind,module,
      offset:integer(offset,0,0,limits.bytes),limit:integer(limit,8,1,30)})}
  }
  function impact({target,depth,limit,offset,possible=false}) {
    const max=integer(depth,4,1,12)
    const pending=new Map(), identified=new Set()
    function addRoot(id) {pending.set(id,0)}
    if (symbols.has(target)) addRoot(target)
    else if (Object.hasOwn(model.sources,target)) {
      addRoot(target+'#<module>')
      for (const s of symbols.values()) if(s.file===target) addRoot(s.id)
    } else {
      const e=model.entities.find(e=>e.id===target)
      if (!e) throw Error('Use an exact entity, source path or symbol ID from find')
      addRoot(e.binding)
    }
    // One witness per affected symbol, at its shortest observed distance.
    // Additional callers are independently discoverable at lower depths.
    const rows=[]
    let depthLimited=false
    for(const [id,distance] of pending) {
      for(const entity of affected.get(id)??[]) identified.add(entity)
      for(const site of incoming.get(id)??[]) {
        if(pending.has(site.from)) continue
        if(distance===max) {depthLimited=true;continue}
        pending.set(site.from,distance+1)
        if(!possible)rows.push({distance:distance+1,kind:site.kind??'call',from:site.from,to:id,
          line:site.line,column:site.column,via:site.via,library:site.library,resolution:site.resolution,database:site.database,
          ...(site.proof?{proof:site.proof}:{})})
      }
    }
    const {rows:candidates,depthLimited:more}=possibleCalls(model,pending,max)
    if(possible&&more)depthLimited=true
    const tests=testHints(model,identified)
    return {...stamp,target,entities:[...identified],depth:max,depthLimited,
      ...(tests.length?{tests}:{}),...(possible||candidates.length?{possibleSites:candidates.length,possible}:{}),
      ...page(possible?candidates:rows,{offset,limit})}
  }
  function changes({offset,limit,policy=false}={}) {
    const impact=model.pr?.impact?.find(i=>i.variant===model.variant)
    if(!impact)throw Error('Use a PR model compiled with change analysis')
    const proposal=model.pr.policy
    const effects=proposal.effects
    if(policy) {
      if(proposal.changed&&!effects)throw Error('Recompile the PR to compare policy declarations')
      const {rows,...summary}=effects??{rows:[],counts:{widened:0,narrowed:0,changed:0}}
      return {...stamp,scope:'policy',valid:!proposal.error,...summary,...page(rows,{offset,limit})}
    }
    const {before,after}=impact
    const list=new Map()
    for(const {file,distance} of before.rows)list.set(file,{file,before:distance})
    for(const {file,distance} of after.rows)list.set(file,{...list.get(file),file,after:distance})
    const rows=[...list.values()].map(r=>({...r,change:r.before===0?r.after===0?'modified':'removed':
      r.after===0?'added':'dependent'}))
    const entities=new Set([...before.entities,...after.entities])
    return {...stamp,...(effects&&{policy:{counts:effects.counts,baselineOnly:effects.baselineOnly,
      ...(effects.pairsOmitted&&{pairsOmitted:true})}}),
      entities:[...entities],modules:[...new Set([...before.modules,...after.modules])],
      tests:testHints(model,entities),required:(model.contracts??[]).filter(c=>c.verification &&
        c.verification.state!=='passed').map(c=>c.id),...page(rows,{offset,limit})}
  }
  function deps({module,limit,offset}={}) {
    return {...stamp,...page(moduleDependencies(model,module),{offset,limit})}
  }
  function coverage({offset,limit}={}) {
    const {rows,...totals}=coverageRows(model)
    return {...stamp,...totals,...page(rows,{offset,limit})}
  }
  function trace({start,end,depth,offset,limit}) {
    const {rows,...data}=tracePath(model,start,end,integer(depth,12,1,64))
    return {...stamp,...data,...page(rows,{offset,limit})}
  }
  const observations=new Map()
  for(const [origin,list] of [['trusted',model.diagnostics],['proposal',model.pr?.policy.candidate??[]]]) {
    for(const d of list) if(!observations.has(d.id)) observations.set(d.id,{origin,d})
  }
  if (model.pr?.policy.error) {
    const {error,errorFile}=model.pr.policy
    observations.set('policy-error',{origin:'proposal',d:{id:'policy-error',rule:'POLICY_INVALID',
      file:errorFile??'invaria.json',line:1,column:1,message:error,status:'unknown'}})
  }
  function findings({entity,limit,offset,groupCallbacks=false,related}={}) {
    if(entity && !model.entities.some(e=>e.id===entity) &&
      !model.pr?.policy.candidate?.some(d=>d.entity===entity)) throw Error('Unknown entity')
    if(groupCallbacks && related!==undefined)throw Error('Use groupCallbacks or related separately')
    const retained = new Set(gate.pr?.retained)
    const state=d=>!model.pr?undefined:retained.has(d.id)?'retained':'added'
    const key=({d,origin},contract)=>JSON.stringify([origin,state(d),d.variant,d.entity,d.message,
      contract,d.proof.candidates])
    let filter
    if(related!==undefined) {
      const item=observations.get(related)
      const contract=item && callback(item.d)
      if(!contract || (entity && item.d.entity && item.d.entity!==entity))
        throw Error('Use a callback diagnostic ID in this snapshot and scope')
      filter=key(item,contract)
    }
    const rows=[]
    const grouped=new Map()
    let sites=0
    for(const item of observations.values()) {
      const {origin,d}=item
      if(entity && d.entity && d.entity!==entity) continue
      const contract=(filter || groupCallbacks) && callback(d)
      const signature=contract && key(item,contract)
      if(filter && filter!==signature)continue
      sites++
      if(groupCallbacks && contract && grouped.has(signature)){
        grouped.get(signature).count++
        continue
      }
      const row={id:d.id,rule:d.rule,entity:d.entity,...location(d),origin,
        ...(d.variant?{variant:d.variant}:{}),
        ...(d.trace?.length?{traceLength:d.trace.length,write:location(d.trace.at(-1))}:{}),
        state:state(d)}
      if(groupCallbacks && contract){
        grouped.set(signature,Object.assign(row,{contract,count:1}))
      }
      rows.push(row)
    }
    return {...stamp,...(groupCallbacks?{sites}:{}),...page(rows,{offset,limit})}
  }
  function explain({id,limit,offset}){
    const row=observations.get(id)
    if(!row) throw Error('Unknown diagnostic ID. Use findings in this snapshot.')
    const {origin,d}=row
    const policy=model.entities.find(e=>e.id===d.entity)
    const slice=page(d.trace?.length?d.trace:d.dependency?.path??[d],{offset,limit})
    const proposal=model.pr?.policy
    const contracts=!d.contract?undefined:origin!=='proposal'?selectVariant(model,d.variant).contracts:
      d.variant && d.variant!=='default'?proposal?.contractVariants?.find(v=>v.variant===d.variant)?.contracts:proposal?.contracts
    const contract=contracts?.find(c=>c.id===d.contract)
    return {...stamp,id,origin,rule:d.rule,entity:d.entity,classification:d.status,
      ...(d.variant?{findingVariant:d.variant}:{}),
      detail:d.message.slice(0,400).toWellFormed(),truncated:d.message.length>400||undefined,
      trustedOwner:policy?.owner,allowed:policy?.entries,at:location(d),contract,
      dependency:d.dependency?{from:d.dependency.from,to:d.dependency.to,rule:d.dependency.rule}:undefined,...slice,
      rows:slice.rows.map(s=>({...location(s),from:s.from,to:s.to,binding:s.binding,via:s.via,
        ...(s.proof?{proof:s.proof}:{}),
        ...(s.context?{kind:'reference'}:{})}))}
  }
  function route({entity,entry,includeSource=true,caller}) {
    return {revision,...routeData(model,entity,entry,includeSource,caller)}
  }
  function read({file,line,lines,column}) {
    const start=integer(line,1,1,100000000)
    const count=integer(lines,5,1,12)
    const source=excerpt(model,file,start,start+count-1,integer(column,1,1,20000000))
    return {...stamp,file,line:start,source}
  }
  return {find,search,refs,impact,changes,trace,deps,coverage,findings,explain,route,read}
}
