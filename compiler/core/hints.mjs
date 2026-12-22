import { invalid } from './facts.mjs'
import { readPlugin } from './cache.mjs'
import { group, unique, siteOf } from './util.mjs'
import { SymbolHints,validate } from './schema.mjs'

const position = site=>[site.file,site.line,site.column].join(':')
// Providers only supply review evidence. A definition of an identifier is
// not proof that the containing call executes or has any particular effect.
export async function enrich(build,work,cache) {
  const {facts} = build
  if (!work.catalog.providers.length) return
  const declarations = group(facts.symbols.filter(s=>['function','state'].includes(s.kind)),s=>s.file+':'+s.line)
  facts.symbolProviders = []
  build.stats.symbolQueries = []
  for (const plugin of work.catalog.providers) {
    const selected = new Set(facts.files.filter(f=>f.language && plugin.manifest.languages.includes(f.language)).map(f=>f.file))
    const targets = group(facts.uncertainties.filter(u=>selected.has(u.site.file) &&
      !u.evidence.candidateSetClosed && u.subject.kind!=='range'),u=>position(u.site))
    const q = cache.query(plugin.id,'symbols')
    const options = readPlugin(q,plugin,build)
    const files = Object.fromEntries([...selected].map(file=>[file,
      q.read('source',file,work.sources[file],'LOW',work.hashes[file])]))
    const points = q.read('points','uncertainties',[...targets.values()].map(rows=>siteOf(rows[0].site)))
    // An index is an immutable input identified by its bytes. A live server
    // may learn new information without a code edit, so always ask it again.
    let result = plugin.manifest.provider==='scip' ? q.get() : undefined
    if (result) q.keep()
    else {
      result = await plugin.invoke('symbols',{files,points,options})
      validate(SymbolHints,result,plugin.id,'PLUGIN_CONTRACT')
      q.put(result,{index:[]})
      build.stats.symbolQueries.push(plugin.id)
    }
    invalid((result.skipped ?? []).every(file=>selected.has(file)),'Skipped symbol input outside the request')
    const pending = new Map()
    for (const {site,definition:d} of result.hints) {
      const key = position(site)
      invalid(targets.has(key) && selected.has(d.file),'Symbol hint outside the request')
      const {begin,stop} = work.index.check(d).span(d.line)
      const line = files[d.file].slice(begin,stop)
      const matches = (declarations.get(d.file+':'+d.line) ?? []).filter(s=>{
        if (s.column===d.column) return true
        const name = s.name.split('.').at(-1)
        return s.column<d.column && line.startsWith(name,d.column-1) &&
          !/[\p{L}\p{N}_$]/u.test(line[d.column-2] ?? '') && !/[\p{L}\p{N}_$]/u.test(line[d.column-1+name.length] ?? '')
      })
      if (matches.length!==1) continue
      if (!pending.has(key)) pending.set(key,[])
      pending.get(key).push(matches[0].id)
    }
    let count = 0
    for (const [key,ids] of pending) {
      const symbols = unique(ids)
      for (const u of targets.get(key)) {
        u.evidence.symbolHints ??= []
        for (const id of symbols) u.evidence.symbolHints.push({provider:plugin.id,symbolId:id})
        count+=symbols.length
      }
    }
    facts.symbolProviders.push({id:plugin.id,points:points.length,hints:count,skipped:unique(result.skipped ?? [])})
  }
}
