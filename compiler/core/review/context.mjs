import { resourceContext } from './resource-context.mjs'
import { storageProvider } from '../resources.mjs'
import { lexicalTarget, staticCandidates, targets } from '../facts.mjs'
import { excerpt, lineIndex } from '../snapshot.mjs'
import { ensure, group, unique } from '../util.mjs'
import { pythonContext } from './python-context.mjs'
import { branchReader } from './branches.mjs'

// A draft may cross a checkout or survive an engine update. Reconstruct
// exactly the admissible sources from this snapshot, even without receipts.
// Keep only the coverage data, never source text, in the per-build cache.
export function reviewCoverage(facts,store,excluded) {
  const cache = new Map()
  let read
  return (u,input)=>{
    if (!cache.has(u.id)) {
      try {
        const current = input ?? (read ??= contextReader(facts,store,excluded))(u,{})
        cache.set(u.id,current.truncated ? null : {
          targets:new Set(current.symbols.map(s=>s.id)),
          sources:current.sources.map(({symbol,file})=>({symbol,file})),
          storage:current.issue.storageHints ?? []
        })
      } catch (error) {
        if (error.code!=='AI_INVALID_CONTEXT') throw error
        cache.set(u.id,null)
      }
    }
    return cache.get(u.id)
  }
}

// A declaration can be absent from the excerpts yet still occur in a
// candidate, a transfer step, a guarded window or a path witness. Decline
// that job rather than sending a modified, apparently complete target set.
function referencedLocally(value,excluded) {
  if (typeof value==='string') {
    const i=value.indexOf('#')
    return excluded.has(value) || i>0 && excluded.has(value.slice(0,i))
  }
  return value && typeof value==='object' && Object.values(value).some(v=>referencedLocally(v,excluded))
}

