import { eachBuild } from '../../core/stage.mjs'
import { layerCache } from '../../core/cache.mjs'
import { addFacts, linkIssue, normalize, sealFacts, invalid } from '../../core/facts.mjs'
import { bySite, digest, group, unique } from '../../core/util.mjs'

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
      const options = build.options.get(id)
      const inputSha = digest([plugin.stamp,options,providers,consumers])
      let output = cache.get(id,key,inputSha)
      if (output) {
        cache.keep(id,key)
        if (output.uncertainties?.length) output = normalize(plugin,output,work.index,symbols,variant)
      }
      else {
        const raw = await plugin.invoke('link',structuredClone({ key,dirtyLinkKeys:[key],providers,consumers,options }))
        output = normalize(plugin,raw,work.index,symbols,variant)
        for (const row of [...(output.calls ?? []),...(output.accesses ?? [])])
          invalid(consumers.some(c => row.file === c.file && row.from === c.from),id + ' — edge has no consumer')
        cache.put(id,key,inputSha,output,{index:[
          ...providers.map(p => ['provider',p.file]), ...consumers.map(c => ['consumer',c.file])
        ]})
        build.stats.linked.push({plugin:id,key})
      }
      addFacts(facts,output,id)
    }
  }
  cache.finish()
  build.facts = sealFacts(facts)
  delete build.chunks
  delete build.language
  delete build.symbols
})
