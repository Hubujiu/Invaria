import { bySite, ensure, group, siteOf } from '../core/util.mjs'
import { lineIndex } from '../core/snapshot.mjs'
import { candidateIds } from '../core/facts.mjs'
import { pathConclusion } from './reasoning.mjs'
import { pending } from './projection.mjs'
import { effectQuery } from './effects.mjs'
import { pathEdges } from './paths.mjs'
import { admits, argumentsFor, branchIndex, branchProof, visitArguments } from './branches.mjs'

export function page(rows,{offset=0,limit=12}) {
  const items = rows.slice(offset,offset+limit)
  return { items, offset,total:rows.length, ...(offset+items.length < rows.length && {nextOffset:offset+items.length}) }
}

export function sourceReader(store) {
  let file, text, index
  return function read({file:name,line=1,lines=1,column=1},focus) {
    if (name !== file) {
      text = store.source(name)
      ensure(text !== undefined,'NO_SOURCE','File is not in this generation: '+name)
      file = name
      index = lineIndex(text)
    }
    ensure(line <= index.count,'INVALID_RANGE','Line out of range')
    const end = Math.min(index.count,line+lines-1)
    const rows = []
    let clipped = false
    for (let i=line; i<=end; i++) {
      const {begin,stop} = index.span(i)
      const col = i===focus?.line ? focus.column : i===line ? column : 1
      ensure(col <= stop-begin+1,'INVALID_RANGE','Column out of range')
      let start = Math.max(begin,Math.min(stop-260,begin+col-70))
      if (start>begin && /[\uDC00-\uDFFF]/.test(text[start])) start--
      let last = Math.min(stop,start+260)
      if (last<stop && /[\uD800-\uDBFF]/.test(text[last-1])) last++
      if (start>begin || last<stop) clipped = true
      rows.push((start>begin?'…':'')+text.slice(start,last)+(last<stop?'…':''))
    }
    return {file,line,end,column,source:rows.join('\n'),...(clipped && {clipped})}
  }
}

export function search(projection,store,{query,module,includeSource=true,offset=0,limit=12}) {
  const files = module ? projection.topology.modules.find(m=>m.id === module)?.files ?? [] : projection.files.map(f=>f.file)
  let total = 0
  const items = []
  const read = sourceReader(store)
  const pattern = new RegExp(RegExp.escape(query),'iu')
  for (const file of files) {
    const text = store.source(file)
    if (!pattern.test(text)) continue
    const index = lineIndex(text)
    for (let line=1;line<=index.count;line++) {
      const { begin,stop } = index.span(line)
      const column = text.slice(begin,stop).search(pattern)+1
      if (!column || total++ < offset || items.length >= limit) continue
      items.push(includeSource ? read({file,line,column}) : {file,line,column})
    }
  }
  return {items,offset,total,...(offset+limit < total && {nextOffset:offset+limit})}
}

const graphs = new WeakMap()
const bindingGap = (p,id)=>p.diagnostics.find(d=>d.rule==='BINDING' && d.entity===id)
function unbound(frontiers) {
  const uncertainFrontiers = [...new Set(frontiers)]
  return {connected:false,...pathConclusion(null,uncertainFrontiers),uncertainFrontiers}
}

