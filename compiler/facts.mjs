// L2 registry. Front ends receive only their files, never the architecture policy.
// New adapters are registered in the trusted compiler, not loaded from the target.
import { ecmascript } from './adapters/ecmascript.mjs'
import { python, java, go, sql, additional } from './adapters/native.mjs'
import { linkABI } from './abi.mjs'
import { linkSQLite } from './sqlite.mjs'
import { compare, hash, lineIndex } from './snapshot.mjs'
import { analysisOptions, builds } from './analysis.mjs'
import { analyzeGroup } from './layout.mjs'

const lists = ['symbols', 'imports', 'calls', 'accesses', 'problems']
const proofFields=new Set(['kind','detail','occurrence','origin','spelling','contract','candidates'])
const databaseName=value=>typeof value==='string' && /^(?:[\w-]+\.(db|sqlite|sqlite3)|:memory:)$/.test(value)
const position = (a,b) => compare(a.file,b.file) || a.line-b.line || a.column-b.column ||
  (a.proof?.occurrence??1)-(b.proof?.occurrence??1) ||
  compare(JSON.stringify(a), JSON.stringify(b))

function validate(front, input, graph) {
  const check = (ok, why) => { if (!ok) throw Error(front.id + ': invalid source facts — ' + why) }
  const files = Object.keys(input).sort()
  check(graph && typeof graph.engine === 'string' && graph.engine, 'missing engine')
  check(Array.isArray(graph.files) && JSON.stringify([...graph.files].sort()) === JSON.stringify(files),
    'source coverage differs from input')
  check(graph.exports && !Array.isArray(graph.exports) && typeof graph.exports === 'object', 'missing exports')
  const locations = new Map(files.map(f => [f, lineIndex(input[f])]))
  const requests = graph.requires ?? []
  const providers = graph.provides ?? []
  check(Array.isArray(requests) && Array.isArray(providers), 'invalid ABI index')
  function validPosition(x,key) {
    const lines = locations.get(x?.file)
    const end = x?.end ?? x?.line
    const row=lines && Number.isInteger(x.line) && x.line>0 && Number.isInteger(end) &&
      end>=x.line && end<=lines.count && lines.span(x.line)
    if(!row || !Number.isInteger(x.column) || x.column<1 || x.column>row.stop-row.begin+1)
      check(false,'invalid ' + key + ' position ' + JSON.stringify(x))
  }
  for (const key of [...lists, ...['requires','references','queries','tables','skipped'].filter(k=>graph[k]!==undefined)]) {
    check(Array.isArray(graph[key]), 'missing ' + key)
    for (const x of graph[key]) {
      validPosition(x,key)
      if(key==='skipped')check(locations.has(x.unit) && Number.isInteger(x.end) &&
        (x.reason===undefined || x.reason==='rust-cfg' && x.unit===x.file),'invalid skipped range')
      if(x.database!==undefined)check(databaseName(x.database),'invalid database name')
      if(x.proof!==undefined) {
        const p=x.proof
        check(p && Object.keys(p).every(k=>proofFields.has(k)) &&
          typeof p.kind==='string' && /^[a-z][a-z-]{0,31}$/.test(p.kind) &&
          typeof p.detail==='string' && p.detail.length && p.detail.length<=4096 &&
          (p.occurrence===undefined || Number.isSafeInteger(p.occurrence) && p.occurrence>0),'invalid proof')
        for(const field of ['origin','spelling','contract'])if(p[field]!==undefined)validPosition(p[field],'proof '+field)
        if(p.contract)check(typeof p.contract.name==='string' && p.contract.name.length && p.contract.name.length<=4096,
          'invalid callback contract')
        if(p.candidates!==undefined) {
          check(key==='problems' && Array.isArray(p.candidates) && p.candidates.length>=2 &&
            p.candidates.length<=16,'invalid alternative targets')
          const positions=new Set()
          for(const site of p.candidates) {
            validPosition(site,'candidate')
            const id=site.file+':'+site.line+':'+site.column
            check(Object.keys(site).every(k=>['name','file','line','column','end'].includes(k)) &&
              typeof site.name==='string' && site.name && site.name.length<=4096 && !positions.has(id),
              'invalid candidate')
            positions.add(id)
          }
        }
      }
    }
  }
  const symbols = new Map()
  for (const s of graph.symbols) {
    check(typeof s.id === 'string' && s.id.startsWith(s.file + '#') && !symbols.has(s.id) &&
      s.id !== s.file + '#<module>' && typeof s.name === 'string' && s.name.length &&
      (s.doc === undefined || typeof s.doc === 'string') && ['function','state','value'].includes(s.kind) &&
      ((s.signature===undefined && s.signatureKind===undefined) ||
        (s.kind==='function' && ['typed','syntax'].includes(s.signatureKind) &&
          typeof s.signature==='string' && s.signature.length>0)) &&
      Number.isInteger(s.end), 'invalid or duplicate symbol ' + s.id)
    symbols.set(s.id,s)
  }
  for (const [key,id] of Object.entries(graph.exports)) {
    const [file, name, extra] = key.split('#')
    check(locations.has(file) && name && extra === undefined && symbols.has(id), 'invalid export ' + key)
  }
  for (const dep of graph.imports)
    check(locations.has(dep.target) && (dep.typeOnly===undefined || dep.typeOnly===true) &&
      Array.isArray(dep.names) && dep.names.length &&
      dep.names.every(k => typeof k === 'string' && k), 'invalid import')
  for (const x of [...graph.calls, ...graph.accesses, ...requests, ...(graph.references??[]),...(graph.queries??[]),...(graph.tables??[])])
    check(x.from === x.file + '#<module>' || (symbols.get(x.from)?.kind === 'function' &&
      symbols.get(x.from).file === x.file), 'invalid caller ' + x.from)
  for (const c of graph.calls)
    check(symbols.get(c.to)?.kind === 'function' && c.kind === undefined, 'unresolved or invalid call ' + c.to)
  for (const r of graph.references??[])
    check(symbols.get(r.to)?.kind === 'function' && ['static-const','callback'].includes(r.context) &&
      typeof r.container==='string' && r.container, 'invalid function address')
  for (const a of graph.accesses)
    check(symbols.get(a.binding)?.kind === 'state' && ['read','write','unknown'].includes(a.kind) &&
      typeof a.method === 'string' && a.method.length, 'invalid access ' + a.binding)
  for (const d of graph.problems) check(typeof d.message === 'string' && d.message, 'empty diagnostic')
  for (const q of graph.queries??[]) check(q.unbound===true ?
    q.database===undefined && q.sql===undefined && q.templateParameters===undefined &&
    (q.hint===undefined || (['statement','relation','member'].includes(q.hint?.form) &&
      (q.hint.partial===undefined || q.hint.partial===true) &&
      typeof q.hint.name==='string' && q.hint.name.length<=128 && typeof q.hint.value==='string')) :
    q.unbound===undefined && q.hint===undefined && typeof q.sql==='string' &&
    (q.templateParameters===undefined || (!q.multi && Number.isInteger(q.templateParameters) &&
      q.templateParameters>=0 && q.templateParameters<=256)) &&
    typeof q.multi==='boolean' && databaseName(q.database),
    'invalid query declaration')
  for (const t of graph.tables??[]) check(typeof t.table==='string' && t.table &&
    ['write','read'].includes(t.kind) && typeof t.method==='string' && t.method,'invalid table operation')
  const abi = row => row?.abi === 'C' && typeof row.name === 'string' && row.name &&
    (row.platform===undefined || typeof row.platform==='string' && /^[a-zA-Z0-9_.-]{1,96}$/.test(row.platform)) &&
    (row.signature === null || (typeof row.signature === 'string' && row.signature))
  for (const p of providers)
    check(abi(p) && ['function','state'].includes(symbols.get(p.id)?.kind), 'invalid ABI provider')
  for (const r of requests)
    check(abi(r) && Number.isInteger(r.end) && (r.kind === 'call' ||
      (['read','write','unknown'].includes(r.kind) && typeof r.method === 'string' && r.method)), 'invalid ABI request')
}

