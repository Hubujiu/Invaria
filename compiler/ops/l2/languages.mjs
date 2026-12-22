import { eachBuild } from '../../core/stage.mjs'
import { layerCache } from '../../core/cache.mjs'
import { addFacts, invalid, issue, normalize } from '../../core/facts.mjs'
import { digest, group, isObject, unique } from '../../core/util.mjs'

function exportSurface(ir) {
  const keys = new Set(Object.values(ir.exports ?? {}))
  return { exports:ir.exports, reexports:ir.reexports, surface:ir.surface,
    declarations:ir.symbols.filter(s => keys.has(s.id)).map(({ id,kind,signature }) => ({ id,kind,signature })),
    providers:ir.providers?.map(({ key,id,signature }) => ({key,id,signature})) }
}
async function virtualStubs(plugin, frameworks, options) {
  const stubs = Object.create(null)
  for (const fw of frameworks) {
    if (!fw.stubs || (fw.manifest.languages && !fw.manifest.languages.includes(plugin.id))) continue
    const entries = await fw.invoke('provideVirtualStubs',{ language:plugin.id, options:options.get(fw.id) })
    for (const [name,text] of Object.entries(entries)) {
      invalid(name && typeof text === 'string' && !Object.hasOwn(stubs,name),fw.id + ': invalid or duplicate virtual stub')
      stubs[name] = text
    }
  }
  return stubs
}

export const parse = eachBuild('l2.parseLang', async (build,work,{store}) => {
  const { sources, hashes, catalog, index, groups, roots } = work
  const { variant, facts, stats } = build
  const cache = layerCache(store,'lang_facts',build,work.full)
  const reverse = group(store.dependencies(variant),r => r.to_file)
  const byFile = build.language = new Map()
  const symbols = build.symbols = new Map()
  for (const [plugin,paths] of groups) {
    const options = build.options.get(plugin.id)
    const stubs = await virtualStubs(plugin,catalog.frameworks,build.options)
    const stamp = digest([plugin.stamp,options,stubs,roots])
    const inputs = new Map(paths.map(file => [file,digest([stamp,hashes[file]])]))
    const dirty = new Set()
    for (const file of paths) {
      const old = cache.get(plugin.id,file,inputs.get(file))
      if (old) byFile.set(file,old)
      else dirty.add(file)
    }
    // Edges include missing import candidates, so adding a previously
    // missing module is just as observable as changing an existing one.
    const dependents = target => {
      for (const row of reverse.get(target) ?? []) if (inputs.has(row.from_file)) dirty.add(row.from_file)
    }
    // A parser can register a trailing slash for a directory whose member
    // names affect import resolution. Body edits do not change membership.
    const membershipChanged = file => {
      dependents(file)
      for (let i=file.indexOf('/'); i>=0; i=file.indexOf('/',i+1)) dependents(file.slice(0,i+1))
    }
    for (const file of work.diff.removed) membershipChanged(file)
    for (const file of dirty) if (!cache.lookup(plugin.id,file)) membershipChanged(file)
    const membership = plugin.manifest.granularity === 'group' ? digest(paths) : null
    if (membership) {
      for (const file of paths) if (byFile.get(file)?.membership !== membership) dirty.add(file)
      if (dirty.size) for (const file of paths) dirty.add(file)
    }
    const parsed = new Set()
    // Propagate only when a public declaration actually changed. Re-exported
    // references are rebound by link key, independently of file order.
    while (dirty.size) {
      const pending = unique([...dirty].filter(file => !parsed.has(file)))
      dirty.clear()
      if (!pending.length) break
      const batches = plugin.manifest.batch || plugin.manifest.granularity === 'group' ? [pending] : pending.map(f => [f])
      for (const batch of batches) {
        const files = Object.fromEntries(batch.map(file => [file,sources[file]]))
        const output = await plugin.invoke('parse',{ files, paths, roots, options, virtualStubs:stubs })
        const rows = output.byFile ?? (batch.length === 1 ? { [batch[0]]:output } : null)
        invalid(isObject(rows) && Object.keys(rows).length === batch.length,plugin.id + ': expected one IR per file')
        for (const file of batch) {
          const raw = rows[file]
          invalid(Array.isArray(raw?.symbols),plugin.id + ': missing symbols for ' + file)
          const declarations = new Map(raw.symbols.map(s => [s.id,s]))
          const ir = normalize(plugin,raw,index,declarations,variant)
          for (const s of ir.symbols) invalid(s.file === file,'Foreign declaration in ' + file)
          ir.dependencies = unique([...(ir.dependencies ?? []),...(ir.imports ?? []).map(d=>d.target),
            ...(ir.reexports ?? []).map(d=>d.target)])
          const surface = exportSurface(ir)
          const payload = { ir, plugin:plugin.id, ...(membership && {membership}) }
          const changed = cache.put(plugin.id,file,inputs.get(file),payload,{surface})
          if (changed) dependents(file)
          byFile.set(file,payload)
          parsed.add(file)
          stats.parsed.push(file)
        }
      }
    }
    for (const file of paths) {
      const { ir } = byFile.get(file)
      cache.keep(plugin.id,file)
      facts.files.push({ file, hash:hashes[file], language:plugin.id, engine:ir.engine ?? plugin.manifest.version, frameworks:[] })
      addFacts(facts,ir,plugin.id)
      for (const s of ir.symbols) symbols.set(s.id,s)
    }
  }
  for (const file of work.unmodeled) {
    const plugin = { id:'unmodeled',manifest:{kind:'language'} }
    const site = {file,line:1,column:1}
    facts.files.push({file,hash:hashes[file],language:null,frameworks:[]})
    const unknown = issue('unmodeled-boundary',site,'No enabled language plugin for ' + file,
      {subject:{ kind:'range',effectBound:'unknown-effect' }})
    addFacts(facts,normalize(plugin,{symbols:[],anchors:[],uncertainties:[unknown]},index,symbols,variant),plugin.id)
  }
  cache.finish()
})
