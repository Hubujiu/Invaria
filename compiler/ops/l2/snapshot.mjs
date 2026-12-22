import path from 'node:path'
import { stage } from '../../core/stage.mjs'
import { record, validate } from '../../core/schema.mjs'
import { diffFiles, snapshot, snapshotHash } from '../../core/snapshot.mjs'
import { emptyFacts, sourceIndex } from '../../core/facts.mjs'
import { digest, ensure, hash, isObject, unique } from '../../core/util.mjs'
import { registry } from '../../plugins/registry.mjs'

function variants(profile,plugins) {
  const keys = plugins.map(p => p.manifest.optionsKey ?? p.id)
  ensure(isObject(profile) && Object.keys(profile).every(k => keys.includes(k)),'PROFILE','Unknown plugin in analysis profile')
  const names = new Set()
  for (const options of Object.values(profile)) {
    ensure(isObject(options) && isObject(options.variants ?? {}),'PROFILE','Expected plugin options')
    for (const name of Object.keys(options.variants ?? {})) {
      ensure(/^[a-zA-Z][\w-]{0,31}$/.test(name) && name !== 'default' && (names.size < 32 || names.has(name)),'PROFILE','Invalid variant ' + name)
      names.add(name)
    }
  }
  return ['default',...unique(names)]
}

function optionsFor(plugin,profile,variant) {
  const { variants, ...settings } = profile[plugin.manifest.optionsKey ?? plugin.id] ?? {}
  let overlay = variants?.[variant] ?? {}
  ensure(isObject(overlay),'PROFILE','Invalid variant configuration')
  if (plugin.manifest.variantKey) overlay = { [plugin.manifest.variantKey]:overlay }
  const options = { ...settings }
  for (const [name,value] of Object.entries(overlay)) {
    options[name] = isObject(value) ? { ...settings[name],...value } : value
  }
  const combined = { ...options,...plugin.config }
  if (plugin.manifest.configSchema) validate(plugin.manifest.configSchema,combined,plugin.id+' analysis profile','PROFILE')
  return combined
}

export function capture(id = 'snapshot.capture', ref = args => args.ref) {
  return stage(id, async (input, {root, store, args}) => {
    const prior = store.latest()
    const roots = args.src ?? prior.roots
    // A plugin undo operates on the last committed bytes and configuration.
    // Unrelated worktree edits and uncommitted policy files stay out of it.
    const snap = id==='snapshot.restore' ? {
      sources:store.sources(),hashes:Object.fromEntries(store.files()),roots,profile:store.profile(),snapshotSha:prior.snapshotSha,
      bindingsText:store.bindingsText()
    } : snapshot(root, ref(args),roots,{review:!!args.base,baseProfile:input.baseProfile})
    if (id==='snapshot.restore') snap.bindingsSha = snap.bindingsText===null ? null : hash(snap.bindingsText)
    const records = store.plugins()
    const catalog = await registry(records)
    const profilePlugins = [...catalog.plugins,...records.filter(p=>!p.enabled)].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)
    // Only an uninstalled plugin's own, unshared section can be omitted on
    // undo. The next workspace sync still validates the actual file strictly.
    const key = id==='snapshot.restore' && input.change.unregistered?.optionsKey
    if (key && Object.hasOwn(snap.profile,key) && !profilePlugins.some(p=>(p.manifest.optionsKey ?? p.id)===key)) {
      delete snap.profile[key]
      snap.snapshotSha = snapshotHash(snap.roots,snap.hashes,snap.profile,snap.bindingsSha)
      input.change.omittedProfile = key
    }
    const plugins = profilePlugins.map(({id,manifest,enabled})=>({
      id,kind:manifest.kind,enabled,version:manifest.version,...(manifest.languages && {languages:manifest.languages}),...(manifest.domains && {domains:manifest.domains})
    }))
    const builds = variants(snap.profile,profilePlugins).map(variant => ({
      variant, facts:{...emptyFacts(variant),plugins}, writes:new Map(),
      stats:{ parsed:[], lifted:[], linked:[] },
      options:new Map(catalog.plugins.map(p => [p.id,optionsFor(p,snap.profile,variant)]))
    }))
    return { ...input, ...snap, catalog, builds, index:sourceIndex(snap.sources),
      full:!!args.full || !!ref(args), pluginsSha:catalog.pluginsSha }
  },{inputSchema:record})
}

export const diff = stage('l2.diffFiles', (work,{ store }) => {
  work.diff = diffFiles(work,store.files())
  work.groups = new Map()
  work.unmodeled = []
  for (const file of Object.keys(work.sources)) {
    const plugin = work.catalog.extensions.get(path.posix.extname(file).toLowerCase())
    if (!plugin) { work.unmodeled.push(file); continue }
    if (!work.groups.has(plugin)) work.groups.set(plugin,[])
    work.groups.get(plugin).push(file)
  }
  return work
})

export const persist = stage('l2.commitFacts',(work,{ store }) => {
  store.saveFiles(work,work.diff)
  for (const build of work.builds) {
    store.saveDurability(build.variant,build.durability)
    for (const [table, rows] of build.writes) store.checkpoint(table,build.variant,rows)
    build.writes.clear()
  }
  work.factsSha = digest(work.builds.map(b => b.facts))
  return work
},{mode:'write'})