export function createEngine(fronts, { reuse = false, onGroup } = {}) {
  // A review owns this cache. Do not load disk facts supplied by a branch.
  // The unit of invalidation is a complete front end (imports and aliases
  // may span the group). Foreign declarations are always linked afresh.
  const previous = new Map()
  const byExtension = new Map()
  const ids = new Set()
  for (const front of fronts) {
    if (typeof front.id !== 'string' || !front.id || ids.has(front.id)) throw Error('Duplicate or missing adapter id')
    if (typeof front.extract !== 'function' || !Array.isArray(front.extensions) || !front.extensions.length)
      throw Error('Invalid adapter ' + front.id)
    ids.add(front.id)
    for (const ext of front.extensions) {
      if (!/^\.[a-z0-9]+$/.test(ext)) throw Error('Invalid source extension ' + ext)
      if (byExtension.has(ext)) throw Error('Ambiguous adapter for ' + ext)
      byExtension.set(ext, front)
    }
  }
  return function extract(sources, profile, roots) {
    const configs = builds(analysisOptions(profile, roots))
    const groups = new Map()
    for (const file of Object.keys(sources).sort()) {
      const front = byExtension.get(file.slice(file.lastIndexOf('.')))
      if (!front) throw Error('No trusted source adapter for ' + file)
      if (!groups.has(front.id)) groups.set(front.id, { front, files: {} })
      groups.get(front.id).files[file] = sources[file]
    }
    if (!groups.size) throw Error('No source files')
    const cache=reuse?previous:new Map()
    const [first,...rest]=configs
    const result=analyze(groups,first,cache,roots,sources)
    if(rest.length) {
      result.variants=rest.map(config=>({id:config.id,facts:analyze(groups,config,cache,roots,sources)}))
      result.engine+=' @matrix-'+hash(profile).slice(0,16)
    }
    return result
  }

  function analyze(groups,{id:variant,options},cache,roots,sources) {
    const facts = { schema: 1, adapters: [], exports: {}, symbols: [], calls: [], imports: [], accesses: [], problems: [] }
    const providers = [], requests = [], queries=[], tables=[]
    for (const id of [...groups.keys()].sort()) {
      const {front, files} = groups.get(id)
      const config = options[id], key = JSON.stringify([config,roots])
      const cacheKey=id+'#'+hash(key)
      const prior = cache.get(cacheKey)
      const hit = !!prior && key===prior.key && Object.keys(files).length === prior.graph.files.length &&
        Object.keys(files).every(f=>files[f] === prior.files[f])
      const graph = hit ? structuredClone(prior.graph) : analyzeGroup(front,files,config,roots)
      validate(front, files, graph)
      if ((reuse || variant) && !hit) cache.set(cacheKey,{files, key, graph:structuredClone(graph)})
      onGroup?.({id, reused:hit, files:Object.keys(files).length,...(variant?{variant}:{})})
      for (const p of graph.provides ?? []) providers.push(p)
      for (const r of graph.requires ?? []) requests.push(r)
      for (const q of graph.queries ?? []) queries.push(q)
      for (const t of graph.tables ?? []) tables.push(t)
      facts.adapters.push({ id, engine: graph.engine+(config?'@profile-'+hash(key).slice(0,16):''), files: Object.keys(files) })
      Object.assign(facts.exports, graph.exports)
      for (const key of lists) for (const row of graph[key]) facts[key].push(row)
      for (const r of graph.references??[]) (facts.references??=[]).push(r)
      for (const r of graph.skipped??[]) (facts.skipped??=[]).push(r)
    }
    facts.engine = facts.adapters.map(a=>a.engine).join(' + ')
    if (providers.length || requests.length || queries.length || tables.length ||
        facts.symbols.some(s=>['sqlite-table','sqlalchemy-table','sqlalchemy-model'].includes(s.storage))) {
      linkABI(facts, providers, requests)
      linkSQLite(facts,tables,queries)
      validate({id:'link'}, sources, { ...facts, files:Object.keys(sources) })
    }
    facts.exports = Object.fromEntries(Object.keys(facts.exports).sort().map(key=>[key,facts.exports[key]]))
    for (const key of lists) facts[key].sort(position)
    facts.references?.sort(position)
    facts.skipped?.sort(position)
    return facts
  }
}

const registry = [ecmascript, python, java, go, ...additional,sql]
export const extract = createEngine(registry)
export const reviewExtractor = onGroup=>createEngine(registry,{reuse:true,onGroup})
export const adapters = registry.map(({id,languages,extensions,resolver})=>({
  id, languages:languages ?? [id[0].toUpperCase()+id.slice(1)], extensions:[...extensions], resolver
}))
