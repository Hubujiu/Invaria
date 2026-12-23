import { eachBuild } from '../../core/stage.mjs'
import { enrich } from '../../core/hints.mjs'
import { coordinates } from '../../core/coordinates.mjs'
import { layerCache, readPlugin } from '../../core/cache.mjs'
import { addFacts, linkIssue, normalize, sealFacts, invalid } from '../../core/facts.mjs'
import { bySite, group, unique } from '../../core/util.mjs'
import { deferredBodies } from '../../core/value-flow.mjs'
import { builtin } from '../../plugins/builtin/index.mjs'

const bindResources = new Map(builtin.filter(p=>p.bindResources).map(p=>[p.manifest.id,p.bindResources]))

function invertedIndex(chunks) {
  const index = new Map()
  for (const chunk of chunks) for (const role of ['providers','consumers']) {
    for (const row of chunk[role] ?? []) {
      if (!index.has(row.key)) index.set(row.key,{providers:[],consumers:[]})
      index.get(row.key)[role].push(row)
    }
  }
  return index
}

// Propagate declared names, not file contents. Explicit names shadow stars,
// cycles terminate, and two distinct origins remain ambiguous at the use site.
function forwardExports(facts, index, symbols) {
  if (!facts.reexports.length) return
  const aliases = group(facts.reexports,r=>r.target)
  const explicit = new Set(facts.reexports.filter(r=>r.imported!=='*').map(r=>r.file+'#'+r.name))
  const queue = Object.entries(facts.exports)
  const origins = new Map()
  for (const [key,id] of queue) {
    const [target,imported] = key.split('#')
    for (const rule of aliases.get(target) ?? []) {
      const star = rule.imported==='*'
      if (!star && rule.imported!==imported || star && rule.exclude?.includes(imported)) continue
      const dest = rule.file+'#'+(star?imported:rule.name)
      if (Object.hasOwn(facts.exports,dest) || star && explicit.has(dest)) continue
      if (!origins.has(dest)) origins.set(dest,new Set())
      const ids = origins.get(dest)
      if (ids.has(id)) continue
      ids.add(id)
      queue.push([dest,id])
    }
  }
  for (const [name,ids] of origins) {
    const key = 'source:'+name, entry = index.get(key)
    if (ids.size===1) facts.exports[name] = ids.values().next().value
    if (entry) for (const id of ids) entry.providers.push({...symbols.get(id),key})
  }
}

export const link = eachBuild('l2.linkDomains', async (build,work,{store}) => {
  const { symbols, variant, facts, chunks } = build
  const cache = layerCache(store,'linked_facts',build,work.full)
  const index = invertedIndex(chunks)
  forwardExports(facts,index,symbols)
  // Resolve resources against the complete set of declarations and forwarded
  // names. Built-ins operate on copied facts, never per-file cache rows.
  const bodies = deferredBodies(build.language)
  for (const plugin of work.catalog.frameworks) if (plugin.builtin) bindResources.get(plugin.id)?.(facts,work.roots,bodies)
  for (const key of unique(index.keys())) {
    const { providers, consumers } = index.get(key)
    if (!consumers.length) continue
    const domain = key.split(':',1)[0]
    const plugins = work.catalog.linkers.filter(p => !p.manifest.domains || p.manifest.domains.includes(domain))
    providers.sort(bySite)
    consumers.sort(bySite)
    if (!plugins.length) {
      const fallback = { id:'unmodeled',manifest:{kind:'linker'} }
      const uncertainties = consumers.map(c => linkIssue(c,providers,'No linker for '+key,'unmodeled-boundary',symbols))
      addFacts(facts,normalize(fallback,{uncertainties},work.index,symbols,variant),fallback.id)
    }
    for (const plugin of plugins) {
      const { id } = plugin
      const q = cache.query(id,key)
      const options = readPlugin(q,plugin,build)
      const sites = plugin.builtin && coordinates()
      q.read('providers',key,sites ? providers.map(sites.site) : providers)
      q.read('consumers',key,sites ? consumers.map(sites.site) : consumers)
      let raw = q.get()
      if (raw) {
        q.keep()
        if (sites) raw = sites.materialize(raw)
      }
      else {
        raw = await plugin.invoke('link',structuredClone({key,dirtyLinkKeys:[key],providers,consumers,options}))
        q.put(sites ? sites.template(raw) : raw,{index:[
          ...providers.map(p => ['provider',p.file]), ...consumers.map(c => ['consumer',c.file])
        ]})
        build.stats.linked.push({plugin:id,key})
      }
      const output = normalize(plugin,raw,work.index,symbols,variant)
      const origins = new Set(consumers.map(c=>c.from))
      for (const row of [...(output.calls ?? []),...(output.accesses ?? [])])
        invalid(origins.has(row.from) && row.from.startsWith(row.file+'#'),id + ' — edge has no consumer')
      addFacts(facts,output,id)
    }
  }
  await enrich(build,work,cache)
  cache.finish()
  build.facts = sealFacts(facts,build.language)
  // Preserve only lexical inputs needed to fingerprint reviewed symbols.
  // Keep them separate from static facts, including in read-only PR builds.
  if (work.bindingsText!=null) build.lexical = new Map([...build.language].map(([file,{ir}])=>
    [file,ir.syntax?.dependencies]))
  delete build.chunks
  delete build.language
  delete build.symbols
})
