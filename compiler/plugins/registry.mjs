import { builtin } from './builtin/index.mjs'
import { compare, ensure, digest } from '../core/util.mjs'
import { load, configured } from './loader.mjs'

export function describe(plugin) {
  const { manifest, id, builtin, source, fingerprint, config, enabled } = plugin
  return { id, kind:manifest.kind, version:manifest.version, builtin, source, fingerprint, manifest, config, enabled }
}
export async function registry(records, { includeDisabled = false } = {}) {
  const stored = new Map(records.map(record => [record.id,record]))
  const plugins = []
  for (const item of builtin) {
    const id = item.manifest.id
    ensure(!stored.has(id) || stored.get(id).builtin, 'PLUGIN_CONFLICT','Reserved built-in id ' + id)
    if (includeDisabled || stored.get(id)?.enabled !== false)
      plugins.push(configured(await load('builtin:' + id,item),stored.get(id)))
  }
  for (const record of records) if (!record.builtin && (includeDisabled || record.enabled)) {
    const plugin = await load(record.source)
    ensure(plugin.manifest.id === record.id && plugin.manifest.kind === record.kind,
      'PLUGIN_CONFLICT',record.id + ' changed identity. Remove and install explicitly.')
    plugins.push(configured(plugin,record))
  }
  plugins.sort((a,b) => compare(a.id,b.id))
  const ids = new Set(), extensions = new Map()
  for (const plugin of plugins) {
    ensure(!ids.has(plugin.id), 'PLUGIN_CONFLICT','Duplicate plugin ' + plugin.id)
    ids.add(plugin.id)
    if (plugin.enabled && plugin.manifest.kind === 'language')
      for (const ext of plugin.manifest.extensions) {
        ensure(!extensions.has(ext), 'PLUGIN_CONFLICT','Multiple enabled language plugins for ' + ext)
        extensions.set(ext,plugin)
      }
  }
  const kind = name => plugins.filter(p => p.enabled && p.manifest.kind === name)
  return { plugins, extensions, languages:kind('language'), frameworks:kind('framework'), linkers:kind('linker'),providers:kind('symbol-provider'),
    pluginsSha:digest(plugins.filter(p => p.enabled).map(p => [p.id,p.stamp])) }
}
export async function descriptions(records) {
  const byId = new Map(records.map(record => [record.id,record]))
  for (const item of builtin) {
    const id = item.manifest.id
    byId.set(id,describe(configured(await load('builtin:' + id,item),byId.get(id))))
  }
  return [...byId.values()].sort((a,b) => compare(a.id,b.id))
}