export function graph(p) {
  if (graphs.has(p)) return graphs.get(p)
  const symbols = new Map(p.symbols.map(s=>[s.id,s]))
  const modules = new Map(p.topology.modules.flatMap(m=>m.files.map(f=>[f,m.id])))
  const target = (key,gaps) => {
    const entity = p.entities.find(e=>e.id === key)
    if (entity) {
      const gap = bindingGap(p,key)
      if (gap) {
        // Trace can represent an unknown endpoint. A reference list cannot
        // distinguish a failed binding from a real target with zero users.
        ensure(gaps,'UNKNOWN_TARGET','Unbound entity '+key+' (BINDING '+gap.id+')')
        gaps.push(gap.id)
      }
      return entity.binding
    }
    if (symbols.has(key) || modules.has(key) || key.endsWith('#<module>') && modules.has(key.split('#')[0])) return key
    const matches = p.symbols.filter(s => s.name === key || modules.get(s.file)+'#'+s.name === key)
    ensure(matches.length === 1,'UNKNOWN_TARGET','Expected one entity, symbol or file: ' + key)
    return matches[0].id
  }
  const edges = [
    ...p.calls.map(c=>({...c,kind:'call'})),...p.accesses.map(a=>({...a,to:a.binding})),
    ...p.references.map(c=>({...c,kind:'reference'}))
  ]
  const index = { symbols,modules,target,edges,branches:branchIndex(p.branches,p,symbols),
    incoming:group(edges,e=>e.to),outgoing:group(edges,e=>e.from) }
  graphs.set(p,index)
  return index
}
const fileOf = symbol => symbol.split('#')[0]
const matches = (id,key) => id === key || fileOf(id) === key
const brief = e => ({file:e.file,line:e.line,column:e.column,...(e.end>e.line && {end:e.end}),
  ...(e.argumentSite && {argumentSite:e.argumentSite}),
  ...(e.operand && {operand:e.operand}),...(e.pathRelations && {pathRelations:e.pathRelations}),
  ...(e.conditions && {conditions:e.conditions}),
  ...(e.activation && {activation:e.activation,consumption:e.consumption}),
  from:e.from,to:e.to ?? e.binding,kind:e.kind ?? 'call',
  provenance:e.provenance,...(e.bindingId && {bindingId:e.bindingId}),...(e.uncertaintyId && {uncertaintyId:e.uncertaintyId})})
const possible = (p,u,id) => candidateIds(p,u).some(target=>matches(target,id)) ||
  u.evidence.candidates.some(c=>c.file === id)
const uncertain = u => ({...u.site,kind:'unknown',from:u.enclosing,uncertaintyId:u.id,status:u.status,
  ...(u.resolution?.business && {bindingId:u.resolution.business.id})})

export function refs(p,args) {
  const g = graph(p), id = g.target(args.target), out = args.direction === 'out'
  const key = JSON.stringify([id,out,args.kind,args.module])
  if (g.last?.key!==key) {
    const source = id.includes('#') ? (out ? g.outgoing:g.incoming).get(id) ?? [] : g.edges
    const rows = source.filter(e => matches(out?e.from:e.to,id) && (!args.kind || e.kind===args.kind) &&
      (!args.module || g.modules.get(fileOf(out?e.to:e.from))===args.module)).map(brief)
    if (!args.kind || args.kind === 'unknown') for (const u of p.uncertainties) {
      if (pending(u) && (out ? matches(u.enclosing,id) : possible(p,u,id)) &&
          (!args.module || (out ? u.targetModules.includes(args.module) : u.module === args.module))) rows.push(uncertain(u))
    }
    g.last = {key,rows:rows.sort(bySite)}
  }
  return {target:id,...page(g.last.rows,args)}
}

export function impact(p,args) {
  const g = graph(p), root = g.target(args.target)
  const queue = new Map([[root,0]])
  if (!root.includes('#')) for (const s of p.symbols) if (s.file === root) queue.set(s.id,0)
  const items = [], possibleUsers = new Map()
  const candidates = group(p.uncertainties.filter(pending).flatMap(u =>
    candidateIds(p,u).map(id=>({id,u}))),r=>r.id)
  for (const [id,depth] of queue) {
    if (depth >= (args.depth ?? 8)) continue
    for (const {u} of candidates.get(id) ?? []) possibleUsers.set(u.id,{...uncertain(u),depth:depth+1})
    for (const edge of g.incoming.get(id) ?? []) {
      if (queue.has(edge.from)) continue
      items.push({...brief(edge),depth:depth+1})
      if (edge.kind!=='reference') queue.set(edge.from,depth+1)
    }
  }
  return {target:root,...page(args.possible ? [...possibleUsers.values()] : items,args)}
}

