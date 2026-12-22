import { digest } from './util.mjs'

// A key is a (kind,name) tuple within a build variant. Reads contribute both
// to the memo key and to the reverse index. Export and directory reads are
// notified by changes to their producers, including a previously missing file.
export function layerCache(store, table, build, full) {
  full ||= !!build.cold
  const rows = store.cache(table,build.variant)
  const previous = new Map(rows.map(row => [row.plugin_id + '\0' + row.item,row]))
  const writes = []
  build.writes.set(table,writes)
  function query(plugin,item) {
    const key = plugin+'\0'+item
    const row = previous.get(key)
    const inputs = [], reads = []
    let sha
    function observe(kind,name,durability='LOW') {
      reads.push({kind,name,durability})
    }
    function read(kind,name,value,durability='LOW',version) {
      observe(kind,name,durability)
      inputs.push([kind,name,version ?? digest(value)])
      sha = undefined
      return value
    }
    const stamp = () => sha ??= digest(inputs)
    function get(unchanged=false) {
      if (full || !row || !unchanged && row.input_sha!==stamp()) return
      return JSON.parse(row.payload_json)
    }
    const keep = () => previous.delete(key)
    function put(payload,{surface,index}={}) {
      const exportsSha = surface && digest(surface)
      keep()
      writes.push({plugin,item,inputSha:stamp(),payload,exportsSha,index,reads})
      return row?.exports_sha!==exportsSha
    }
    return {read,observe,get,keep,put,previous:row,stamp}
  }
  function finish() {
    for (const {plugin_id:plugin,item} of previous.values()) writes.push({plugin,item,deleted:true})
  }
  return {query,finish}
}

export function invalidationIndex(store,variant,plugin,paths,dirty) {
  // Probe the reverse index only for changed inputs, including previously
  // missing lookups. A no-op build reads no dependency rows at all.
  const notified = new Set()
  const changed = (kind,name) => {
    const key = kind+'\0'+name
    if (notified.has(key)) return
    notified.add(key)
    for (const {item} of store.readersOf(variant,'lang_facts',plugin,kind,name))
      if (paths.has(item)) dirty.add(item)
  }
  const membership = file => {
    changed('exports',file)
    for (let i=file.indexOf('/'); i>=0; i=file.indexOf('/',i+1)) changed('directory',file.slice(0,i+1))
  }
  return {membership,exports:file=>changed('exports',file)}
}

// The immutable installation and the effective configuration are checked
// once per build. A LOW edit can reuse HIGH/MEDIUM query results wholesale.
export function environment(store,work,build) {
  const {catalog,roots} = work
  const high = digest([process.version,process.env.INVARIA_PYTHON,
    catalog.plugins.map(p=>[p.id,p.fingerprint])])
  // Path mappings may be tried in declaration order. Preserve key order
  // for plugin options, even when two dictionaries contain identical pairs.
  const medium = digest([high,roots,JSON.stringify([...build.options]),store.policy()])
  const prior = store.durability(build.variant)
  build.cold = !prior
  const highest = work.full || high!==prior?.high ? 'HIGH' : medium!==prior.medium ? 'MEDIUM' : 'LOW'
  build.durability = {high,medium}
  const stats = build.stats.durability = {highest,verified:0,reused:0,recomputed:0}
  build.settings = new Map()
  const cache = layerCache(store,'settings_facts',build,work.full)
  return {
    low:highest==='LOW',
    async setup(plugin,item,prepare) {
      const q = cache.query(plugin.id,item)
      // The environment stamps include every input to this producer. Only
      // rebuild its individual dependency list after a tier has changed.
      const unchanged = highest==='LOW' && !!q.previous
      const produce = unchanged ? null : prepare(q)
      if (!unchanged) stats.verified++
      const memo = q.get(unchanged)
      if (memo) {
        q.keep()
        stats.reused++
        return memo
      }
      stats.recomputed++
      const settings = await produce()
      q.put(settings)
      return settings
    },
    finish:cache.finish
  }
}

export function readPlugin(q,plugin,build) {
  q.read('plugin',plugin.id,plugin.fingerprint,'HIGH',plugin.fingerprint)
  const {options,sha} = build.settings.get(plugin.id)
  return q.read('options',plugin.id,options,'MEDIUM',sha)
}
