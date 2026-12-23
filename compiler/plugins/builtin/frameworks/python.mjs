import { calls, declarations, framework, literal, method } from './lift.mjs'
import { bindFileFields, declareStores } from './django-storage.mjs'
import { bindManagerEvidence, forwardedNames, indexDjangoDeclarations, inheritedCall, inheritedModels, replacedORM } from './django-inheritance.mjs'
import { siteOf } from '../../../core/util.mjs'

const python = ['lang-python']
const established = (expr,module) => expr?.module === module && !expr.targetFile
const classBase = (b,module,type) => established(b,module) && (method(b) ?? b.imported?.split('.').at(-1)) === type

const writes = new Set(['create','bulk_create','update','delete','get_or_create','update_or_create','bulk_update','_raw_delete'])
const reads = new Set(['get','count','first','last','exists','aggregate','in_bulk','iterator'])
const builders = new Set(['all','filter','exclude','order_by','values','values_list','annotate','only',
  'using','select_related','prefetch_related','select_for_update','none'])
const constructionHooks = new Set(['get_queryset','_queryset_class','__getattribute__','__getattr__','__setattr__',
  '__init__','__new__','__class_getitem__','contribute_to_class','_chain','_clone','_filter_or_exclude',
  '_filter_or_exclude_inplace','_not_support_combined_queries','_values','_annotate','query'])

// Even a method inherited verbatim can dispatch to the subclass. For
// example get() calls filter(), an ordered last() calls reverse(), and
// iterator() delegates to _iterator(). Do not rely on a particular Django release's
// private call graph to rule out effects from a replacement.
const changesEvaluation = d => d?.members.some(name => name.startsWith('_') ||
  builders.has(name) || reads.has(name) || writes.has(name) || ['db','ordered','reverse'].includes(name))

// Require a resolved import path. A class named Model in another Django
// package, or a project module shadowing django, proves no ORM behaviour.
function djangoPath(value,chain=value?.chain) {
  if (!established(value,'django') || !value.imported || chain.some(part=>part.args)) return
  const base = value.imported==='django' ? [] : [value.imported]
  return [...base,...chain.map(part=>part.name)].join('.')
}
const modelBase = b => ['db.models.Model','db.models.base.Model'].includes(djangoPath(b))
const managerBase = path => ['db.models.Manager','db.models.manager.Manager'].includes(path)
const querysetBase = path => ['db.models.QuerySet','db.models.query.QuerySet'].includes(path)
const noArgs = step => step?.args?.length===0 && !Object.keys(step.kwargs ?? {}).length
function managerConstructor(value) {
  const chain = value?.chain
  if (!chain?.length || !noArgs(chain.at(-1))) return false
  const last = chain.at(-1)
  return managerBase(djangoPath(value,last.rootCall ? [] : [...chain.slice(0,-1),{name:last.name}]))
}

// A subclass may add application methods without changing inherited ones.
// Do not assume that get_queryset(), cloning or attribute lookup still use
// Django's implementation if any of those hooks is replaced.
function managerOf(model,classes,values,mutated,providers) {
  const simple = d => d?.bases.length===1 && d.members && !d.dynamicClass && !mutated.has(d.symbolId)
  if (!simple(model)) return
  if (!model.members.includes('objects')) {
    // A named manager prevents Django from adding a default objects manager.
    for (const field of Object.values(model.attributes))
      if (managerConstructor(field) || field.chain?.some(s=>['from_queryset','as_manager'].includes(s.name)) ||
          classes.get(field.target)?.bases.some(b=>managerBase(djangoPath(b.genericOrigin ?? b)))) return
    return {source:'django.db.models.Manager'}
  }
  const value = model.attributes.objects, chain = value?.chain
  if (!chain?.length || !noArgs(chain.at(-1)) || mutated.has(value.aliasTarget) || mutated.has(value.target)) return
  const constructor = chain.at(-1)
  if (managerConstructor(value)) return {source:'django.db.models.Manager'}

  function subclass(ref,base) {
    const d = classes.get(ref?.target)
    if (!simple(d) || !base(djangoPath(d.bases[0].genericOrigin ?? d.bases[0]))) return
    // A hook can prevent us from proving the receiver. The directly named
    // implementation is still a dependency of any review of that call.
    providers.add(d.symbolId)
    if (d.members.some(name=>constructionHooks.has(name))) return
    return d
  }
  if (chain.length===1 && constructor.rootCall) {
    const manager = subclass(value,managerBase)
    if (manager) return {source:manager.symbolId,manager}
  }
  let queryset
  // Imported factories retain the identity of the module-level assignment.
  // Follow one unambiguous declaration and never execute its initializer.
  const origin = constructor.name==='()' ? {...value,chain:chain.slice(0,-1)} :
    chain.length===1 && constructor.rootCall ? values.get(value.target) : undefined
  if (origin?.chain?.at(-1)?.name==='from_queryset' &&
      managerBase(djangoPath(origin,origin.chain.slice(0,-1)))) {
    const binding = value.aliasTarget ?? value.target
    if (values.has(binding)) providers.add(binding)
    const factory = origin.chain.at(-1)
    if (factory.args?.length===1 && !Object.keys(factory.kwargs).length && !factory.args[0].chain?.length)
      queryset = subclass(factory.args[0],querysetBase)
  } else if (chain.length===1 && constructor.name==='as_manager') {
    queryset = subclass(value,querysetBase)
    if (queryset?.members.includes('as_manager')) return
  }
  if (queryset) return {source:queryset.symbolId,queryset}
}

