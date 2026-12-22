import { eachBuild } from '../../core/stage.mjs'
import { addFacts, invalid, normalize, issue } from '../../core/facts.mjs'
import { coordinates } from '../../core/coordinates.mjs'
import { layerCache, readPlugin } from '../../core/cache.mjs'
import { digest, hash } from '../../core/util.mjs'
import { builtin } from '../../plugins/builtin/index.mjs'

// A built-in can request one more hop of parsed declarations. No file IO,
// recursive expansion or language-specific import rules live in this stage.
const dependencies = new Map(builtin.filter(p=>p.declarationDependencies)
  .map(p=>[p.manifest.id,p.declarationDependencies]))
const supplemental = new Map(builtin.filter(p=>p.indexDeclarations).map(p=>[p.manifest.id,p.indexDeclarations]))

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
  // Some declarations can change a receiver without an import back to
  // their writer. Index the snapshot once and read only matching anchors.
  const indexes = new Map()
  for (const plugin of work.catalog.frameworks) {
    const index = plugin.builtin && supplemental.get(plugin.id)
    if (index) indexes.set(plugin.id,index(facts))
  }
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
    const declarations = target => build.language.get(target)?.ir.anchors.filter(a=>a.kind==='decl-anchor') ?? []
    const imported = ir.imports?.flatMap(dep=>declarations(dep.target)) ?? []
    const unchanged = low && !dirty.has(file)
    const all = [...ir.anchors,...imported]
    let relative, absolute
    function logicalSites(extra,additional) {
      const shared = !extra.length && !additional.length
      if (shared && relative) return relative
      const selected = shared ? imported : [...imported,...extra.flatMap(declarations),...additional]
      const sites = coordinates()
      const anchors = ir.anchors.map(sites.anchor), shapes = selected.map(sites.anchor)
      const input = {sites,params:{file,language,anchors:ir.anchors,imported:selected},
        sha:anchorSha([language,anchors,shapes])}
      if (shared) relative = input
      return input
    }
    for (const plugin of work.catalog.frameworks) {
      if (!matches(plugin.manifest,language,all)) continue
      const { id } = plugin
      const q = cache.query(id,file)
      const extra = dependencies.get(id)?.({file,anchors:ir.anchors,imported}) ?? []
      const additional = indexes.get(id)?.({file,anchors:ir.anchors,imported,extra,declarations}) ?? []
      let output
      // A newly introduced writer has no previous reverse read. Compare
      // the selected input on a hit too. Observed paths cover its removal.
      if (unchanged && q.previous && !additional.length) {
        output = q.get(true)
        build.stats.skippedFrameworkChecks++
        if (plugin.relative && Object.values(output).some(rows=>rows.length))
          output = logicalSites(extra,additional).sites.materialize(output)
        q.keep()
      } else {
        const options = readPlugin(q,plugin,build)
        const input = plugin.relative ? logicalSites(extra,additional) : (absolute ??= {
          params:{file,language,ir,anchors:ir.anchors,imported},sha:digest([language,ir,imported])
        })
        // Equal shapes can come from different modules, including modules
        // with no declarations yet. A hit must keep the same reverse reads.
        const paths = [...(ir.imports ?? []).map(dep=>dep.target),...extra,...new Set(additional.map(a=>a.file))]
        const params = q.read('anchors',file,input.params,'LOW',digest([input.sha,paths]))
        for (const target of paths) q.observe('declarations',target)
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
