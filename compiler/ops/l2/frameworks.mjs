import { eachBuild } from '../../core/stage.mjs'
import { addFacts, invalid, normalize, issue } from '../../core/facts.mjs'
import { coordinates } from '../../core/coordinates.mjs'
import { layerCache, readPlugin } from '../../core/cache.mjs'
import { digest, hash } from '../../core/util.mjs'

// Dynamic argument excerpts are for display. Built-ins and pure anchor
// rules inspect the argument kind and literal value, never that excerpt.
function anchorSha(shape) {
  return hash(JSON.stringify(shape,function(key,value) {
    if (key==='expr' && this.kind==='dynamic' && typeof value==='string') return undefined
    return value
  }))
}

function matches({ languages, imports, annotations }, lang, anchors) {
  if (languages && !languages.includes(lang)) return false
  if (!imports && !annotations) return true
  return anchors.some(a => imports?.some(pkg => a.module === pkg || a.module?.startsWith(pkg + '.') ||
    a.module?.startsWith(pkg + '/')) || annotations?.some(name => a.annotations?.includes(name)))
}
export const lift = eachBuild('l2.liftFrameworks', async (build,work,{store}) => {
  const cache = layerCache(store,'framework_facts',build,work.full)
  const { facts, symbols, variant } = build
  build.chunks = []
  // The reverse index covers imported declarations, including producers
  // deleted since the previous build. A clean LOW query has no input left
  // to verify. All other queries compare their actual normalized inputs.
  const low = build.stats.durability.highest==='LOW'
  const changed = [...build.stats.parsed,...work.diff.removed]
  const dirty = new Set(changed)
  if (low && changed.length) for (const file of store.affected(variant,'framework_facts','declarations',changed))
    dirty.add(file)
  build.stats.skippedFrameworkChecks = 0
  for (const info of facts.files) {
    const file = info.file
    if (!info.language) continue
    const { ir, plugin:language } = build.language.get(file)
    const consumed = new Set(), ids = new Set(ir.anchors.map(a => a.id))
    // Only the imported declarations are in the framework input. Their
    // structural changes therefore invalidate the right consumers as well.
    const imported = ir.imports?.flatMap(dep =>
      build.language.get(dep.target)?.ir.anchors.filter(a => a.kind === 'decl-anchor') ?? []) ?? []
    const unchanged = low && !dirty.has(file)
    const all = [...ir.anchors,...imported]
    let relative, absolute
    function logicalSites() {
      if (!relative) {
        const sites = coordinates()
        const anchors = ir.anchors.map(sites.anchor), declarations = imported.map(sites.anchor)
        relative = {sites,params:{file,language,anchors:ir.anchors,imported},
          sha:anchorSha([language,anchors,declarations])}
      }
      return relative
    }
    for (const plugin of work.catalog.frameworks) {
      if (!matches(plugin.manifest,language,all)) continue
      const { id } = plugin
      const q = cache.query(id,file)
      let output
      if (unchanged && q.previous) {
        output = q.get(true)
        build.stats.skippedFrameworkChecks++
        if (plugin.relative && Object.values(output).some(rows=>rows.length))
          output = logicalSites().sites.materialize(output)
        q.keep()
      } else {
        const options = readPlugin(q,plugin,build)
        const input = plugin.relative ? logicalSites() : (absolute ??= {
          params:{file,language,ir,anchors:ir.anchors,imported},sha:digest([language,ir,imported])
        })
        const params = q.read('anchors',file,input.params,'LOW',input.sha)
        for (const dep of ir.imports ?? []) q.observe('declarations',dep.target)
        const source = plugin.sourceInput ? q.read('source',file,work.sources[file],'LOW',work.hashes[file]) : undefined
        output = q.get()
        if (output) {
          q.keep()
          if (input.sites) output = input.sites.materialize(output)
        } else {
          output = await plugin.invoke('lift',structuredClone({...params,options,...(plugin.sourceInput && {source})}))
          q.put(input.sites ? input.sites.template(output) : output)
          build.stats.lifted.push({file,plugin:id})
        }
      }
      const raw = normalize(plugin,output,work.index,symbols,variant)
      for (const key of raw.consumedAnchorIds) invalid(ids.has(key),id + ': unknown anchor ' + key)
      if (raw.consumedAnchorIds.length || raw.resources?.length || raw.operations?.length) info.frameworks.push(id)
      for (const key of raw.consumedAnchorIds) consumed.add(key)
      addFacts(facts,raw,id)
      build.chunks.push(raw)
    }
    // Only language-level fallback consumers are displaced by a framework.
    // The framework can use the same anchor for its own link request.
    build.chunks.push({providers:ir.providers,consumers:ir.consumers?.filter(c=>!consumed.has(c.anchorId))})
    const pending = ir.anchors.filter(a => !consumed.has(a.id) && a.boundary)
    if (pending.length) {
      const fallback = {id:'unmodeled',manifest:{kind:'framework'}}
      const uncertainties = pending.map(a => issue(a.boundary.kind ?? 'unmodeled-boundary',a,
        a.boundary.summary ?? 'No enabled framework proves this external operation',
        { ...a.boundary, expression:a.expression }))
      addFacts(facts,normalize(fallback,{consumedAnchorIds:[],uncertainties},work.index,symbols,variant),fallback.id)
    }
  }
  cache.finish()
})