// Only prove what the next receiver can be. The application method's own
// anchor remains open even if every return path yields another QuerySet.
function returnedQueryset(queryset,name,returns) {
  if (!queryset) return
  const visiting = new Set(), proven = new Set()
  function check(verb) {
    if (builders.has(verb)) return !queryset.members.includes(verb)
    if (reads.has(verb) || writes.has(verb)) return false
    const id = queryset.symbolId+'.'+verb, paths = returns.get(id)
    if (proven.has(id)) return true
    if (!paths || visiting.has(id) || visiting.size>=16) return false
    visiting.add(id)
    if (!paths.every(path=>path && path.every(check))) return false
    visiting.delete(id)
    proven.add(id)
    return true
  }
  if (check(name)) return proven
}

// A direct literal or an unmodified chain ending in an ORM terminal
// excludes a second QuerySet evaluation. The method call itself stays open.
function terminalResult(receiver,name,returns) {
  const paths = returns.get(receiver.symbolId+'.'+name)
  return paths?.every(path=>path===null || !changesEvaluation(receiver) &&
    (reads.has(path.at(-1)) || writes.has(path.at(-1))) &&
    path.slice(0,-1).every(step=>builders.has(step)))
}

// A subclass may replace the manager. Keep a class-relative query open
// even when the declaring model would have provided a static edge. A
// standard terminal (unless overridden) has no second evaluation site.
function classQueryEffect(a,profile,returns) {
  if (!a.evaluation) return {kind:'uncertain',reason:'open-class-manager'}
  const verb = method(a)
  const receiver = profile?.queryset ?? (a.chain.length===2 ? profile?.manager : undefined)
  if (receiver?.members.includes(verb)) {
    if (terminalResult(receiver,verb,returns)) return
  } else if (reads.has(verb) || writes.has(verb)) return
  return {kind:'uncertain',reason:'open-class-evaluation'}
}

// A method producing this receiver and a hook evaluating it can each
// depend on helpers outside the class body. Keep those dependencies local
// to this evaluation, without claiming which hook runs at runtime.
function evaluationProviders(a,receiver,methods) {
  const names = new Set(a.chain.slice(1).filter(step=>step.args).map(step=>step.name))
  const op = a.evaluation
  if (op==='bool' || op==='__bool__') names.add('__bool__')
  else if (op==='__aiter__' || op==='__getitem__') names.add(op)
  else if (op!=='len') names.add('__iter__')
  if (['bool','__bool__','len','list','tuple','sorted'].includes(op)) names.add('__len__')
  names.add('_fetch_all')
  return [...names].map(name=>receiver+'.'+name).filter(id=>methods.has(id)).sort()
}