// Work from the committed L2 graph only. Neither a previous answer nor the
// other reader's guesses should become inputs to an independent analysis.
export function contextReader(facts,store,excluded=new Set()) {
  const symbols = targets(facts)
  const byFile = group([...symbols.values()],s=>s.file)
  const byName = group([...symbols.values()],s=>s.name.split('.').at(-1))
  const outgoing = group([...facts.calls,...facts.references,...facts.accesses],e=>e.from)
  const incoming = group([...facts.calls,...facts.references],e=>e.to)
  const anchors = group(facts.anchors.filter(a=>a.kind==='call-anchor' || a.evaluation),a=>a.from)
  // A local assignment named like a module helper must not replace the
  // declaration carrying that helper's parameter and mutation evidence.
  const declarations = new Map(facts.anchors.filter(a=>a.kind==='decl-anchor' &&
    (a.plugin!=='lang-python' || !a.value || a.moduleBinding)).map(a=>[a.symbolId,a]))
  const settingsFiles = new Set([...symbols.values()].flatMap(r=>r.storageConfig?.settingsFiles ?? []))
  const supplement = pythonContext({facts,symbols,anchors,declarations,outgoing})
  const branches = branchReader(facts.branches)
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
    // An anonymous expression already appears in its lexical parent's
    // excerpt. Collect its dependencies without spending the review budget
    // on duplicate text. The execution graph keeps these scopes separate.
    const queue = new Set([id]), dependencies = new Set()
    for (const scope of queue) {
      const collect = key=>{
        if (symbols.get(key)?.inlineIn===scope) queue.add(key)
        else dependencies.add(key)
      }
      const refs = file(name).deps?.[scope] ?? []
      for (const key of refs) collect(lexicalTarget(facts,name,key))
      for (const e of outgoing.get(scope) ?? []) collect(e.to ?? e.binding)
    }
    return unique([...dependencies].filter(key=>symbols.has(key) && !queue.has(key)))
  }
  return (u,{scope,action})=>{
    const {id,site,enclosing,kind,subject,reason,evidence,plugin} = u
    ensure(!excluded.has(site.file),'AI_INVALID_CONTEXT','The enclosing source is reserved for local review')
    const issue = {id,site,enclosing,kind,plugin,subject,reason,evidence,scope,action}
    if (u.providerWrites?.length) issue.providerWrites = u.providerWrites
    if (u.providerModules?.length) issue.providerModules = u.providerModules
    const context = {version:1,variant:facts.variant,issue,symbols:[],sources:[],truncated:false}
    const collected = new Set(), evidenceIds = new Set()
    let budget = 92*1024
    // A bounded window centered on the operation for very large functions.
    // A clipped body cannot establish completeness.
    function source(s,role,center=s.line,accept) {
      if (excluded.has(s.file)) return false
      // Every retrieval route, including name expansion, observes the same
      // boundary. Only checked, standalone settings may cross it.
      if (settingsFiles.has(s.file) && !['storage-setting','settings-default'].includes(role)) return false
      // Every supplied excerpt must fit the declaration even if neither
      // reader cites it. A whole-file citation can also cover its symbols.
      const evidenceId = s.id ?? s.file
      if (evidenceIds.size>=64 && !evidenceIds.has(evidenceId)) return false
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
      if (storageProvider(s) && s.file.endsWith('.py') && body.includes(';')) return false
      if (accept && !accept(body)) return false
      const cost = Buffer.byteLength(JSON.stringify(body))
      if (cost>max) return false
      const clipped = start!==first || end!==last
      evidenceIds.add(evidenceId)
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
      context.symbols.push({id,kind,file,line,end,name,
        ...(evidence.flow && s.execution && {execution:s.execution}),
        ...(evidence.flow && s.valueKind && {valueKind:s.valueKind}),
        ...(s.slot && {slot:s.slot}),
        ...(s.location && {location:s.location}),
        ...(s.inherited && {inherited:true}),
        ...(storageProvider(s) && {...(typeof s.storage==='string' && {storage:s.storage}),...(s.storageClass && {storageClass:s.storageClass}),
          ...(!s.storageConfig && s.storageType && {storageType:s.storageType})})})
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
    const coverage = evidence.flow ?? evidence
    if (coverage.inputGaps) {
      if (coverage.inputGaps.length<coverage.inputGapCount) context.truncated = true
      for (const gap of coverage.inputGaps) {
        add(gap.owner,'flow-origin')
        if (gap.from!==gap.file+'#<module>') add(gap.from,'flow-origin')
        else if (!source(gap,'flow-origin')) context.truncated = true
      }
    }
    if (evidence.flow) {
      // An argument or registration can be several calls away. Include its
      // origin, without reading a previous vote or inferring an execution.
      const {targets,origins,steps,truncated,pathUses=[],pathUseCount} = evidence.flow
      if (truncated || pathUses.length<pathUseCount) context.truncated = true
      for (const key of targets) add(key,'flow-target')
      for (const key of origins) add(key,'flow-origin')
      if (evidence.flow.callback?.receiver) add(evidence.flow.callback.receiver,'flow-origin')
      for (const key of evidence.flow.pathReview ?? []) add(key,'flow-origin')
      const seen = new Set()
      for (const step of [...steps,...pathUses]) if (step.from===step.file+'#<module>') {
        const key = JSON.stringify([step.file,step.line,step.end])
        if (seen.has(key)) continue
        seen.add(key)
        if (seen.size>16 || !source(step,'flow-origin')) context.truncated = true
      }
    }
    if (subject.viaModule) {
      const imports = facts.anchors.filter(a=>a.kind==='import-anchor' && a.local==='*' &&
        a.from===subject.viaModule+'#<module>' && a.file===subject.viaModule)
      if (!imports.length || imports.length>16) context.truncated = true
      for (const a of imports.slice(0,16)) {
        if (a.line!==a.end || !source({file:a.file,line:a.line},'import',a.line,text=>
          /^from\s+[\w.]+\s+import\s+\*\s*(?:#\s*noqa)?$/.test(text.trim()))) context.truncated = true
      }
    }
    // A for-loop can invoke and evaluate the same expression. Never show a
    // call's implementation as the implementation of its evaluation hook.
    const exact = anchors.get(enclosing)?.filter(a=>a.evaluation===subject.evaluation &&
      a.line===site.line && a.column===site.column &&
      a.end===site.end && a.expression===reason.expression) ?? []
    const anchor = exact.length===1 && exact[0]
    const method = anchor && (anchor.evaluation ?? anchor.chain?.at(-1)?.name)
    const resource = subject.kind==='resource' && symbols.get(subject.targetSymbol)
    if (anchor?.evaluation) {
      issue.method = method
      issue.receiverChain = anchor.chain.map(step=>step.name)
      // Show only the active receiver, even if an old class in the same
      // file still defines a method with exactly the requested name.
      if (subject.receiverSymbol) add(subject.receiverSymbol,'provider')
      for (const id of u.evaluationProviders ?? []) {
        if (!symbols.has(id)) { context.truncated = true; continue }
        add(id,'member')
        for (const key of related(id,symbols.get(id).file)) add(key,'dependency')
      }
    } else if (method && resource?.inherited) {
      issue.method = method
      // A class inheriting its manager is not evidence for unrelated methods
      // with the same name in the caller's file or elsewhere in the project.
      for (const key of u.providerSymbols ?? []) {
        add(key,'provider')
        if (symbols.get(key+'.'+method)?.kind==='function') add(key+'.'+method,'implementation')
      }
    } else if (method) {
      issue.method = method
      // Name matches are retrieval hints only, never confirmed targets.
      const members = (byName.get(method) ?? []).filter(s=>s.kind==='function')
      const identified = new Set((u.providerSymbols ?? []).map(id=>id+'.'+method))
      const bound = members.filter(s=>identified.has(s.id))
      const local = new Set([site.file,...candidates.map(k=>symbols.get(k)?.file)])
      const preferred = bound.length ? bound : members.filter(s=>local.has(s.file))
      // Never let a local homonym supply a competing implementation (or
      // authorize its targets) when the receiver provides the method.
      for (const s of (preferred.length?preferred:members.length<=5?members:[])) add(s.id,'implementation')
    }
    for (const hint of evidence.symbolHints ?? []) add(hint.symbolId,'hint')
    // Evaluate calls inside arguments separately. For a typed receiver give
    // the reader the matching imported declaration(s), without asserting a
    // runtime type or treating them as confirmed call edges.
    const invocation = !anchor?.evaluation && anchor?.chain?.at(-1)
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
    if (resource && method) {
      const attributes = declarations.get(resource.id)?.attributes ?? {}
      const accessors = new Set(anchor.chain.map(step=>step.name))
      const python = resource.file.endsWith('.py')
      const namedMethod = python && !anchor.evaluation
      for (const [name,value] of Object.entries(attributes)) {
        if (!accessors.has(name)) continue
        for (const key of [value?.aliasTarget,value?.target]) {
          if (symbols.has(key)) add(key,'provider')
          // A local namesake cannot displace the declared provider.
          if (namedMethod && symbols.get(key)?.kind==='type' && declarations.get(key)?.dynamicClass===false &&
              symbols.get(key+'.'+method)?.kind==='function') add(key+'.'+method,'implementation')
        }
      }
      if (namedMethod) for (const key of u.providerSymbols ?? [])
        if (symbols.get(key+'.'+method)?.kind==='function') add(key+'.'+method,'implementation')
      const implementations = context.sources.filter(s=>s.role==='implementation')
      for (const {symbol,text} of implementations) {
        const body = symbols.get(symbol)
        for (const key of related(symbol,body.file)) add(key,'dependency')
        if (resource.fileFields?.length) continue
        const parent = symbol.slice(0,symbol.lastIndexOf('.'))
        for (const [,name] of text.matchAll(/\.([A-Za-z_]\w*)\s*\(/g)) {
          for (const key of [parent+'.'+name,resource.id+'.'+name]) add(key,'member')
        }
      }
      if (python) {
        // An iteration or truth test can itself write via a selected
        // QuerySet hook. Its client-side name (such as list) is unrelated.
        const selected = anchor.evaluation ? context.sources.filter(s=>u.evaluationProviders?.includes(s.symbol)) : implementations
        supplement(resource,selected,{context,add,source,related,collected,uses:u.storageUses})
      }
    }
    resourceContext(u,symbols,{context,collected,add})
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
    branches(context)
    ensure(Buffer.byteLength(JSON.stringify(context))<=128*1024,'AI_INVALID_CONTEXT','Context exceeds 128 KiB')
    ensure(!excluded.size || !referencedLocally(context,excluded),
      'AI_INVALID_CONTEXT','A source reference is reserved for local review')
    return context
  }
}