// Only a confirmed call can advance the frontier. A reference is a use, never
// proof of invocation. A read cannot close a requested write path.
function shortest(g,start,end,maximum,writeOnly,staticOnly=false,via) {
  const parents = new Map(), before = new Map(), after = new Map(), queue = []
  let truncated = false
  // A caller may use the same public entry several times. Preserve which
  // invocation can reach a write without leaving the entry's owner.
  function enqueue(id,prior,edge) {
    const distance = prior ? prior.distance+1 : 0
    const entered = prior?.entered ?? (via?.entry===id ? distance : undefined)
    const item = visitArguments(entered===undefined ? before : after,id,
      edge && argumentsFor(g.branches,edge,prior.values))
    if (item===false) truncated = true
    if (!item) return
    if (!parents.has(id)) parents.set(id,[])
    parents.get(id).push(item.values)
    queue.push({...item,prior,edge,entered,distance})
  }
  if (start.includes('#')) enqueue(start)
  else for (const id of g.outgoing.keys()) if (fileOf(id)===start) enqueue(id)
  for (const node of queue) {
    const {id,values,distance,entered} = node
    if (distance >= maximum) {
      if (g.outgoing.get(id)?.some(e=>e.kind!=='reference' && admits(g.branches,values,id,e))) truncated = true
      continue
    }
    for (const raw of g.outgoing.get(id) ?? []) {
      if (raw.kind==='reference' || staticOnly && raw.uncertaintyId || !admits(g.branches,values,id,raw)) continue
      if (entered!==undefined && raw.kind==='call' && g.modules.get(fileOf(raw.to))!==via.owner) continue
      const edge = branchProof(g.branches,node,raw)
      if ((!via || entered!==undefined) && matches(edge.to,end) && (!writeOnly || edge.kind==='write')) {
        const path = [edge]
        for (let step=node;step.edge;step=step.prior) path.unshift(step.edge)
        return {path,parents,entered}
      }
      if (edge.kind==='call') enqueue(edge.to,node,edge)
    }
  }
  return {path:null,parents,truncated}
}

const reviewed = edge=>!!edge.uncertaintyId
function witnesses(g,start,end,maximum,writeOnly,via) {
  const hit = shortest(g,start,end,maximum,writeOnly,false,via)
  if (!hit.path?.some(reviewed)) return hit
  // A reviewed shortcut may have visited a node before the static route
  // reaches it. Reuse the original depth budget with a fresh predecessor map.
  const direct = shortest(g,start,end,maximum,writeOnly,true,via)
  if (!direct.path) return hit
  if (direct.path.length===hit.path.length) return direct
  return {...hit,staticPath:direct.path,staticEntered:direct.entered}
}

function pathPage(edges,args,show=brief) {
  const result = page(edges,args)
  result.items = result.items.map(show)
  return result
}

// A file with only an unresolved call (or only a parse error) has no
// outgoing edge. It still participates in a negative reachability answer.
function boundaries(p,start,parents) {
  const {branches} = graph(p)
  const files = new Set([fileOf(start),...[...parents.keys()].map(fileOf)])
  const uncertain = [], assumed = []
  for (const u of p.uncertainties) {
    if (!matches(u.enclosing,start) &&
        !parents.get(u.enclosing)?.some(values=>admits(branches,values,u.enclosing,u.site))) continue
    const target = pending(u) ? uncertain : assumed
    target.push(u.id)
  }
  for (const d of p.diagnostics) if (d.rule==='PARSE_ERROR' && files.has(d.file)) uncertain.push(d.id)
  return {uncertain,assumed}
}

export function trace(p,args) {
  const g = graph(p), gaps = [], start = g.target(args.start,gaps), end = g.target(args.end,gaps)
  if (gaps.length) return {start,end,...unbound(gaps),...page([],args)}
  const {path,parents,truncated,staticPath} = witnesses(g,start,end,args.depth ?? 64,p.entities.some(e=>e.id===args.end))
  const {uncertain,assumed} = boundaries(p,start,parents)
  return {start,end,connected:!!path,...pathConclusion(path,uncertain,assumed,truncated,!!staticPath),
    ...(staticPath && {staticPath:pathPage(staticPath,args)}),
    ...(truncated && {truncated}),...pathPage(path??[],args),uncertainFrontiers:uncertain}
}

