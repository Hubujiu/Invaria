import { storageSettings } from './django-settings.mjs'
import { bindStoreCalls } from './django-storage-calls.mjs'

const storageBase = new Set(['core.files.storage.Storage','core.files.storage.base.Storage'])
const concrete = new Set(['core.files.storage.FileSystemStorage','core.files.storage.filesystem.FileSystemStorage',
  'core.files.storage.InMemoryStorage','core.files.storage.memory.InMemoryStorage'])
const fields = new Set(['db.models.FileField','db.models.fields.files.FileField',
  'db.models.ImageField','db.models.fields.files.ImageField'])
const lazyBase = 'utils.functional.LazyObject'
// FileField selects storage or default_storage and invokes callable inputs.
// A custom truth test can redirect even an explicitly supplied instance.
const hooks = new Set(['__new__','__call__','__bool__','__len__','__getattribute__','__getattr__','__setattr__','__delattr__'])
const imported = [...storageBase,...concrete,...fields,lazyBase,'db.models.Model','db.models.base.Model']

// Match the constructor itself, not the spelling of the final attribute on
// a factory result. The language parser has already resolved import aliases.
function constructorPath(value,djangoPath) {
  const chain = value?.chain, last = chain?.at(-1)
  if (!last?.args || value.alias) return
  return djangoPath(value,last.rootCall ? [] : [...chain.slice(0,-1),{name:last.name}])
}

// This is the identity of a declared logical store. A lazily selected backend
// is not proof of a particular disk, bucket, deployment or successful write.
function storageDeclaration(d,{classes,decls},djangoPath) {
  const value = d.value, chain = value?.chain
  if (!chain?.length || value.alias || d.sharedValue || chain.at(-1).repeatedKeywords) return
  const type = constructorPath(value,djangoPath)
  if (concrete.has(type)) return {storage:'django-file',storageType:'django.'+type}
  const cls = classes.get(value.target)
  if (chain.length!==1 || !chain[0].rootCall || !cls || cls.file!==d.file || cls.bases.length!==1 ||
      cls.line>=d.line || cls.dynamicClass || cls.members.some(n=>hooks.has(n))) return
  const base = djangoPath(cls.bases[0])
  if (base===lazyBase) {
    // LazyObject alone says nothing about the wrapped value. Require an
    // explicit Django storage contract and a traceable setup implementation.
    if (chain[0].args.length || Object.keys(chain[0].kwargs).length || cls.members.some(n=>n==='__init__' || n==='_wrapped') ||
        !storageBase.has(djangoPath(d.declaredType)) ||
        !decls.some(a=>a.symbolId===cls.symbolId+'._setup' && a.initializedAttribute==='_wrapped')) return
  } else if (!storageBase.has(base) && !concrete.has(base)) return
  return {storage:'django-file',storageClass:cls.symbolId,storageType:'django.'+base}
}

function fieldTarget(model,call,stores,imports,forwarded) {
  const positional = call.name==='ImageField' ? 4 : 3
  if ('**' in call.kwargs || call.repeatedKeywords ||
      call.args.length>positional || call.args.some(a=>a.kind==='dynamic')) return null
  const arg = call.kwargs.storage
  if (!arg?.chain) return null
  // A same-file name carries its initializer chain. Reject an extra call or
  // attribute on the instance. An imported name must bind the object itself.
  if (arg.aliasTarget) {
    const d = stores.get(arg.aliasTarget)
    return d && d.line<model.line && d.name===arg.alias && d.value.chain.length===arg.chain.length ? {storage:d.symbolId} : null
  }
  const importedAt = imports.get(model.from+'#'+arg.root) ?? imports.get(model.file+'#<module>#'+arg.root)
  if (arg.alias || arg.chain.length || !(importedAt<model.line)) return null
  if (stores.has(arg.target)) return {storage:arg.target}
  const storage = forwarded.get(arg.target)
  if (stores.has(storage)) return {storage,incomplete:true}
}

export function declareStores(input,out,analysis,djangoPath) {
  for (const d of input.anchors) {
    if (!d.moduleBinding) continue
    const details = storageDeclaration(d,analysis,djangoPath)
    if (details) out.declareResource(d,details)
  }
}

