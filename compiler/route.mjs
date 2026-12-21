import { verdict } from './verdict.mjs'
import { lineIndex } from './snapshot.mjs'

// The pure reader imports no analysis tooling. Index once for long-lived
// clients. Freshly compiled models already contain shortest path witnesses.
const indices = new WeakMap()
export function indexModel(model) {
  const existing=indices.get(model)
  if(existing) return existing
  const symbols=new Map(model.facts.symbols.map(x=>[x.id,x]))
  const files=new Map(), incoming=new Map(), edges=new Map()
  for(const m of model.modules) for(const f of m.files) files.set(f,m.id)
  function add(map,key,site) {
    if(!map.has(key)) map.set(key,[])
    map.get(key).push(site)
  }
  for(const c of model.facts.calls) {
    add(incoming,c.to,c)
    add(edges,c.from,c)
  }
  // A routine often checks availability before mutation. Its reverse witness
  // must identify the mutation instead of labelling the routine read-only.
  for(const kind of ['write','unknown','read'])
    for(const a of model.facts.accesses) if(a.kind===kind) add(incoming,a.binding,a)
  for(const r of model.facts.references??[]) add(incoming,r.to,{...r,kind:'reference'})
  const index={symbols,files,incoming,edges}
  indices.set(model,index)
  return index
}

function pathToWrite(model, entity, start) {
  if (model.schema === 2) {
    const trace = entity.paths[entity.targets.indexOf(start)]
    if (!trace) return
    const calls = trace.calls.map(i=>model.facts.calls[i])
    return { calls, write:model.facts.accesses[trace.write] }
  }
  // Legacy models are accepted by the CLI only with an independent file pin.
  const writes = new Map()
  for (const a of model.facts.accesses)
    if(a.binding===entity.binding && a.kind==='write' && !writes.has(a.from)) writes.set(a.from,a)
  const {files,edges}=indexModel(model)
  const parents=new Map([[start,null]])
  for (const [id] of parents) {
    if (writes.has(id)) {
      const calls=[]
      for(let c=parents.get(id);c;c=parents.get(c.from)) calls.push(c)
      return {calls:calls.reverse(),write:writes.get(id)}
    }
    for (const c of edges.get(id) ?? [])
      if (!parents.has(c.to) && files.get(c.to.split('#')[0])===entity.owner) parents.set(c.to,c)
  }
}

// Keep one offset per 128 lines for the lifetime of a loaded model. A 12 MiB
// generated file with millions of short lines should not allocate millions of
// strings each time an agent reads a single site.
const positions=new WeakMap()
function offsets(model,file,text) {
  if(!positions.has(model)) positions.set(model,new Map())
  const index=positions.get(model)
  if(!index.has(file)) index.set(file,lineIndex(text))
  return index.get(file)
}

const windowStart=(begin,stop,column)=>Math.max(begin,Math.min(stop-200,begin+column-61))
function showsToken(model,site,token) {
  if(site.source===undefined || site.file!==token.file || token.line<site.line ||
     token.line>Math.min(site.end,site.line+11))return false
  const {begin,stop}=offsets(model,token.file,model.sources[token.file]).span(token.line)
  const start=windowStart(begin,stop,token.line===site.line?site.column:0)
  const at=begin+token.column-1
  return at>=start && at<start+200
}

export function excerpt(model, file, line, end=line, column=1) {
  if (!Object.hasOwn(model.sources,file) || !Number.isSafeInteger(line) || line<1 ||
      !Number.isSafeInteger(end) || end<line) throw Error('Unknown source or invalid line')
  const text=model.sources[file]
  const {count,span}=offsets(model,file,text)
  if (line>count) throw Error('Source line out of range')
  const snippet=[]
  for(let i=line;i<=Math.min(end,line+11,count);i++){
    const {begin,stop}=span(i)
    const start=windowStart(begin,stop,i===line?column:0)
    const visible=text.slice(start,Math.min(stop,start+200)).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g,'')
    snippet.push((start>begin?'…':'')+visible+(start+200<stop?'…':''))
  }
  return snippet.join('\n')
}