export function effects(p,args) {
  return effectQuery(p,graph(p),args,page,brief)
}

// Supplying a callable, reaching an open invocation and executing an
// approved call are different observations. Only show the first two here.
export function callbacks(p,args) {
  const g = graph(p)
  const target = args.target && g.target(args.target)
  const start = args.start && g.target(args.start)
  const view = args.view ?? 'inputs'
  const rows = []
  if (view==='inputs') {
    for (const input of p.functionInputs ?? []) {
      if (start && !matches(input.from,start) || target && !matches(input.target,target)) continue
      rows.push({...input,provenance:input.declared?'candidate':'static',invocation:'unknown'})
    }
  } else {
    for (const u of p.uncertainties) {
      const flow = u.evidence.flow
      if (flow?.role!=='invoke' || start && !matches(u.enclosing,start) ||
          target && !flow.targets.some(id=>matches(id,target))) continue
      rows.push({...siteOf(u.site),from:u.enclosing,uncertaintyId:u.id,status:u.status,
        scope:u.scope,action:u.action,provenance:'candidate',...flow})
    }
  }
  return {view,...(start && {start}),...(target && {target}),...page(rows,args)}
}

export function route(p,store,args) {
  const e = p.entities.find(e=>e.id===args.entity)
  ensure(e,'NO_ENTITY','Unknown entity '+args.entity)
  const base = {entity:e.id,owner:e.owner,binding:e.binding,verdict:p.verdict}
  const gap = bindingGap(p,e.id)
  if (!args.entry && e.targets.length!==1)
    return {...base,entries:e.entries,uncertainFrontiers:e.uncertainFrontiers,...(gap && unbound([gap.id,...e.uncertainFrontiers]))}
  const i = args.entry ? Math.max(e.entries.indexOf(args.entry),e.targets.indexOf(args.entry)) : 0
  ensure(i>=0,'NO_ENTRY','Unknown public entry '+args.entry)
  const entry = e.targets[i], proof = e.paths[i]
  if (gap) return {...base,entry,...unbound([gap.id,...e.proofs[i].uncertainFrontiers])}
  const read = sourceReader(store)
  const show = edge => ({...brief(edge),...(args.includeSource!==false && {source:read(edge).source.trim()})})
  const {truth,staticTruth,assumptions,uncertainFrontiers} = e.proofs[i]
  const result = { ...base,entry,connected:!!proof,truth,staticTruth,assumptions,uncertainFrontiers }
  const rows = proof && pathEdges(p,proof)
  let incoming = [], staticIncoming
  if (entry) {
    const g = graph(p)
    // Keep the caller separate from the owner-only proof. Show a single
    // example even for very popular entries; refs provides the full list.
    let first, count = 0
    for (const edge of g.incoming.get(entry) ?? []) {
      if (edge.kind!=='call' || g.modules.get(edge.file)===e.owner) continue
      first ??= edge
      count++
    }
    result.externalSites = count
    if (args.caller) {
      const start = g.target(args.caller)
      if (g.branches) {
        const hit = witnesses(g,start,e.binding,64,true,{entry,owner:e.owner})
        const {path,entered,staticPath,staticEntered,truncated} = hit
        const {uncertain,assumed} = boundaries(p,start,hit.parents)
        // The entry summary is unconditional. Keep independent global
        // gaps but take local frontiers from the actual caller traversal.
        const local = new Set(p.uncertainties.filter(u=>!u.scopeBeforeTruncation &&
          !(u.module!==e.owner && u.targetModules.includes(e.owner))).map(u=>u.id))
        const remaining = [...new Set([...uncertainFrontiers.filter(id=>!local.has(id)),...uncertain])]
        return {...base,entry,caller:start,externalSites:count,connected:!!path,
          ...pathConclusion(path,remaining,assumed,truncated,!!staticPath),
          ...(truncated && {truncated}),uncertainFrontiers:remaining,
          incoming:path ? path.slice(0,entered).map(show) : null,
          ...pathPage(path?.slice(entered) ?? [],args,show),
          ...(staticPath && {staticPath:{incoming:staticPath.slice(0,staticEntered).map(show),
            ...pathPage(staticPath.slice(staticEntered),args,show)}})}
      }
      const {path,parents,truncated,staticPath} = matches(entry,start) ? {path:[],parents:new Map()} : witnesses(g,start,entry,64,false)
      incoming = path
      staticIncoming = staticPath
      if (!path || !proof) {
        const {uncertain,assumed} = boundaries(p,start,parents)
        result.uncertainFrontiers = [...new Set([...uncertainFrontiers,...uncertain])]
        Object.assign(result,pathConclusion(null,result.uncertainFrontiers,[...(assumptions ?? []),...assumed],truncated))
        if (truncated) result.truncated = true
      }
      result.caller = start
      result.incoming = path?.map(show) ?? null
      result.connected &&= !!path
    } else if (first) result.incoming = [show(first)]
  }
  if (rows) Object.assign(result,pathPage(rows,args,show))
  if (incoming && rows) {
    // A full caller-to-write proof requires static evidence on both legs.
    // The default external example is not part of the requested path.
    const direct = staticIncoming ?? incoming
    const independent = !!(proof.staticPath || staticIncoming) &&
      !direct.some(reviewed) && (!!proof.staticPath || !rows.some(reviewed))
    Object.assign(result,pathConclusion([...incoming,...rows],[],[],false,independent))
    if (independent) result.staticPath = {
      ...pathPage(proof.staticPath ? pathEdges(p,proof.staticPath) : rows,args,show),
      ...(args.caller && {incoming:direct.map(show)})
    }
  }
  return result
}

