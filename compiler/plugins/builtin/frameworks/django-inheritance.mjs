const root = Symbol('django.db.models.Model')
const modelPaths = ['db.models.Model','db.models.base.Model']
const ormPaths = [...modelPaths,'db.models.Manager','db.models.manager.Manager','db.models.QuerySet','db.models.query.QuerySet']

function replaces(key,paths) {
  if (!key.startsWith('import:django#')) return false
  const path = key.slice('import:django#'.length).replace(/\.\*$/,'')
  return paths.some(name=>path==='*' || path===name || name.startsWith(path+'.') || path.startsWith(name+'.'))
}

export const replacedORM = mutated => [...mutated].some(key=>replaces(key,ormPaths))

function record(map,key,value) {
  if (!map.has(key)) map.set(key,new Set())
  map.get(key).add(value)
}

// Match the import site, original name and module scope. A local import
// sharing a spelling with an exported symbol cannot forward that symbol.
function* moduleImports(facts,include) {
  const origins = new Map(), site = a=>a.file+':'+a.line+':'+a.column+'#'
  for (const d of facts.imports) if (include(d) && d.plugin==='lang-python')
    for (const name of d.names) record(origins,site(d)+name,d.target+'#'+name)
  for (const a of facts.anchors) {
    if (a.plugin!=='lang-python' || a.kind!=='import-anchor' || !include(a) || a.from!==a.file+'#<module>') continue
    const targets = origins.get(site(a)+a.module)
    yield [a.file+'#'+a.local,a,targets?.size===1 ? targets.values().next().value : undefined]
  }
}

// The linker propagates explicit re-exports. One plain module-level
// import can also forward a name, without declaring it public. Neither
// case proves the runtime binding or adds a new export to the graph.
export function forwardedNames(facts) {
  const names = new Map(Object.entries(facts.exports).filter(([key,id])=>key!==id))
  for (const [key,a,target] of moduleImports(facts,row=>row.column===1)) {
    if (target && a.module===a.local && !facts.exports[key]) names.set(key,facts.exports[target] ?? target)
  }
  return names
}

// A patch module need not be imported by the code it changes. Select only
// matching writes, never the patch module's unrelated declarations. Also
// retain imports which could shadow a name on a pure star export path.
export function indexDjangoDeclarations(facts) {
  const writers = new Map(), imports = new Map(), ambient = new Set(), sources = new Set()
  for (const a of facts.anchors) {
    if (a.plugin!=='lang-python') continue
    for (const source of a.starSources ?? []) sources.add(source)
    for (const key of a.mutates ?? []) {
      if (replaces(key,ormPaths)) ambient.add(a)
      else record(writers,key,a)
    }
  }
  if (sources.size) {
    // A sibling may deliberately re-export the same declaration. Match
    // the import site and original name before accepting that identity.
    for (const [key,a,forwardedSymbol] of moduleImports(facts,row=>sources.has(row.file)))
      record(imports,key,forwardedSymbol ? {...a,forwardedSymbol} : a)
  }
  return ({file,anchors,imported,extra,declarations})=>{
    const calls = anchors.filter(a=>a.chain?.[0]?.name==='objects')
    if (!calls.length) return []
    const matches = new Set(), present = new Set([file,...imported.map(d=>d.file),...extra])
    function include(rows) {
      for (const a of rows ?? []) if (!present.has(a.file)) matches.add(a)
    }
    include(ambient)
    for (const call of calls) include(writers.get(call.target))
    if (calls.some(a=>a.classReceiver)) {
      include(writers.get('import:builtins#classmethod'))
      include(writers.get('import:builtins#*'))
    }
    for (const source of present) include(writers.get(source+'#*'))
    for (const d of [...anchors,...imported,...extra.flatMap(declarations)]) {
      if (d.bases || d.moduleBinding) include(writers.get(d.symbolId))
      if (!d.starSources) continue
      for (const call of calls) if (call.targetFile===d.file && call.imported) {
        for (const source of d.starSources) {
          for (const name of [call.imported,'__all__','*'])
            for (const a of imports.get(source+'#'+name) ?? []) matches.add(a)
        }
      }
    }
    return [...matches]
  }
}

// Merge the local base lists as Python does. A diamond has shared ancestors,
// but duplicate direct bases and inconsistent precedence have no valid class.
function merge(paths) {
  const lists = [...paths,paths.map(path=>path[0])], order = []
  while (lists.some(path=>path.length)) {
    const head = lists.map(path=>path[0]).find(id=>id && lists.every(path=>!path.includes(id,1)))
    if (!head || order.length>=32) return
    order.push(head)
    for (let i=0;i<lists.length;i++) if (lists[i][0]===head) lists[i] = lists[i].slice(1)
  }
  return order
}

