import { excerpt, indexModel, routeData } from './route.mjs'
import { verdict } from './verdict.mjs'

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
export function navigatorFor(model) {
  const {files,symbols,incoming} = indexModel(model)
  const gate=verdict(model)
  const revision=(model.revision||model.digest)?.slice(0,12)
  const stamp={revision,status:gate.status,exit:gate.exit,requiresApproval:!!model.pr?.policy.requiresApproval}
  if(model.checks)Object.assign(stamp,{variant:model.variant,variants:model.checks.map(c=>c.id)})
  const catalog=[]
  function index(key,terms,row) {
    catalog.push({key:key.toLowerCase(),terms:terms.join(' ').toLowerCase(),row})
  }
  const affected=new Map(), bindings=new Map()
  for (const e of model.entities) {
    bindings.set(e.binding,e.id)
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
  for (const m of model.modules) index(m.id,[m.title],{kind:'module',id:m.id,files:m.files.length})
  for (const f of Object.keys(model.sources)) index(f.split('/').at(-1),[f],{kind:'file',id:f,module:files.get(f)})
  for (const s of symbols.values()) index(s.name,[s.id],{kind:s.kind,id:s.id,line:s.line,module:files.get(s.file)})
  function find({query='',limit,offset}={}) {
    const q=query.trim().toLowerCase()
    const exact=[],prefix=[],other=[]
    for(const item of catalog) {
      if(!q && item.row.kind!=='entity') continue
      if(item.key===q || item.row.id.toLowerCase()===q) exact.push(item.row)
      else if(item.key.startsWith(q)) prefix.push(item.row)
      else if(item.terms.includes(q)||item.key.includes(q)) other.push(item.row)
    }
    return {...stamp,...page([...exact,...prefix,...other],{offset,limit})}
  }
  function impact({target,depth,limit,offset}) {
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
        rows.push({distance:distance+1,kind:site.kind??'call',from:site.from,to:id,
          line:site.line,column:site.column,via:site.via,library:site.library,resolution:site.resolution,database:site.database,
          ...(site.proof?{proof:site.proof}:{})})
      }
    }
    return {...stamp,target,entities:[...identified],depth:max,depthLimited,...page(rows,{offset,limit})}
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
    if(entity && !model.entities.some(e=>e.id===entity)) throw Error('Unknown entity')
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
    const slice=page(d.trace?.length?d.trace:[d],{offset,limit})
    return {...stamp,id,origin,rule:d.rule,entity:d.entity,classification:d.status,
      ...(d.variant?{findingVariant:d.variant}:{}),
      detail:d.message.slice(0,400).toWellFormed(),truncated:d.message.length>400||undefined,
      trustedOwner:policy?.owner,allowed:policy?.entries,at:location(d),...slice,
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
  return {find,impact,findings,explain,route,read}
}
