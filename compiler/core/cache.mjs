import { digest } from './util.mjs'

// Reconciles the previous committed rows with this run. Unobserved keys
// (deleted files, disabled plugins, retired link keys) are removed on commit.
export function layerCache(store, table, build, full) {
  const rows = store.cache(table,build.variant)
  const previous = new Map(rows.map(row => [row.plugin_id + '\0' + row.item,row]))
  const writes = []
  build.writes.set(table,writes)
  const lookup = (plugin,item) => previous.get(plugin + '\0' + item)
  function get(plugin, item, inputSha) {
    const row = lookup(plugin,item)
    if (full || !row || row.input_sha !== inputSha) return
    return JSON.parse(row.payload_json)
  }
  const keep = (plugin,item) => previous.delete(plugin + '\0' + item)
  function put(plugin,item,inputSha,payload,{ surface, index } = {}) {
    const exportsSha = surface && digest(surface)
    const changed = lookup(plugin,item)?.exports_sha !== exportsSha
    keep(plugin,item)
    writes.push({ plugin,item,inputSha,payload,exportsSha,index })
    return changed
  }
  function finish() {
    for (const { plugin_id:plugin, item } of previous.values()) writes.push({plugin,item,deleted:true})
  }
  return { get, keep, put, finish, lookup }
}