function queryEffect(a,profile,returns,via) {
  // The expression which produces a value and the later evaluation of
  // that value can each have effects. Keep the latter open if a tracked
  // QuerySet chain loses its return proof. An ordinary terminal result
  // (a scalar, iterator, dict, etc.) has no second ORM evaluation site.
  function unknown(reason,receiver,verb) {
    if (!a.evaluation) return {kind:'uncertain',reason}
    if (receiver && !terminalResult(receiver,verb,returns))
      return {kind:'uncertain',reason:'unverified-queryset-return'}
  }
  if (!profile) return unknown('unverified-manager')
  const {manager,queryset} = profile
  const chain = a.chain
  if (chain[0].args || chain.length===1) return unknown('unverified-receiver')
  for (let i=1;i<chain.length;i++) {
    const step = chain[i], verb = step.name
    if (!step.args) return unknown('unverified-receiver')
    if (!builders.has(verb) && !reads.has(verb) && !writes.has(verb)) {
      if (i===chain.length-1 && !a.evaluation || i===1 && verb.startsWith('_')) return unknown('unmodeled-method')
      const proof = returnedQueryset(queryset,verb,returns)
      if (!proof) {
        const receiver = queryset ?? (i===1 && manager?.members.includes(verb) ? manager : undefined)
        return unknown('unmodeled-method',receiver,verb)
      }
      for (const id of proof) via.add(id)
      continue
    }
    // An override can return self even when Django's own method returns
    // a count or a model instance.
    if (i===1 && manager?.members.includes(verb)) return unknown('overridden-method',manager,verb)
    if (queryset?.members.includes(verb)) return unknown('overridden-method',queryset,verb)
    if (i===1 && ['_raw_delete','delete'].includes(verb)) return unknown('queryset-only-method')
    if (builders.has(verb)) continue
    if (changesEvaluation(queryset)) return unknown('overridden-hook')
    // in_bulk() already records the SQL read. Its result is a Python dict.
    if (verb==='in_bulk' && i===chain.length-2 && chain.at(-1).args && !a.evaluation &&
        ['get','items','keys','values'].includes(chain.at(-1).name)) return {kind:'local',reason:'in-bulk-mapping'}
    // A terminal operation returns an object, scalar or iterator. None of
    // them can be assumed to be the original QuerySet on a later call.
    if (i!==chain.length-1 || a.evaluation) return unknown('non-queryset-result')
    return writes.has(verb) ? {kind:'write',reason:'queryset-write'} : {kind:'read',reason:'queryset-read'}
  }
  if (a.evaluation) {
    if (changesEvaluation(queryset)) return {kind:'uncertain',reason:'overridden-evaluation'}
    return {kind:'read',reason:'queryset-evaluation'}
  }
  return {kind:'lazy',reason:method(a)==='select_for_update' ? 'row-lock-option' : 'queryset-builder'}
}

// Follow just the manager (or QuerySet) selected by each referenced model.
// These are parser-resolved import paths, never arbitrary source reads.
export function djangoDependencies({anchors,imported}) {
  const receivers = new Set(anchors.filter(a=>a.chain?.[0]?.name==='objects').map(a=>a.classReceiver ?? a.target))
  if (!receivers.size) return []
  const direct = new Set([...anchors,...imported].map(a=>a.file))
  const requested = new Set()
  for (const d of declarations({anchors,imported})) {
    if (d.starSources && anchors.some(a=>a.targetFile===d.file && a.chain?.[0]?.name==='objects'))
      for (const source of d.starSources) if (!direct.has(source)) requested.add(source)
    if (!receivers.has(d.symbolId) || !d.bases?.some(modelBase)) continue
    const value = d.attributes.objects
    const arg = value?.chain?.find(s=>s.name==='from_queryset')?.args?.[0]
    for (const file of [value?.targetFile,arg?.targetFile])
      if (file && !direct.has(file)) requested.add(file)
  }
  return [...requested]
}

