import { eachBuild } from '../../core/stage.mjs'
import { addFacts, invalid, normalize, issue } from '../../core/facts.mjs'
import { layerCache } from '../../core/cache.mjs'
import { digest } from '../../core/util.mjs'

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
  for (const info of facts.files) {
    const file = info.file
    if (!info.language) continue
    const { ir, plugin:language } = build.language.get(file)
    const consumed = new Set(), ids = new Set(ir.anchors.map(a => a.id))
    // Only the imported declarations are in the framework input. Their
    // structural changes therefore invalidate the right consumers as well.
    const imported = ir.imports?.flatMap(dep =>
      build.language.get(dep.target)?.ir.anchors.filter(a => a.kind === 'decl-anchor') ?? []) ?? []
    let hash
    for (const plugin of work.catalog.frameworks) {
      if (!matches(plugin.manifest,language,[...ir.anchors,...imported])) continue
      const { id } = plugin
      const options = build.options.get(id)
      hash ??= digest([ir,imported])
      const inputSha = digest([plugin.stamp,hash,options])
      let raw = cache.get(id,file,inputSha)
      if (raw) {
        cache.keep(id,file)
        // An unchanged anchor can sit inside a function whose body changed.
        if (raw.uncertainties?.length) raw = normalize(plugin,raw,work.index,symbols,variant)
      }
      else {
        const output = await plugin.invoke('lift',{
          file, language, ir:structuredClone(ir), anchors:structuredClone(ir.anchors),
          imported:structuredClone(imported), options
        })
        raw = normalize(plugin,output,work.index,symbols,variant)
        for (const key of raw.consumedAnchorIds) invalid(ids.has(key),id + ': unknown anchor ' + key)
        cache.put(id,file,inputSha,raw)
        build.stats.lifted.push({file,plugin:id})
      }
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