// Only earlier top-level definitions in this module may participate. Every
// branch must be accounted for, even if another already proves a model base.
export function inheritedModels(classes,mutated,modelBase) {
  const known = new Map(), inherited = new Map()
  if ([...mutated].some(key=>replaces(key,modelPaths))) return inherited
  for (const d of classes.values()) {
    if (d.dynamicClass!==false || d.from!==d.file+'#<module>' || d.symbolId!==d.file+'#'+d.name ||
        mutated.has(d.symbolId) || mutated.has(d.file+'#*') || d.bases.length>32 ||
        d.members.some(m=>['__init_subclass__','__mro_entries__'].includes(m))) continue
    const paths = d.bases.map(b=>{
      if (b.alias) return
      if (modelBase(b)) return [root]
      if (b.kind==='type' && !b.chain.length && b.target===d.file+'#'+b.root &&
          classes.get(b.target)?.line<d.line) return known.get(b.target)
    })
    if (paths.some(path=>!path)) continue
    const order = merge(paths)
    if (!order) continue
    known.set(d.symbolId,[d.symbolId,...order])
    if (order.includes(root) && !d.bases.some(modelBase))
      inherited.set(d.symbolId,{model:d,ancestors:order.filter(id=>id!==root)})
  }
  return inherited
}

// A call and its builder prefixes can be reviewed independently. Do not
// propagate a candidate through an opaque method, a terminal or a property.
export function inheritedCall(a,builders,mutated) {
  return !a.evaluation && !a.chain[0].args && a.chain.length>1 &&
    a.chain.slice(1,-1).every(step=>step.args && builders.has(step.name)) &&
    !a.receiverBindings?.some(key=>mutated.has(key))
}

// Keep manager evidence separate from candidate resources. Follow selected
// declarations across modules, including a factory's QuerySet argument.
// This is a snapshot pass so an edit in a third module is visible as well.
export function bindManagerEvidence(facts,modelBase,forwarded) {
  const issues = facts.uncertainties.filter(u=>u.plugin==='fw-django-orm' && u.subject.targetSymbol)
  const used = new Map()
  if (issues.length) {
    const classes = new Map(), values = new Map(), imports = new Map(), mutated = new Set()
    const writers = new Map(), ambient = new Set()
    const symbols = new Set(facts.symbols.map(s=>s.id))
    for (const a of facts.anchors) {
      if (a.plugin!=='lang-python') continue
      if (a.bases) classes.set(a.symbolId,a)
      if (a.moduleBinding) values.set(a.symbolId,a.value)
      if (a.kind==='import-anchor') imports.set(a.from+'#'+a.local,a.line)
      for (const key of a.mutates ?? []) {
        mutated.add(key)
        record(writers,key,a.file)
        if (forwarded.has(key)) record(writers,forwarded.get(key),a.file)
        if (replaces(key,ormPaths)) ambient.add(a.file)
      }
    }
    const models = inheritedModels(classes,mutated,modelBase)
    function providers(id,ancestors=[]) {
      const evidence = new Set(ancestors), pending = new Set(), via = new Set()
      function inspect(value) {
        for (const key of [value?.aliasTarget,value?.target]) {
          if (symbols.has(key)) pending.add(key)
          else if (symbols.has(forwarded.get(key))) {
            pending.add(forwarded.get(key))
            via.add(key.split('#')[0])
          }
        }
        for (const step of value?.chain ?? []) if (step.name==='from_queryset') inspect(step.args?.[0])
      }
      for (const key of [id,...ancestors]) {
        const d = classes.get(key)
        if (ancestors.length && d.bases.some(b=>modelBase(b) && !(imports.get(d.from+'#'+b.root)<d.line))) return
        inspect(d.attributes.objects)
      }
      for (const key of pending) {
        if (key===id || evidence.has(key)) continue
        evidence.add(key)
        inspect(values.get(key))
        for (const base of classes.get(key)?.bases ?? []) inspect(base.genericOrigin ?? base)
      }
      const writes = new Set(ambient)
      for (const key of [id,...evidence]) {
        for (const target of [key,key.split('#')[0]+'#*'])
          for (const file of writers.get(target) ?? []) writes.add(file)
      }
      return {symbols:ancestors.length ? [...evidence] : [...evidence].sort(),writes:[...writes].sort(),via:[...via].sort()}
    }
    for (const u of issues) {
      const id = u.subject.targetSymbol
      const inherited = u.reason.code==='DJANGO_INHERITED_MANAGER'
      if (!used.has(id) && (inherited ? models.has(id) : classes.has(id)))
        used.set(id,providers(id,models.get(id)?.ancestors))
      const selected = used.get(id)
      if (selected) {
        if (selected.symbols.length) u.providerSymbols = selected.symbols
        if (selected.writes.length) u.providerWrites = selected.writes
        if (selected.via.length) u.providerModules = selected.via
      } else if (inherited) {
        // A reflected write or replacement elsewhere invalidates the
        // receiver. Preserve an open call without naming a model target.
        u.subject = {kind:'call',effectBound:'may-call'}
        u.reason = {...u.reason,summary:'Django model inheritance may have been replaced'}
      }
    }
  }
  facts.resources = facts.resources.filter(r=>r.plugin!=='fw-django-orm' || !r.inherited || used.get(r.id))
}
