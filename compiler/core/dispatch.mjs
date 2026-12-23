import {ensure,unique} from './util.mjs'
import {importedWrites} from './import-writes.mjs'

// A language plugin can explain a delivery through a protocol. Re-check
// those assumptions against all files of this snapshot, including writes in
// other importers. The protocol alone cannot create any new call or target.
function importIndex(anchors,plugin) {
  const rows = anchors.filter(a=>a.plugin===plugin && a.kind==='decl-anchor')
  const files = new Map()
  function add(key,sites) {
    if (!files.has(key)) files.set(key,new Set())
    for (const d of sites) files.get(key).add(d.file)
  }
  for (const {key,sites} of importedWrites(rows)) add(key,sites)
  return files
}

function* keys(name) {
  yield name
  const hash = name.indexOf('#')
  if (hash<0) return
  yield name.slice(0,hash+1)+'*'
  for (let dot=name.indexOf('.',hash);dot>=0;dot=name.indexOf('.',dot+1)) {
    yield name.slice(0,dot)
    yield name.slice(0,dot+1)+'*'
  }
}

export function guardDispatch(facts,guarded,symbols,conflicts) {
  const indexes = new Map()
  for (const u of guarded) {
    const {dispatchWindows,dispatchGuards:guards} = u.evidence
    const files = new Set()
    let replaced = false
    for (const {row} of conflicts(guards.members ?? [])) {
      replaced = true // an unresolved owner also invalidates a guarded protocol
      if (row) files.add(row.file)
    }
    if (guards.imports) {
      if (!indexes.has(u.plugin)) indexes.set(u.plugin,importIndex(facts.anchors,u.plugin))
      const index = indexes.get(u.plugin)
      for (const name of guards.imports) for (const key of keys(name))
        for (const file of index.get(key) ?? []) files.add(file)
    }
    if (!replaced && !files.size) continue
    const targets = dispatchWindows.map(w=>w.target)
    ensure(targets.every(id=>symbols.get(id)?.kind==='function'),'PLUGIN_CONTRACT','Invalid dispatch target')
    // Withdrawal must not turn a clipped target into a whole-function edge
    // via a generated declaration, replay or manual resolution.
    u.evidence = {...u.evidence,candidates:[],dispatchInvalidated:targets}
    delete u.evidence.dispatchWindows
    if (files.size) u.providerWrites = unique([...(u.providerWrites ?? []),...files])
  }
}
