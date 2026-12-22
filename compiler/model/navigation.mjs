import { bySite, ensure, group, siteOf } from '../core/util.mjs'
import { lineIndex } from '../core/snapshot.mjs'
import { candidateIds } from '../core/facts.mjs'
import { pathConclusion } from './reasoning.mjs'
import { pending } from './projection.mjs'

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
function graph(p) {
  if (graphs.has(p)) return graphs.get(p)
  const symbols = new Map(p.symbols.map(s=>[s.id,s]))
  const modules = new Map(p.topology.modules.flatMap(m=>m.files.map(f=>[f,m.id])))
  const target = key => {
    const entity = p.entities.find(e=>e.id === key)
    if (entity) return entity.binding
    if (symbols.has(key) || modules.has(key) || key.endsWith('#<module>') && modules.has(key.split('#')[0])) return key
    const matches = p.symbols.filter(s => s.name === key || modules.get(s.file)+'#'+s.name === key)
    ensure(matches.length === 1,'UNKNOWN_TARGET','Expected one entity, symbol or file: ' + key)
    return matches[0].id
  }
  const edges = [
    ...p.calls.map(c=>({...c,kind:'call'})),...p.accesses.map(a=>({...a,to:a.binding})),
    ...p.references.map(c=>({...c,kind:'reference'}))
  ]
  const index = { symbols,modules,target,edges, incoming:group(edges,e=>e.to), outgoing:group(edges,e=>e.from) }
  graphs.set(p,index)
  return index
}
const fileOf = symbol => symbol.split('#')[0]
const matches = (id,key) => id === key || fileOf(id) === key
const brief = e => ({file:e.file,line:e.line,column:e.column,...(e.end>e.line && {end:e.end}),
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
function shortest(g,start,end,maximum,writeOnly) {
  const parents = new Map()
  if (start.includes('#')) parents.set(start,null)
  else for (const id of g.outgoing.keys()) if (fileOf(id) === start) parents.set(id,null)
  const depth = new Map()
  let truncated = false
  for (const [id,via] of parents) {
    const distance = via ? depth.get(via.from)+1 : 0
    depth.set(id,distance)
    if (distance >= maximum) {
      if (g.outgoing.get(id)?.some(e=>e.kind!=='reference')) truncated = true
      continue
    }
    for (const edge of g.outgoing.get(id) ?? []) {
      if (edge.kind==='reference') continue
      if (matches(edge.to,end) && (!writeOnly || edge.kind==='write')) {
        const path = [edge]
        for (let step=via;step;step=parents.get(step.from)) path.unshift(step)
        return {path,parents}
      }
      if (edge.kind==='call' && !parents.has(edge.to)) parents.set(edge.to,edge)
    }
  }
  return {path:null,parents,truncated}
}

// A file with only an unresolved call (or only a parse error) has no
// outgoing edge. It still participates in a negative reachability answer.
function boundaries(p,start,parents) {
  const files = new Set([fileOf(start),...[...parents.keys()].map(fileOf)])
  const uncertain = [], assumed = []
  for (const u of p.uncertainties) {
    if (!parents.has(u.enclosing) && !matches(u.enclosing,start)) continue
    const target = pending(u) ? uncertain : assumed
    target.push(u.id)
  }
  for (const d of p.diagnostics) if (d.rule==='PARSE_ERROR' && files.has(d.file)) uncertain.push(d.id)
  return {uncertain,assumed}
}

export function trace(p,args) {
  const g = graph(p), start = g.target(args.start), end = g.target(args.end)
  const {path,parents,truncated} = shortest(g,start,end,args.depth ?? 64,p.entities.some(e=>e.id===args.end))
  const {uncertain,assumed} = boundaries(p,start,parents)
  return {start,end,connected:!!path,...pathConclusion(path,uncertain,assumed,truncated),
    ...(truncated && {truncated}),...page((path??[]).map(brief),args),uncertainFrontiers:uncertain}
}

export function route(p,store,args) {
  const e = p.entities.find(e=>e.id===args.entity)
  ensure(e,'NO_ENTITY','Unknown entity '+args.entity)
  const base = {entity:e.id,owner:e.owner,binding:e.binding,verdict:p.verdict}
  if (!args.entry && e.targets.length!==1) return {...base,entries:e.entries,uncertainFrontiers:e.uncertainFrontiers}
  const i = args.entry ? Math.max(e.entries.indexOf(args.entry),e.targets.indexOf(args.entry)) : 0
  ensure(i>=0,'NO_ENTRY','Unknown public entry '+args.entry)
  const entry = e.targets[i], proof = e.paths[i]
  const read = sourceReader(store)
  const show = edge => ({...brief(edge),...(args.includeSource!==false && {source:read(edge).source.trim()})})
  const {truth,staticTruth,assumptions,uncertainFrontiers} = e.proofs[i]
  const result = { ...base,entry,connected:!!proof,truth,staticTruth,assumptions,uncertainFrontiers }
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
      const {path,parents,truncated} = matches(entry,start) ? {path:[],parents:new Map()} : shortest(g,start,entry,64,false)
      if (path && proof) Object.assign(result,pathConclusion([...path,...proof.calls.map(j=>p.calls[j]),p.accesses[proof.write]],[]))
      else {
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
  if (proof) {
    const rows = [...proof.calls.map(key=>p.calls[key]),p.accesses[proof.write]]
    Object.assign(result,page(rows.map(show),args))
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
