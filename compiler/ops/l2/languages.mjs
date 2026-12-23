import { eachBuild } from '../../core/stage.mjs'
import { layerCache, environment, invalidationIndex, readPlugin } from '../../core/cache.mjs'
import { addFacts, invalid, issue, normalize } from '../../core/facts.mjs'
import { digest, hash, isObject, unique } from '../../core/util.mjs'

function exportSurface(ir) {
  const keys = new Set(Object.values(ir.exports ?? {}))
  return { exports:ir.exports, reexports:ir.reexports?.map(({target,name,imported,exclude})=>({target,name,imported,exclude})), surface:ir.surface,
    declarations:ir.symbols.filter(s => keys.has(s.id)).map(({ id,kind,signature }) => ({ id,kind,signature })),
    providers:ir.providers?.map(({ key,id,signature }) => ({key,id,signature})) }
}
async function virtualStubs(plugin, providers) {
  const stubs = Object.create(null)
  for (const [fw,options] of providers) {
    const entries = await fw.invoke('provideVirtualStubs',{ language:plugin.id, options })
    for (const [name,text] of Object.entries(entries)) {
      invalid(name && typeof text === 'string' && !Object.hasOwn(stubs,name),fw.id + ': invalid or duplicate virtual stub')
      stubs[name] = text
    }
  }
  return {stubs,stubsSha:digest(stubs)}
}

export const parse = eachBuild('l2.parseLang', async (build,work,{store}) => {
  const { sources, hashes, catalog, index, groups, roots } = work
  const { variant, facts, stats } = build
  const env = environment(store,work,build)
  const cache = layerCache(store,'lang_facts',build,work.full)
  const changedFiles = new Set(work.diff.changed)
  stats.syntaxCutoff = []
  stats.exportsCutoff = []
  for (const plugin of catalog.plugins) {
    const settings = await env.setup(plugin,'options',q=>{
      q.read('plugin',plugin.id,plugin.fingerprint,'HIGH',plugin.fingerprint)
      const options = build.options.get(plugin.id), sha = hash(JSON.stringify(options))
      q.read('config',plugin.id,options,'MEDIUM',sha)
      return ()=>({options,sha})
    })
    build.settings.set(plugin.id,settings)
  }
  const byFile = build.language = new Map()
  const symbols = build.symbols = new Map()
  for (const [plugin,paths] of groups) {
    const {stubs,stubsSha} = await env.setup(plugin,'stubs',q=>{
      const providers = catalog.frameworks.filter(fw=>fw.stubs &&
        (!fw.manifest.languages || fw.manifest.languages.includes(plugin.id)))
        .map(fw=>[fw,readPlugin(q,fw,build)])
      return ()=>virtualStubs(plugin,providers)
    })
    const queries = new Map(), dirty = new Set()
    const membership = plugin.manifest.granularity === 'group' ? digest(paths) : null
    const rootsSha = digest(roots)
    const pathsSha = !plugin.builtin ? digest(paths) : null
    let options
    for (const file of paths) {
      const q = cache.query(plugin.id,file)
      queries.set(file,q)
      options = readPlugin(q,plugin,build)
      q.read('source',file,sources[file],'LOW',hashes[file])
      q.read('roots','src',roots,'MEDIUM',rootsSha)
      q.read('stubs',plugin.id,stubs,'HIGH',stubsSha)
      // External parsers receive the whole path list and may inspect it
      // arbitrarily. Built-ins also track failed lookups via IR.dependencies.
      if (pathsSha) q.read('paths',plugin.id,paths,'LOW',pathsSha)
      // A LOW build already checked the environment and the byte diff.
      // External parsers may also inspect the entire list of paths.
      const old = q.get(env.low && plugin.builtin && !changedFiles.has(file))
      // Reserve each file's position in snapshot order. Later batches
      // replace its value without moving cached files ahead of new inputs.
      byFile.set(file,old)
      if (!old) dirty.add(file)
    }
    const invalidate = invalidationIndex(store,variant,plugin.id,queries,dirty)
    for (const file of work.diff.removed) invalidate.membership(file)
    for (const file of dirty) if (!queries.get(file).previous) invalidate.membership(file)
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
          for (const t of ir.syntax?.flow ?? []) invalid(t.file===file,'Foreign value transfer in '+file)
          for (const key of ['guards','actuals','bases']) for (const row of ir.syntax?.[key] ?? [])
            invalid(row.file===file,'Foreign call context in '+file)
          ir.dependencies = unique([...(ir.dependencies ?? []),...(ir.imports ?? []).map(d=>d.target),
            ...(ir.reexports ?? []).map(d=>d.target)])
          const surface = exportSurface(ir)
          const payload = { ir, plugin:plugin.id, ...(membership && {membership}) }
          const q = queries.get(file)
          for (const dep of ir.dependencies) q.observe(dep.endsWith('/') ? 'directory':'exports',dep)
          const changed = q.put(payload,{surface})
          if (changed) invalidate.exports(file)
          else if (!work.full && changedFiles.has(file)) {
            const key = file+'#<module>', ast = ir.syntax?.scopes[key]
            if (ast && ast===JSON.parse(q.previous.payload_json).ir.syntax?.scopes[key])
              stats.syntaxCutoff.push(file)
            else stats.exportsCutoff.push(file)
          }
          byFile.set(file,payload)
          parsed.add(file)
          stats.parsed.push(file)
        }
      }
    }
    for (const file of paths) {
      const { ir } = byFile.get(file)
      queries.get(file).keep()
      const {runtimeGroup} = plugin.manifest
      facts.files.push({ file, hash:hashes[file], language:plugin.id, ...(runtimeGroup && {runtimeGroup}),
        engine:ir.engine ?? plugin.manifest.version, frameworks:[] })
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
  env.finish()
  cache.finish()
})