// A pure star re-export gives a search path, not a Python name binding.
// Require a unique directly declared model and retain an open call. Do not
// follow another star, a private name or a conflicting/excluding __all__.
function forwardedModels(decls,models,mutated,imports) {
  if (!decls.some(d=>d.starSources)) return ()=>undefined
  const modules = new Map(), filters = new Map(), occupied = new Set(), aliases = new Map()
  for (const d of decls) {
    if (d.starSources) modules.set(d.file,d.starSources)
    if (d.from!==d.file+'#<module>') continue
    const key = d.file+'#'+d.name
    if (d.symbolId && d.symbolId!==key && !d.symbolId.startsWith(key+'@')) continue
    if (d.name==='__all__') filters.set(d.file,d)
    const entry = models.get(key)
    if (!entry || entry.ancestors || d.symbolId!==key || d.dynamicClass) occupied.add(key)
  }
  for (const a of imports) if (a.kind==='import-anchor') {
    const key = a.file+'#'+a.local
    if (a.forwardedSymbol && !aliases.has(key) && !['__all__','*'].includes(a.local)) aliases.set(key,a.forwardedSymbol)
    else occupied.add(key)
  }
  return a=>{
    const name = a.imported, sources = modules.get(a.targetFile)
    if (!sources || !name || name.startsWith('_') || a.target!==a.targetFile+'#'+name ||
        mutated.has(a.target) || mutated.has(a.targetFile+'#*')) return
    const ids = new Set()
    let declared
    for (const file of sources) {
      const filter = filters.get(file)
      if (filter) {
        if (!filter.moduleBinding || !filter.value?.items?.every(v=>typeof literal(v)==='string')) return
        if (!filter.value.items.some(v=>literal(v)===name)) continue
      } else if (occupied.has(file+'#__all__')) return
      const id = file+'#'+name
      if (occupied.has(id) || occupied.has(file+'#*') || mutated.has(id) || mutated.has(file+'#*')) return
      if (aliases.has(id)) ids.add(aliases.get(id))
      if (models.has(id)) {
        declared = id
        ids.add(id)
      }
    }
    if (ids.size===1) return declared
  }
}

function inspectDjango(input) {
  const decls = declarations(input)
  const classes = new Map(decls.filter(d=>d.bases).map(d=>[d.symbolId,d]))
  const values = new Map(decls.filter(d=>d.moduleBinding).map(d=>[d.symbolId,d.value]))
  const returns = new Map(decls.filter(d=>d.receiverReturns).map(d=>[d.symbolId,d.receiverReturns]))
  const mutated = new Set(decls.flatMap(d=>d.mutates ?? []))
  for (const d of decls) if (d.symbolId && mutated.has(d.file+'#*')) mutated.add(d.symbolId)
  const models = inheritedModels(classes,mutated,modelBase), decisions = []
  const replaced = replacedORM(mutated)
  for (const d of classes.values()) if (d.bases.some(modelBase)) {
    const providers = new Set()
    const profile = !replaced && managerOf(d,classes,values,mutated,providers)
    models.set(d.symbolId,{model:d,profile,providers})
  }
  const forwarded = forwardedModels(decls,models,mutated,input.imported)
  for (const a of input.anchors) {
    if (a.kind!=='call-anchor' && !a.evaluation || a.chain?.[0]?.name!=='objects') continue
    const handoff = !a.classReceiver && !models.has(a.target) && forwarded(a)
    const target = handoff || a.classReceiver || a.target
    const origin = models.get(target)
    if (!origin) continue
    // A class method can bind a subclass with a different manager. An
    // open candidate belongs to the declaration, never to its subclasses.
    // Do not carry that candidate past a terminal or opaque return.
    if (a.classReceiver && (origin.model.dynamicClass || mutated.has(target) ||
        mutated.has('import:builtins#classmethod') || mutated.has('import:builtins#*') ||
        a.chain.slice(1,-1).some(step=>!builders.has(step.name)))) continue
    if ((origin.ancestors || handoff) && !inheritedCall(a,builders,mutated)) continue
    const via = new Set()
    let verdict = handoff ? {kind:'uncertain',reason:'star-import-manager'} :
      origin.ancestors ? {kind:'uncertain',reason:'inherited-manager'} :
      a.classReceiver ? classQueryEffect(a,origin.profile,returns) :
      queryEffect(a,origin.profile,returns,via)
    if (!verdict) continue
    if (a.receiverBindings?.some(key=>mutated.has(key))) verdict = {kind:'uncertain',reason:'modified-receiver'}
    decisions.push({anchorId:a.id,site:siteOf(a),memberSite:siteOf(a.memberSite ?? a),
      enclosing:a.from,target,method:a.evaluation ?? method(a),expression:a.expression,
      chain:a.chain.map(step=>step.name),manager:a.classReceiver || handoff ? null : origin.profile?.source ?? null,
      ...(via.size && {receiverMethods:[...via]}),...verdict})
  }
  return {models,decisions,classes,decls}
}

