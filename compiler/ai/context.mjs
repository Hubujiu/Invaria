import { staticCandidates } from '../core/facts.mjs'
import { targets } from '../core/overlay.mjs'
import { excerpt, lineIndex } from '../core/snapshot.mjs'
import { ensure, group, unique } from '../core/util.mjs'

// Work from the committed L2 graph only. Neither a previous answer nor the
// other reader's guesses should become inputs to an independent analysis.
export function contextReader(facts,store) {
  const symbols = targets(facts)
  const byFile = group([...symbols.values()],s=>s.file)
  const byName = group([...symbols.values()],s=>s.name.split('.').at(-1))
  const outgoing = group([...facts.calls,...facts.references,...facts.accesses],e=>e.from)
  const incoming = group([...facts.calls,...facts.references],e=>e.to)
  const anchors = group(facts.anchors.filter(a=>a.kind==='call-anchor'),a=>a.from)
  const declarations = new Map(facts.anchors.filter(a=>a.kind==='decl-anchor').map(a=>[a.symbolId,a]))
  const files = new Map()
  function file(name) {
    if (!files.has(name)) {
      const text = store.source(name)
      ensure(text!=null,'AI_INVALID_CONTEXT','Source missing from the synchronized snapshot')
      files.set(name,{text,index:lineIndex(text),deps:store.lexical(facts.variant,name)})
    }
    return files.get(name)
  }
  function related(id,name) {
    const deps = file(name).deps?.[id] ?? []
    return unique([...deps,...(outgoing.get(id) ?? []).map(e=>e.to ?? e.binding)])
      .map(key=>facts.exports[key] ?? key).filter(key=>symbols.has(key) && key!==id)
  }
  return (u,{scope,action})=>{
    const {id,site,enclosing,kind,subject,reason,evidence,plugin} = u
    const issue = {id,site,enclosing,kind,plugin,subject,reason,evidence,scope,action}
    const context = {version:1,variant:facts.variant,issue,symbols:[],sources:[],truncated:false}
    const collected = new Set()
    let budget = 92*1024
    // A bounded window centered on the operation for very large functions.
    // A clipped body cannot establish completeness.
    function source(s,role,center=s.line) {
      const {text,index} = file(s.file)
      const first = Math.min(s.line,center), last = Math.max(center,s.end ?? s.line)
      const span = ['type','resource'].includes(s.kind) ? 399 : 159
      let start = Math.max(first,Math.min(center-40,last-span))
      let end = Math.min(last,start+span)
      const max = Math.min(budget,24000)
      const bytes = ()=>index.span(end).stop-index.span(start).begin
      while (end>start && bytes()>max) {
        if (center-start>end-center) start++
        else end--
      }
      if (bytes()>max) return false
      const body = excerpt(text,start,end,index)
      const cost = Buffer.byteLength(JSON.stringify(body))
      if (cost>max) return false
      const clipped = start!==first || end!==last
      context.sources.push({file:s.file,start,end,role,...(s.id && {symbol:s.id}),text:body})
      budget -= cost
      if (clipped) context.truncated = true
      return true
    }
    function add(key,role) {
      if (collected.has(key)) return
      const s = symbols.get(key)
      if (!s) return
      const {id,kind,file,line,end,name} = s
      if (collected.size>=48 || !source(s,role,role==='enclosing'?site.line:line)) {
        context.truncated = true
        return
      }
      context.symbols.push({id,kind,file,line,end,name})
      collected.add(id)
    }

    if (symbols.has(enclosing)) add(enclosing,'enclosing')
    else {
      const end = Math.min(file(site.file).index.count,(site.end ?? site.line)+10)
      source({...site,line:Math.max(1,site.line-12),end},'enclosing',site.line)
      context.truncated = true
    }
    ensure(context.sources.length,'AI_INVALID_CONTEXT','The enclosing source exceeds the context budget')
    const candidates = staticCandidates(facts,u)
    for (const key of candidates) add(key,'candidate')
    const exact = anchors.get(enclosing)?.filter(a=>a.line===site.line && a.column===site.column &&
      a.end===site.end && a.expression===reason.expression) ?? []
    const anchor = exact.length===1 && exact[0]
    const method = anchor?.chain?.at(-1)?.name
    if (method) {
      issue.method = method
      // Name matches are retrieval hints only, never confirmed targets.
      const members = (byName.get(method) ?? []).filter(s=>s.kind==='function')
      const local = new Set([site.file,...candidates.map(k=>symbols.get(k)?.file)])
      const preferred = members.filter(s=>local.has(s.file))
      for (const s of (preferred.length?preferred:members.length<=5?members:[])) add(s.id,'implementation')
    }
    for (const hint of evidence.symbolHints ?? []) add(hint.symbolId,'hint')
    // Evaluate calls inside arguments separately. For a typed receiver give
    // the reader the matching imported declaration(s), without asserting a
    // runtime type or treating them as confirmed call edges.
    const invocation = anchor?.chain?.at(-1)
    const args = [...(invocation?.args ?? []),...Object.values(invocation?.kwargs ?? {})]
    for (const arg of args) {
      for (const step of arg?.chain ?? []) {
        if (!step.args) continue
        const possible = (byName.get(step.name) ?? []).filter(s=>s.kind==='function')
        const signature = symbols.get(enclosing)?.signature ?? ''
        const names = new Set(signature.match(/[A-Za-z_]\w*/g))
        const imported = possible.filter(s=>{
          const owner = s.name.split('.')[0]
          return names.has(owner) && (s.file===site.file || facts.imports.some(d=>
            d.file===site.file && d.target===s.file && d.names.includes(owner)))
        })
        const choices = imported.length ? imported : possible
        if (choices.length>5) context.truncated = true
        else for (const s of choices) add(s.id,'argument')
      }
    }
    // For an identified resource, the receiver factory and the concrete
    // member implementation matter more than unrelated calls in a long
    // enclosing function. Follow named bindings in the declaration IR.
    const resource = subject.kind==='resource' && symbols.get(subject.targetSymbol)
    if (resource && method) {
      const attributes = declarations.get(resource.id)?.attributes ?? {}
      const accessors = new Set(anchor.chain.map(step=>step.name))
      for (const [name,value] of Object.entries(attributes)) {
        if (!accessors.has(name)) continue
        for (const key of [value?.aliasTarget,value?.target]) {
          if (symbols.has(key)) add(key,'provider')
        }
      }
      for (const {symbol,text} of [...context.sources].filter(x=>x.role==='implementation')) {
        const body = symbols.get(symbol)
        for (const key of related(symbol,body.file)) add(key,'dependency')
        const parent = symbol.slice(0,symbol.lastIndexOf('.'))
        for (const [,name] of text.matchAll(/\.([A-Za-z_]\w*)\s*\(/g)) {
          for (const key of [parent+'.'+name,resource.id+'.'+name]) add(key,'member')
        }
      }
    }
    // Include registrations, imports, guards and immediate uses. Read only
    // symbols that the snapshot makes available, never a path supplied by AI.
    const expand = s=>{
      const snippet = context.sources.find(x=>x.symbol===s.id)
      const names = new Set(snippet?.text.match(/[A-Za-z_]\w*/g))
      for (const k of related(s.id,s.file)) add(k,'dependency')
      for (const other of byFile.get(s.file) ?? []) {
        if (names.has(other.name) && other.kind!=='resource') add(other.id,'local')
      }
    }
    const direct = resource && method && context.sources.some(x=>x.role==='implementation')
    for (const s of [...context.symbols]) {
      if (!direct || s.id!==enclosing && ['implementation','provider','member'].includes(
        context.sources.find(x=>x.symbol===s.id)?.role)) expand(s)
    }
    const callers = direct ? [] : unique((incoming.get(enclosing) ?? []).map(e=>e.from))
    if (callers.length>6 || callers.some(id=>!symbols.has(id))) context.truncated = true
    for (const id of callers.slice(0,6)) add(id,'caller')
    // Follow one more edge from the definition, a registry or a guard.
    for (const {symbol,role,file} of [...context.sources]) {
      if (!symbol || !['dependency','caller','local'].includes(role)) continue
      if (budget<4096) { context.truncated = true; break }
      for (const key of related(symbol,file)) add(key,'dependency')
    }
    ensure(Buffer.byteLength(JSON.stringify(context))<=128*1024,'AI_INVALID_CONTEXT','Context exceeds 128 KiB')
    return context
  }
}