// Only resolved symbols enter the evidence. A local name can carry a
// partially expanded initializer, so follow its actual declaration to tell
// a constant from an opaque expression. Never infer names from source text.
function storageInputs(store,decl,{symbols,declarations,initializers,mutated}) {
  const inputs = new Set(), pending = []
  function argumentsOf(step,site) {
    if (step.repeatedKeywords) store.storageInputsIncomplete = true
    for (const value of [...(step.args ?? []),...Object.values(step.kwargs ?? {})]) pending.push({value,site})
  }
  argumentsOf(decl.value.chain.at(-1),decl)
  // A selector can instantiate a different class from the proxy. Collect
  // inputs from every selected backend and its resolved bases too. Method
  // dependencies alone miss imported constants assigned in a class body.
  for (const {id} of store.storageProviders ?? []) {
    const cls = declarations.get(id)
    for (const value of Object.values(cls.attributes)) pending.push({value,site:cls})
    const site = id===store.storageClass ? decl : cls
    for (const row of initializers.get(id+'.__init__') ?? []) {
      if (row.value && row.name.includes('.')) pending.push({value:row.value,site})
      if (row.chain?.at(-1)?.name==='__init__') argumentsOf(row.chain.at(-1),site)
    }
  }
  while (pending.length) {
    const {value,site} = pending.pop()
    if (value.kind==='literal') continue
    if (value.kind==='list') {
      for (const item of value.items) pending.push({value:item,site})
      continue
    }
    // A receiver alone does not establish the return value of a method
    // or the value of a computed attribute. Retain its known inputs.
    if (value.chain?.length) store.storageInputsIncomplete = true
    for (const step of value.chain ?? []) argumentsOf(step,site)
    const id = value.aliasTarget ?? value.target
    const symbol = symbols.get(id)
    if (!symbol || id===store.id || mutated.has(id) || mutated.has(symbol.file+'#*') ||
        symbol.file===site.file && symbol.line>=site.line) {
      store.storageInputsIncomplete = true
      continue
    }
    if (inputs.has(id)) continue
    inputs.add(id)
    // A named mutable container can be modified through an importer.
    // Cross-file writes are linked later than this declaration pass.
    if (symbol.kind==='state') store.storageInputsIncomplete = true
    const source = declarations.get(id)
    if (source?.moduleBinding) pending.push({value:source.value,site:source})
    else if (symbol.kind!=='function' && symbol.kind!=='type') store.storageInputsIncomplete = true
  }
  if (inputs.size) store.storageInputs = [...inputs].sort()
}

// A source-level class name does not identify the storage implementation.
// Retain the resolved bases and the methods whose imports supply evidence.
// An external provider can suggest a logical destination, never a closed
// description of its effects. No dependency package is imported or executed.
function storageProviders(store,{declarations,mutated,symbols,replaced,imports},djangoPath) {
  const pending = new Set([store.storageClass,...(store.storageConfig?.assignments ?? []).map(d=>d.symbol)].filter(Boolean))
  const providers = [], parents = new Map()
  for (const id of pending) {
    const cls = declarations.get(id)
    if (!cls?.bases || cls.dynamicClass || mutated.has(id) || mutated.has(cls.file+'#*') || providers.length>=32) {
      store.storageInputsIncomplete = true
      continue
    }
    if (cls.bases.length!==1 || cls.members.some(n=>hooks.has(n))) store.storageInputsIncomplete = true
    const bases = cls.bases.map(base=>{
      const path = djangoPath(base)
      if (base.module && !(imports.get(cls.from+'#'+base.root)<cls.line)) store.storageInputsIncomplete = true
      if (!base.alias && (storageBase.has(path) || concrete.has(path) || path===lazyBase && id===store.storageClass)) {
        if (replaced.has(path.split('.').at(-1))) store.storageInputsIncomplete = true
        return 'django.'+path
      }
      const parent = declarations.get(base.target)
      if (!base.alias && !base.chain?.length && parent?.bases) {
        if (parent.file===cls.file && parent.line>=cls.line) store.storageInputsIncomplete = true
        // A cycle across modules has no verified storage root, even
        // though the set of visited declarations itself is finite.
        if (cls.bases.length===1) {
          let ancestor = base.target
          while (parents.has(ancestor)) ancestor = parents.get(ancestor)
          if (ancestor===id) store.storageInputsIncomplete = true
          else parents.set(id,base.target)
        }
        pending.add(base.target)
        return base.target
      }
      store.storageInputsIncomplete = true
      if (base.alias || !base.module || base.targetFile || !base.imported || base.chain?.some(s=>s.args)) return null
      return [base.module,...(base.imported===base.module ? [] : [base.imported]),...base.chain.map(s=>s.name)].join('.')
    })
    const methods = []
    for (const name of cls.members) {
      const key = id+'.'+name
      if (symbols.get(key)?.kind==='function') methods.push(key)
      // A conditional or rebound member may not have one initializer.
      else if (!Object.hasOwn(cls.attributes,name)) store.storageInputsIncomplete = true
    }
    providers.push({id,bases,methods})
  }
  if (providers.length) store.storageProviders = providers
}