export function explain(p,store,args) {
  const diagnostic = p.diagnostics.find(d=>d.id===args.id)
  ensure(diagnostic,'NO_FINDING','Unknown diagnostic '+args.id)
  const result = {diagnostic}
  if (store.source(diagnostic.file)!==undefined) result.code = sourceReader(store)(diagnostic)
  // ENTRY_SCOPE stores projection-relative edge indexes. A cycle, for
  // example, uses a different path representation.
  if (diagnostic.rule==='ENTRY_SCOPE') {
    result.path = pathPage(pathEdges(p,diagnostic.path),args)
    if (diagnostic.shorterPath) result.shorterPath = pathPage(pathEdges(p,diagnostic.shorterPath),args)
  }
  return result
}

export function find(p,args) {
  const term = args.query?.toLocaleLowerCase()
  const contains = text => !term || text?.toLocaleLowerCase().includes(term)
  const rows = []
  const files = new Map(p.topology.modules.flatMap(m=>m.files.map(f=>[f,m.id])))
  for (const e of p.entities) if ((!args.module || e.owner===args.module || e.storage===args.module) &&
      [e.id,e.binding,...e.entries].some(contains)) rows.push({kind:'entity',id:e.id,owner:e.owner,entries:e.entries})
  if (term || !p.entities.length) {
    for (const s of p.symbols) if ((!args.module || files.get(s.file)===args.module) &&
        [s.id,s.name,s.doc,s.table,s.signature].some(contains))
      rows.push({kind:s.kind,id:s.id,site:siteOf(s),summary:s.doc?.slice(0,160) || s.signature || s.name,
        routes:p.entities.filter(e=>e.targets.includes(s.id)).map(e=>({entity:e.id,
          ...(e.targets.length>1 && {entry:e.entries[e.targets.indexOf(s.id)]})}))})
    // Generated module summaries often repeat a declaration's first sentence.
    // Prefer the routable declaration when the query is a documentation phrase.
    for (const m of p.topology.modules) if ((!args.module || args.module===m.id) && [m.id,m.summary].some(contains))
      rows.push({kind:'module',id:m.id,summary:m.summary})
  }
  return page(rows,args)
}
