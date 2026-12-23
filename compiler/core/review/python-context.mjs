import { incompleteStorage } from '../resources.mjs'
import { group } from '../util.mjs'

// Inspect member calls on retrieved bodies, never comments or strings.
// Names help retrieve possible implementations. They do not prove that a
// dispatch reaches them, or that a foreign object's field uses this store.
function storageHints(resource,context,anchors,declarations,symbols,add,collected,outgoing,uses=[]) {
  const fields = new Map((resource.fileFields ?? []).map(f=>[f.name,f]))
  // Include helpers already retrieved for a dispatch, including annotated
  // parameters and direct dependencies. A helper may perform the save
  // without a matching method on the model.
  const bodies = new Set(context.sources.filter(s=>['implementation','dependency','member','argument'].includes(s.role)
    && symbols.get(s.symbol)?.kind==='function').map(s=>s.symbol))
  const hints = [], indirect = new Set(), downstream = new Map()
  const changed = new Set(), sensitive = new Set(['storage','field','save','delete','*'])
  function hint(from,method,storage,field,incomplete=false) {
    const target = symbols.get(storage)
    hints.push({from,...(field && {field}),method,storage,
      ...((incomplete || incompleteStorage(target)) && {incomplete:true})})
  }
  for (const {from,method,storage,incomplete} of uses) {
    add(from,'dependency')
    if (collected.has(from)) bodies.add(from)
    hint(from,method,storage,null,incomplete)
  }
  // An explicit field passed to a helper loses its name inside the callee.
  // Use Python's ordered parameters, never text from a type or a default.
  function argumentUses(key,invocation,bound) {
    if (!collected.has(key) || symbols.get(key)?.kind!=='function') return
    const args = invocation.args ?? [], kwargs = invocation.kwargs ?? {}
    const field = arg=>{
      const step = arg?.chain?.at(-1)
      return fields.has(step?.name) && !step.args ? step.name : null
    }
    const names = [...args,...Object.values(kwargs)].map(field).filter(Boolean)
    if (!names.length) return
    if (declarations.get(key)?.memberWrites?.some(([name])=>sensitive.has(name)))
      for (const name of names) changed.add(name)
    for (const call of anchors.get(key) ?? []) {
      if (call.kind!=='call-anchor' || !call.parameter) continue
      const chain = call.chain, method = chain.at(-1)?.name
      if (!['save','delete'].includes(method) || chain.length!==1 &&
          !(chain.length===2 && chain[0].name==='storage' && !chain[0].args)) continue
      const arg = kwargs[call.root] ?? args[call.parameterIndex-(bound?1:0)]
      const name = field(arg)
      if (name) hints.push({from:key,field:name,method,storage:null})
    }
  }
  for (const symbol of bodies) {
    const parent = symbol.lastIndexOf('.')>symbol.lastIndexOf('#') && symbol.slice(0,symbol.lastIndexOf('.'))
    const first = symbols.get(symbol).signature?.match(/^\(\s*([\p{L}_][\p{L}\p{N}_]*)/u)?.[1]
    const next = new Set()
    downstream.set(symbol,next)
    function follow(key,role,uncertain=false) {
      if (symbols.get(key)?.kind!=='function') return
      add(key,role)
      // add() enforces the symbol and byte budgets, including for cycles.
      if (!collected.has(key)) return
      bodies.add(key)
      next.add(key)
      if (uncertain) indirect.add(key)
    }
    for (const {to} of outgoing.get(symbol) ?? []) follow(to,'dependency')
    for (const call of anchors.get(symbol) ?? []) {
      if (call.kind!=='call-anchor' || !call.chain?.length) continue
      const chain = call.chain, invocation = chain.at(-1), method = invocation.name
      const members = name=>[parent && parent+'.'+name,resource.id+'.'+name]
      // Only the selected provider and its linked helpers can supply a
      // named store. A more distant call in a retrieved body can prevent
      // completeness, but cannot authorize an unrelated target.
      if (['save','delete'].includes(method) && !invocation.rootCall) {
        const storage = symbols.get(call.aliasTarget)?.storage==='django-file' ? call.aliasTarget : call.target
        const prefix = storage && storage===call.aliasTarget ? declarations.get(storage)?.value?.chain?.length : 0
        if (symbols.get(storage)?.storage==='django-file' && chain.length===prefix+1 &&
            !uses.some(h=>h.from===symbol && h.method===method && h.storage===storage))
          hint(symbol,method,null)
      }
      if (!fields.size) continue
      if (invocation.rootCall) argumentUses(call.target,invocation,false)
      for (const key of new Set(members(method))) {
        follow(key,'member')
        argumentUses(key,invocation,true)
      }
      // Reflection and rebound aliases can retain a possible field access
      // without retaining the receiver. Never name a store from a suffix.
      for (const path of call.memberAlternatives ?? []) {
        const verb = path.at(-1)
        if (path.length===1) {
          if (verb==='*') hints.push({from:symbol,field:'*',method:verb,storage:null})
          else for (const key of members(verb)) follow(key,'member',true)
          continue
        }
        if (!['save','delete','*'].includes(verb)) continue
        const name = path.at(-2)==='storage' && path.length>2 ? path.at(-3) : path.at(-2)
        if (name==='*' || fields.has(name))
          hints.push({from:symbol,field:name,method:verb,storage:null})
      }
      if (!['save','delete'].includes(method)) continue
      const offset = fields.has(chain.at(-3)?.name) && chain.at(-2)?.name==='storage' && !chain.at(-2).args ? 3 : 2
      const field = chain.at(-offset)
      if (!fields.has(field?.name) || field.args) continue
      const own = chain.length===offset && parent===resource.id && call.parameter && call.root===first &&
        !declarations.get(symbol)?.annotations?.length
      const binding = own && fields.get(field.name)
      hint(symbol,method,binding?.storage ?? null,field.name,binding?.incomplete)
    }
  }
  // A constructor, manager or helper may replace the field or its backend
  // before another method uses it. Check the whole retrieved route once
  // expansion is finished, independently of traversal or statement order.
  for (const id of indirect) for (const to of downstream.get(id) ?? []) indirect.add(to)
  const inspected = new Set([...bodies,resource.id+'.__init__',resource.id+'.__new__'])
  for (const id of inspected) {
    if (!bodies.has(id)) for (const call of anchors.get(id) ?? []) {
      if (call.parameter && call.chain.length===1) inspected.add(resource.id+'.'+call.chain[0].name)
    }
    for (const path of declarations.get(id)?.memberWrites ?? []) {
      for (const [i,name] of path.entries()) {
        if (!fields.has(name) && !(name==='*' && !i)) continue
        if (i===path.length-1 || sensitive.has(path[i+1])) changed.add(name)
      }
    }
  }
  for (const hint of hints)
    if (changed.has(hint.field) || changed.has('*') || indirect.has(hint.from)) hint.storage = null
  if (hints.length) context.issue.storageHints = hints
  return new Set(hints.map(h=>h.storage).filter(Boolean))
}

// Match a standalone import before sending its line. Never widen the window
// to a module or copy a trailing statement, string or arbitrary comment.
function importLine(text,{anchor:a,row}) {
  const line = text.trim().match(/^from\s+([\w.]+)\s+import\s+(\w[\w, \t]*)(?:#\s*noqa)?$/)
  if (!line) return false
  const depth = line[1].match(/^\.+/)?.[0].length ?? 0
  const path = line[1].slice(depth).replaceAll('.','/')
  const target = row.target.replace(/(?:\/__init__)?\.py$/,'')
  if (depth ? target!==[...a.file.split('/').slice(0,-depth),path].filter(Boolean).join('/') :
    !('/'+target).endsWith('/'+path)) return false
  return line[2].split(',').some(item=>{
    const pair = item.trim().match(/^(\w+)(?:\s+as\s+(\w+))?$/)
    return pair && pair[1]===a.module && (pair[2] ?? pair[1])===a.local
  })
}

// One hop through a plain module import or a direct helper's annotated
// parameter. The parser withholds imports for shadowed bindings. Join by
// site and original name so that aliases cannot borrow another import.
function pythonHints(facts,symbols,anchors,declarations) {
  const calls = group(facts.calls.filter(e=>!e.uncertaintyId),e=>e.from)
  let imports, names
  function binding(key) {
    // Most contexts have no qualifying call. Build each index at most once.
    names ??= group(facts.anchors.filter(a=>a.kind==='import-anchor' && a.plugin==='lang-python' &&
      a.from===a.file+'#<module>' && a.column===1),a=>a.file+'#'+a.local)
    const entries = names.get(key)
    if (entries?.length!==1) return
    const a = entries[0]
    imports ??= group(facts.imports.filter(d=>d.plugin==='lang-python'),d=>d.file+':'+d.line)
    const matches = imports.get(a.file+':'+a.line)?.filter(d=>d.column===a.column && d.names.includes(a.module))
    if (matches?.length!==1) return
    const row = matches[0], id = row.target+'#'+a.module
    if (facts.exports[id]===id) return {anchor:a,row,id}
  }
  return function* hints(symbol,resource) {
    for (const c of anchors.get(symbol) ?? []) {
      if (c.chain?.length!==1 || !c.chain[0].rootCall || !c.imported || !c.targetFile ||
          c.target!==c.targetFile+'#'+c.imported || symbols.has(c.target) || facts.exports[c.target]) continue
      const next = binding(c.target)
      if (symbols.get(next?.id)?.kind==='function') yield {...next,role:'dependency'}
    }
    if (declarations.get(resource.id)?.dynamicClass) return
    for (const id of new Set(calls.get(symbol)?.map(e=>e.to))) {
      const helper = symbols.get(id)
      if (helper?.kind!=='function' || helper.name.includes('.') || declarations.get(id)?.annotations?.length) continue
      // Match only CPython's normalized simple arguments. Complex types
      // and default expressions could contain a misleading parameter name.
      const args = helper.signature?.match(/^\(([\w ,:=]+)\)/)?.[1].split(', ')
      const pairs = args?.map(arg=>arg.match(/^(\w+)(?:: (\w+))?(?:=(?:None|True|False|\d+))?$/))
      if (!pairs?.every(Boolean)) continue
      for (const c of anchors.get(id) ?? []) {
        if (!c.parameter || c.chain?.length!==1 || c.chain[0].rootCall) continue
        const member = resource.id+'.'+c.chain[0].name
        if (symbols.get(member)?.kind!=='function' || declarations.get(member)?.annotations?.length) continue
        const type = pairs.find(([,name])=>name===c.root)?.[2]
        const entry = type && binding(helper.file+'#'+type)
        if (entry?.id===resource.id) yield {...entry,id:member,role:'member'}
      }
    }
  }
}

// Reuse the retrieval indexes per snapshot. All excerpts pass through
// the same symbol, source, settings and size checks as generic evidence.
export function pythonContext({facts,symbols,anchors,declarations,outgoing}) {
  let retrievePython, managerCalls
  return (resource,implementations,{context,add,source,related,collected,uses})=>{
    // Never send a window around a settings file. Only include standalone
    // literal declarations verified by the framework and the selected class
    // bodies. A deployment may override these source-level defaults.
    function configuration(config) {
      const {key,defaults,assignments,selectors} = config
      for (const id of selectors) add(id,'dependency')
      if (defaults.length+assignments.length>16) { context.truncated = true; return }
      for (const row of defaults) {
        if (row.line!==row.end || !source(row,'settings-default',row.line,text=>{
          const match = text.trim().match(/^[\w.]+\.setdefault\(\s*(['"])DJANGO_SETTINGS_MODULE\1\s*,\s*(['"])([\w.]+)\2\s*\)$/)
          return match?.[3]===row.module
        })) context.truncated = true
      }
      for (const row of assignments) {
        if (row.line!==row.end || !source(row,'storage-setting',row.line,text=>{
          const match = text.trim().match(/^(\w+)\s*=\s*(['"])([\w.]+)\2$/)
          return match?.[1]===key && match[3]===row.path
        })) context.truncated = true
        if (row.symbol) add(row.symbol,'storage-backend')
      }
    }

    if (implementations.length) {
      retrievePython ??= pythonHints(facts,symbols,anchors,declarations)
      // A manager can delegate to a different model's custom manager.
      // Retrieve one direct, linked implementation even when this file
      // also contains an unrelated method with the same final name.
      managerCalls ??= group(facts.uncertainties.filter(d=>d.plugin==='fw-django-orm' &&
        d.providerSymbols?.length && !d.subject.evaluation),d=>d.enclosing)
      for (const {symbol} of implementations) for (const other of managerCalls.get(symbol) ?? []) {
        const model = other.subject.targetSymbol
        if (!model || model===resource.id) continue
        const call = anchors.get(symbol)?.find(a=>a.kind==='call-anchor' && a.target===model &&
          a.line===other.site.line && a.column===other.site.column && a.end===other.site.end &&
          a.expression===other.reason.expression)
        if (!call) continue
        for (const provider of other.providerSymbols) {
          const id = provider+'.'+call.chain.at(-1).name
          if (symbols.get(id)?.kind!=='function') continue
          add(model,'dependency')
          add(provider,'provider')
          add(id,'member')
          if (other.providerWrites?.length || other.providerModules?.length ||
              other.classReceiver || other.subject.viaModule) context.truncated = true
        }
      }
      // Keep import files as evidence too. A new binding can change the
      // result without changing either function body. No edges are added.
      const lines = new Map()
      let count = 0
      collect: for (const {symbol} of implementations) {
        for (const hint of retrievePython(symbol,resource)) {
          const {file,line,end} = hint.anchor
          const key = file+':'+line
          if (collected.has(hint.id) && lines.has(key)) continue
          if (++count>4) { context.truncated = true; break collect }
          const valid = lines.has(key) ? importLine(lines.get(key),hint) :
            line===end && source({file,line},'import',line,text=>importLine(text,hint))
          if (!valid) { context.truncated = true; continue }
          if (!lines.has(key)) lines.set(key,context.sources.at(-1).text)
          add(hint.id,hint.role)
        }
      }
    }
    // File declarations and member calls are evidence, not a proven
    // business route. A use in a retrieved body is a coverage check for
    // the readers. Other fields on the same model need not be written.
    if (uses?.length || resource.fileFields?.length || context.symbols.some(s=>s.storage==='django-file')) {
      const stores = storageHints(resource,context,anchors,declarations,symbols,add,collected,outgoing,uses)
      for (const storage of stores) {
        add(storage,'storage')
        const provider = symbols.get(storage)?.storageClass
        if (!provider) continue
        add(provider,'provider')
        const setup = provider+'._setup'
        if (symbols.has(setup)) {
          add(setup,'member')
          for (const key of related(setup,symbols.get(setup).file)) add(key,'dependency')
        }
        const {storageConfig:config,storageProviders} = symbols.get(storage)
        if (config) configuration(config)
        // Class bodies do not include module imports or the bodies of
        // imported helpers. Show the resolved base paths and one hop of
        // direct function dependencies. Never expand a settings module.
        for (const {id,bases,methods} of storageProviders ?? []) {
          add(id,'storage-backend')
          const entry = context.symbols.find(s=>s.id===id)
          if (entry) entry.bases = bases
          for (const method of methods) for (const key of related(method,symbols.get(id).file))
            if (symbols.get(key)?.kind==='function') add(key,'dependency')
        }
      }
    }
  }
}
