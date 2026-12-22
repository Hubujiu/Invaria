import { calls, declarations, framework, literal, method } from './lift.mjs'

const python = ['lang-python']
const established = (expr,module) => expr?.module === module && !expr.targetFile
const classBase = (b,module,type) => established(b,module) && (method(b) ?? b.imported?.split('.').at(-1)) === type

export const django = framework('fw-django-orm',python,(input,out) => {
  const models = new Map()
  for (const d of declarations(input)) if (d.bases?.some(b => classBase(b,'django','Model'))) {
    models.set(d.symbolId,d.name)
    out.resource(d,d.name)
  }
  for (const a of calls(input.anchors)) {
    if (established(a,'django') && ['F','Q','Value','Count','Sum','Avg'].includes(method(a))) { out.consume(a); continue }
    if (!models.has(a.target) || a.chain[0]?.name !== 'objects') continue
    const verb = method(a)
    const writes = ['create','bulk_create','update','delete','get_or_create','update_or_create','bulk_update']
    const reads = ['get','count','first','last','exists','aggregate','in_bulk']
    if ([...writes,...reads].includes(verb)) out.use({...a,...a.memberSite},models.get(a.target),writes.includes(verb) ? 'write':'read',verb)
    else if (['all','filter','exclude','order_by','values','values_list','annotate','only'].includes(verb)) out.consume(a)
    else out.uncertain(a,'framework-lifecycle','Unmodeled query set method',{targetSymbol:a.target})
  }
})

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
