import { calls, declarations, framework, literal, method } from './lift.mjs'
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
function managerOf(model,classes,values,mutated) {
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
    if (!paths.every(path=>path.every(check))) return false
    visiting.delete(id)
    proven.add(id)
    return true
  }
  if (check(name)) return proven
}

function queryEffect(a,profile,returns,via) {
  const unknown = reason => a.evaluation ? undefined : {kind:'uncertain',reason}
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
      if (!proof) return unknown('unmodeled-method')
      for (const id of proof) via.add(id)
      continue
    }
    if ((i===1 && manager?.members.includes(verb)) || queryset?.members.includes(verb))
      return unknown('overridden-method')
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
  const receivers = new Set(anchors.filter(a=>a.chain?.[0]?.name==='objects').map(a=>a.target))
  if (!receivers.size) return []
  const direct = new Set([...anchors,...imported].map(a=>a.file))
  const requested = new Set()
  for (const d of declarations({anchors,imported})) {
    if (!receivers.has(d.symbolId) || !d.bases?.some(modelBase)) continue
    const value = d.attributes.objects
    const arg = value?.chain?.find(s=>s.name==='from_queryset')?.args?.[0]
    for (const file of [value?.targetFile,arg?.targetFile])
      if (file && !direct.has(file)) requested.add(file)
  }
  return [...requested]
}

function inspectDjango(input) {
  const decls = declarations(input)
  const classes = new Map(decls.filter(d=>d.bases).map(d=>[d.symbolId,d]))
  const values = new Map(decls.filter(d=>d.moduleBinding).map(d=>[d.symbolId,d.value]))
  const returns = new Map(decls.filter(d=>d.receiverReturns).map(d=>[d.symbolId,d.receiverReturns]))
  const mutated = new Set(decls.flatMap(d=>d.mutates ?? []))
  const models = new Map(), decisions = []
  for (const d of classes.values()) if (d.bases.some(modelBase))
    models.set(d.symbolId,{model:d,profile:managerOf(d,classes,values,mutated)})
  for (const a of input.anchors) {
    if (a.kind!=='call-anchor' && !a.evaluation || a.chain?.[0]?.name!=='objects') continue
    const origin = models.get(a.target)
    if (!origin) continue
    const via = new Set()
    let verdict = queryEffect(a,origin.profile,returns,via)
    if (!verdict) continue
    if (a.receiverBindings?.some(key=>mutated.has(key))) verdict = {kind:'uncertain',reason:'modified-receiver'}
    decisions.push({anchorId:a.id,site:siteOf(a),memberSite:siteOf(a.memberSite ?? a),
      enclosing:a.from,target:a.target,method:a.evaluation ?? method(a),expression:a.expression,
      chain:a.chain.map(step=>step.name),manager:origin.profile?.source ?? null,
      ...(via.size && {receiverMethods:[...via]}),...verdict})
  }
  return {models,decisions}
}

// Replay the same decisions on language anchors, including lazy builders
// that do not emit a database operation. Sites identify both the expression
// that a reviewer sees and the precise member token used for the access.
export const djangoDecisions = input => inspectDjango(input).decisions
export const django = framework('fw-django-orm',python,(input,out) => {
  const {models,decisions} = inspectDjango(input)
  for (const {model} of models.values()) out.resource(model,model.name)
  const byId = new Map(input.anchors.map(a=>[a.id,a]))
  for (const row of decisions) {
    const a = byId.get(row.anchorId)
    if (row.kind==='lazy' || row.kind==='local') out.consume(a)
    else if (row.kind==='uncertain') {
      const summary = row.reason==='unmodeled-method' ? 'Unmodeled query set method' : 'Unverified Django query: '+row.reason
      out.uncertain(a,'framework-lifecycle',summary,{targetSymbol:row.target})
    }
    else out.use({...a,...row.memberSite},models.get(row.target).model.name,row.kind,row.method)
  }
  for (const a of calls(input.anchors))
    if (established(a,'django') && ['F','Q','Value','Count','Sum','Avg'].includes(method(a))) out.consume(a)
})
django.declarationDependencies = djangoDependencies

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