function shortPath(start, calls) {
  const names=[start,...calls.map(c=>c.to)].map(p=>p.split('#')[1])
  return (names.length>10?[...names.slice(0,4),'…',...names.slice(-4)]:names).join(' → ')
}

function* externalSites(model,owner,target) {
  const {files,incoming}=indexModel(model)
  for(const c of incoming.get(target)??[])if(!c.kind && files.get(c.file)!==owner)yield c
}
export function externalCalls(model, owner, target) {
  return [...externalSites(model,owner,target)]
}

// Keep only the most recent entry per build. The source selector needs the
// first matching call per file, never all occurrences in large generated files.
const selections=new WeakMap()
function selectedCall(model,owner,target,requested) {
  let state=selections.get(model)
  if(!state || state.owner!==owner || state.target!==target) {
    state={owner,target,count:0,files:new Map()}
    for(const c of externalSites(model,owner,target)){
      state.count++
      state.first??=c
      if(!state.files.has(c.file))state.files.set(c.file,c)
    }
    selections.set(model,state)
  }
  const {files,edges}=indexModel(model)
  const caller=requested===undefined?state.first:state.files.get(requested)??
    edges.get(requested)?.find(c=>c.to===target && files.get(c.file)!==owner)
  return {caller,count:state.count}
}

export function routeData(model, id, operation, includeSource=true, requestedCaller) {
  if (![1,2].includes(model.schema)) throw Error('Unsupported model version')
  const e = model.entities.find(e => e.id === id)
  if (!e) throw Error('Unknown entity: ' + id)
  const {symbols}=indexModel(model)
  const gate=verdict(model)
  const issues = model.diagnostics.filter(d => !d.entity || d.entity === id)
  const result={entity:id,owner:e.owner,binding:e.binding,allowed:e.entries,status:gate.status,exit:gate.exit,
    requiresApproval:!!model.pr?.policy.requiresApproval,blocked:issues.length,sites:[]}
  if(model.checks) {
    result.variant=model.variant
    result.variants=model.checks.map(c=>c.id)
  }
  if(model.facts.skipped)result.skipped=model.facts.skipped.length
  const requirements=model.contracts?.filter(c=>c.entity===id && (!operation ||
    e.entries.some((key,i)=>(key===operation || key.endsWith('#'+operation)) && e.targets[i]===c.target)))
  if(requirements?.length)result.contracts=requirements.map(c=>({
    id:c.id,entry:c.entry,...(c.expected?{signature:c.signature===c.expected?'pinned':'drift'}:{}),
    ...(c.verification?{test:c.verification.test,state:c.verification.state}:{})
  }))
  function show(site,label,end=site.line){
    const {file,line,column,via,library,resolution,database}=site
    const hit={label,file,line,column,end,via,library,resolution,database}
    if(site.proof)hit.proof=site.proof
    if(site.variant)hit.variant=site.variant
    if(includeSource && Object.hasOwn(model.sources,file)){
      // A single macro call may generate the whole entry → helper → write
      // path. Keep its physical location on every hop, but show its text once.
      const macro=site.proof?.kind==='macro'
      const prior=macro?result.sites.findIndex(s=>s.source!==undefined&&s.file===file&&
        s.column===column&&s.line===line&&s.end>=end):-1
      if(prior>=0)hit.sourceRef=prior
      else hit.source=excerpt(model,file,line,end,column)
      const token=site.proof?.spelling
      if(macro && token && label.startsWith('WRITE') && Object.hasOwn(model.sources,token.file) &&
         ![...result.sites,hit].some(s=>showsToken(model,s,token)))
        hit.tokenSource=excerpt(model,token.file,token.line,token.line,token.column)
    }
    result.sites.push(hit)
  }
  for(const d of issues.slice(0,3)) show(d,d.rule)
  if (!operation) {
    if (requestedCaller!==undefined) throw Error('Selecting a caller requires an entry')
    return result
  }
  const matching = e.entries.filter(key => key === operation || key.endsWith('#' + operation))
  if (matching.length !== 1) throw Error('Unknown or ambiguous entry: ' + operation)
  const target = e.targets[e.entries.indexOf(matching[0])]
  const entry = symbols.get(target)
  if (!entry) throw Error('Broken entry: ' + operation)
  const {caller,count}=selectedCall(model,e.owner,target,requestedCaller)
  if (!caller && requestedCaller!==undefined)
    throw Error('No matching external caller. Use impact on the entry to find its callers.')
  if(count>1) result.externalSites=count
  if(caller) show(caller,'CALL',caller.end)
  show(entry,'ENTRY',entry.end)
  const trace=pathToWrite(model,e,target)
  result.pathKnown=!!trace
  if(trace) {
    const hops=trace.calls.filter((c,i)=>c.proof || (i && c.via))
    for (const hop of hops.slice(0,3)) show(hop,'VIA')
    if (hops.length>3) result.omittedHops=hops.length-3
    show(trace.write,'WRITE via '+shortPath(target,trace.calls),trace.write.end)
  }
  return result
}