// Bind against the whole snapshot. A third module can replace an imported
// store or field without changing the provider or consumer source at all.
export function bindFileFields(facts,roots,djangoPath,names) {
  const declarations = new Map(), imports = new Map(), mutated = new Set(), replaced = new Set()
  const initializers = new Map()
  for (const a of facts.anchors) {
    if (a.plugin!=='lang-python') continue
    if (a.kind==='import-anchor') imports.set(a.from+'#'+a.local,a.line)
    if (a.bases || a.moduleBinding) declarations.set(a.symbolId,a)
    if (a.from.endsWith('.__init__') && (a.kind==='decl-anchor' || a.kind==='call-anchor')) {
      if (!initializers.has(a.from)) initializers.set(a.from,[])
      initializers.get(a.from).push(a)
    }
    for (const key of a.mutates ?? []) {
      mutated.add(key)
      if (!key.startsWith('import:django#')) continue
      const path = key.slice('import:django#'.length).replace(/\.\*$/,'')
      for (const name of imported) if (path==='*' || path===name || path.startsWith(name+'.') || name.startsWith(path+'.'))
        replaced.add(name.split('.').at(-1))
    }
  }
  const stores = new Map(), declared = new Map(), lazy = []
  for (const r of facts.resources) if (r.plugin==='fw-django-orm' && r.storage==='django-file')
    declared.set(r.id,declarations.get(r.id))
  const forwarded = new Map([...names].filter(([,id])=>declared.has(id)))
  // A writer can reach the same object via the public name in a package.
  for (const key of mutated) if (names.has(key)) mutated.add(names.get(key))
  for (const [name,id] of forwarded)
    if (mutated.has(name) || mutated.has(name.split('#')[0]+'#*')) mutated.add(id)
  facts.resources = facts.resources.filter(r=>{
    if (r.plugin!=='fw-django-orm' || r.storage!=='django-file') return true
    if (mutated.has(r.id) || mutated.has(r.storageClass) || mutated.has(r.file+'#*') ||
        replaced.has('Storage') || replaced.has(r.storageType.split('.').at(-1))) return false
    stores.set(r.id,declarations.get(r.id))
    if (r.storageType==='django.'+lazyBase) lazy.push(r)
    return true
  })
  bindStoreCalls(facts,declared,stores,mutated,forwarded)
  if (lazy.length) storageSettings(facts,roots,lazy,{declarations,mutated,concrete,djangoPath})
  if (stores.size) {
    const symbols = new Map(facts.symbols.filter(s=>s.plugin==='lang-python').map(s=>[s.id,s]))
    for (const r of facts.resources) if (r.plugin==='fw-django-orm' && r.storage==='django-file') {
      storageProviders(r,{declarations,mutated,symbols,replaced,imports},djangoPath)
      storageInputs(r,stores.get(r.id),{symbols,declarations,initializers,mutated})
    }
  }
  for (const resource of facts.resources) {
    if (resource.plugin!=='fw-django-orm' || !(resource.table || resource.inherited)) continue
    const model = declarations.get(resource.id)
    const fileFields = [], classes = new Set([model])
    for (const cls of classes) {
      if (resource.inherited) for (const base of cls.bases) {
        const parent = declarations.get(base.target)
        if (parent?.bases) classes.add(parent)
      }
      for (const [name,value] of Object.entries(cls.attributes)) {
        const type = constructorPath(value,djangoPath)
        if (!fields.has(type) || fileFields.some(f=>f.name===name)) continue
        const uncertain = resource.inherited || model.dynamicClass || model.bases.length!==1 ||
          mutated.has(model.symbolId) || mutated.has(model.file+'#*') || value.sharedValue ||
          mutated.has(model.symbolId+'._meta.get_field()') ||
          replaced.has('Model') || replaced.has(type.split('.').at(-1))
        const target = !uncertain && fieldTarget(model,value.chain.at(-1),stores,imports,forwarded)
        fileFields.push({name,...(target || {storage:null})})
      }
    }
    // A field declaration identifies a possible resource, never an access.
    if (fileFields.length) resource.fileFields = fileFields
  }
}