// Replay the same decisions on language anchors, including lazy builders
// that do not emit a database operation. Sites identify both the expression
// that a reviewer sees and the precise member token used for the access.
export const djangoDecisions = input => inspectDjango(input).decisions
export const django = framework('fw-django-orm',python,(input,out) => {
  const analysis = inspectDjango(input)
  const {models,decisions} = analysis
  for (const {model,ancestors} of models.values()) {
    if (ancestors) out.declareResource(model,{inherited:true})
    else out.resource(model,model.name)
  }
  declareStores(input,out,analysis,djangoPath)
  const byId = new Map(input.anchors.map(a=>[a.id,a]))
  let methods
  for (const row of decisions) {
    const a = byId.get(row.anchorId)
    const {model,providers,profile} = models.get(row.target)
    let issue
    if (row.kind==='lazy' || row.kind==='local') out.consume(a)
    else if (row.reason==='star-import-manager') {
      issue = out.uncertain(a,'framework-lifecycle','Star imports do not establish a unique runtime manager',
        {targetSymbol:row.target,viaModule:a.targetFile},'DJANGO_STAR_MANAGER')
    } else if (row.reason==='inherited-manager') {
      issue = out.uncertain(a,'framework-lifecycle','Django model inheritance does not prove manager dispatch',
        {targetSymbol:row.target},'DJANGO_INHERITED_MANAGER')
    } else if (row.reason==='open-class-manager') {
      issue = out.uncertain(a,'framework-lifecycle','Class method may dispatch through a subclass or a different manager',
        {targetSymbol:row.target},'DJANGO_CLASS_MANAGER')
    } else if (row.kind==='uncertain' && a.evaluation) {
      // A loop over a call can share its coordinates and expression with
      // the call. Distinct codes keep their identities and reviews apart.
      const receiverSymbol = (profile?.queryset ?? profile?.manager)?.symbolId
      issue = out.uncertain(a,'framework-lifecycle','Unverified Django evaluation ('+row.method+'): '+row.reason,
        {targetSymbol:row.target,evaluation:a.evaluation,...(receiverSymbol && {receiverSymbol})},
        'DJANGO_QUERYSET_EVALUATION')
      if (receiverSymbol) {
        methods ??= new Set(analysis.decls.filter(d=>d.annotations && !d.bases).map(d=>d.symbolId))
        const selected = evaluationProviders(a,receiverSymbol,methods)
        if (selected.length) issue.evaluationProviders = selected
      }
    } else if (row.kind==='uncertain') {
      const summary = row.reason==='unmodeled-method' ? 'Unmodeled query set method' : 'Unverified Django query: '+row.reason
      issue = out.uncertain(a,'framework-lifecycle',summary,{targetSymbol:row.target})
    }
    else out.use({...a,...row.memberSite},model.name,row.kind,row.method)
    // Track implementation drift separately from possible access targets.
    if (issue && a.classReceiver) issue.classReceiver = true
    if (issue && providers?.size) issue.providerSymbols = [...providers].sort()
  }
  for (const a of calls(input.anchors))
    if (established(a,'django') && ['F','Q','Value','Count','Sum','Avg'].includes(method(a))) out.consume(a)
})
django.declarationDependencies = djangoDependencies
django.indexDeclarations = indexDjangoDeclarations
django.bindResources = (facts,roots,bodies)=>{
  if (!facts.resources.some(r=>r.plugin==='fw-django-orm')) return
  // A selected iterator hook may be a generator. Include the matching
  // execution scope as review evidence only at this evaluation site.
  for (const u of facts.uncertainties) if (u.plugin==='fw-django-orm' && u.subject.evaluation && u.evaluationProviders) {
    const async = u.subject.evaluation==='__aiter__'
    const hook = u.subject.receiverSymbol+(async ? '.__aiter__' : '.__iter__')
    if (!u.evaluationProviders.includes(hook)) continue
    const scopes = bodies(hook,async?'async':'sync')
    if (scopes.length) u.evaluationProviders = [...new Set([...u.evaluationProviders,...scopes])].sort()
  }
  const forwarded = forwardedNames(facts)
  bindManagerEvidence(facts,modelBase,forwarded)
  bindFileFields(facts,roots,djangoPath,forwarded)
}