export function route(model,id,operation,caller,includeSource=true) {
  const data=routeData(model,id,operation,includeSource,caller)
  const scope=model.sourceRoots?' --sources '+model.sourceRoots.join(','):''
  const lines=['WRITE '+id+' ONLY via '+data.owner+' · '+data.allowed.join(' | '),
    'Never mutate '+data.binding+' outside '+data.owner+'. Run invaria check'+scope+' after editing.']
  if(data.requiresApproval) lines.push('POLICY REVIEW REQUIRED · base rules apply')
  for(const c of data.contracts??[])lines.push('CONTRACT '+c.id+
    (c.signature?' · signature '+c.signature:'')+(c.test?' · '+c.test+' '+c.state:''))
  if(data.variant)lines.push('BUILD '+data.variant+' · checked '+data.variants.join(', '))
  if(data.skipped)lines.push('INACTIVE · '+data.skipped+' conditional ranges in this build')
  if(data.blocked) lines.push('BLOCKED '+data.blocked+' · check diagnostics before editing')
  else if(data.exit===1) lines.push('BLOCKED · check other entities or proposed rules before editing')
  for(const {label,file,line,end,via,source,tokenSource,column,proof,variant} of data.sites) {
    const origin=proof?.origin
    const spelling=proof?.spelling
    const contract=proof?.contract
    const options=proof?.candidates
    const sameLine=spelling && spelling.file===file && spelling.line===line && spelling.column!==column
    const showToken=spelling && (spelling.file!==file && spelling.file!==origin?.file ||
      tokenSource!==undefined || !includeSource && label.startsWith('WRITE') &&
        (spelling.file!==file || spelling.line!==line || sameLine))
    const why=(variant?' ['+variant+']':'')+(proof?' ['+proof.kind+' '+
      proof.detail.slice(0,128).replace(/[\p{Cc}\p{Cf}]/gu,' ')+(origin?' '+origin.file+':'+origin.line:'')+
      (showToken?' token '+spelling.file+':'+spelling.line+(sameLine?':'+spelling.column:''):'')+
      (proof.occurrence>1?' #'+proof.occurrence:'')+
      (contract?' callback '+contract.file+':'+contract.line:'')+
      (options?' possible '+options.map(c=>(c.surface?c.surface+' ':'')+c.file+':'+c.line).join(' | '):'')+']':'')
    if(!includeSource) {
      lines.push(label+' '+file+':'+line+':'+column+why)
      continue
    }
    const link=via?' ['+via.abi+' ABI '+via.name+' '+via.signature+']':''
    lines.push(label+' '+file+':'+line+(end===line?'':'-'+end)+link+why)
    for(const snippet of [source,tokenSource])if(snippet!==undefined) {
      lines.push(snippet.replace(/[\p{Cc}\p{Bidi_Control}]/gu,c=>
        c==='\n'||c==='\t'?c:'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')))
      if(snippet===source && end>line+11)lines.push('… see full range above')
    }
  }
  if(data.omittedHops) lines.push('… see remaining calls in the map')
  if(data.externalSites) lines.push('1 of '+data.externalSites+' calls · select with --caller FILE')
  if(data.pathKnown===false) lines.push('UNKNOWN · no static path to write found')
  return lines.join('\n')+'\n'
}