export const sqlalchemy = framework('fw-sqlalchemy',python,(input,out) => {
  const decls = declarations(input)
  const bases = new Set(decls.filter(d => d.bases?.some(b => classBase(b,'sqlalchemy','DeclarativeBase'))).map(d => d.symbolId))
  const relations = new Map(), sessions = new Set(), engines = new Map()
  const is = (value,name) => established(value,'sqlalchemy') && value.chain[0]?.name === name
  for (const d of decls) {
    const value = d.value
    if (is(value,'create_engine')) {
      const url = literal(value.chain[0].args?.[0])
      if (url?.startsWith('sqlite:///')) engines.set(d.symbolId,url.slice('sqlite:///'.length))
    }
    if (is(value,'sessionmaker') && is(value.chain[0].kwargs?.bind ?? value.chain[0].args?.[0],'create_engine'))
      sessions.add(d.symbolId)
    const defined = is(value,'Table')
    if (defined || d.attributes?.__tablename__ && d.bases?.some(b => bases.has(b.target) || classBase(b,'sqlalchemy','DeclarativeBase'))) {
      const table = literal(defined ? value.chain[0].args?.[0] : d.attributes?.__tablename__)
      if (table) relations.set(d.symbolId,table)
      out.resource(d,table)
    }
  }
  for (const a of calls(input.anchors)) {
    const verb = method(a)
    const bound = sessions.has(a.target) || engines.has(a.target) ||
      is(a,'Session') && (engines.has(a.chain[0].args?.[0]?.target) || is(a.chain[0].args?.[0],'create_engine')) ||
      is(a,'create_engine') || is(a,'sessionmaker')
    if (bound && ['execute','scalar','scalars','exec_driver_sql'].includes(verb)) {
      const statement = a.chain.at(-1).args[0]
      const operation = statement?.chain?.[0], name = operation?.name
      if (!established(statement,'sqlalchemy') || !['select','update','delete','insert'].includes(name)) {
        out.uncertain(a,'dynamic-query','SQL expression cannot be bound to a model')
        continue
      }
      const target = operation.args?.[0]?.target
      out.use(a,relations.get(target),name === 'select' ? 'read':'write',name)
    } else if (bound || established(a,'sqlalchemy') && ['Table','Column','MetaData','select','update','delete','insert',
      'create_engine','sessionmaker','Session','mapped_column','String','Integer'].includes(a.chain?.[0]?.name)) out.consume(a)
  }
})

function abiType(v) {
  if (!established(v,'ctypes')) return
  return ({ c_int:'i32',c_int32:'i32',c_uint:'u32',c_uint32:'u32',c_double:'f64',c_float:'f32',
    c_long:'i64',c_int64:'i64',c_int16:'i16',c_int8:'i8',c_uint8:'u8' })[method(v) ?? v.imported]
}
export const ctypes = framework('fw-py-ctypes',python,({anchors},out) => {
  const attrs = new Map()
  for (const a of anchors) if (a.kind === 'decl-anchor' && a.name?.includes('.'))
    attrs.set(a.name,attrs.has(a.name) ? null : a.value)
  for (const a of anchors) {
    if (established(a,'ctypes') && method(a) === 'in_dll') {
      const [type,op,request] = a.chain
      const arg = request?.args?.[0]
      const size = literal(op?.args?.[0])
      const library = established(arg,'ctypes') && method(arg) === 'CDLL' && literal(arg.chain[0].args?.[0])
      const name = literal(request?.args?.[1])
      const base = abiType({...a,chain:[type]})
      if (a.chain.length !== 3 || op.name !== '*' || !Number.isSafeInteger(size) || size < 1 || !base ||
          typeof library !== 'string' || typeof name !== 'string')
        out.uncertain(a,'ambiguous-link','Foreign data requires an explicit type, library and name',{kind:'access'})
      else if (a.kind === 'access-anchor')
        out.foreign(a,name,'[' + base + ';' + size + ']',a.effect,library.replace(/^\.\//,''))
      else out.consume(a)
      continue
    }
    if (a.kind !== 'call-anchor') continue
    if (!established(a,'ctypes') || a.chain[0]?.name !== 'CDLL') continue
    const lib = literal(a.chain[0].args?.[0])?.replace(/^\.\//,'')
    if (a.chain.length === 1) { out.consume(a); continue }
    const args = attrs.get(a.alias + '.argtypes')?.items?.map(abiType)
    const result = abiType(attrs.get(a.alias + '.restype'))
    if (lib && result && args?.every(Boolean) && a.chain.length === 2 && args.length === a.chain[1].args?.length)
      out.foreign(a,method(a),result + '(' + args.join(',') + ')','call',lib)
    else out.uncertain(a,'ambiguous-link','Foreign call requires an explicit function prototype',{kind:'call',effectBound:'may-call'})
  }
},{imports:['ctypes']})
