// Join the imported object at the call site to the exact declared parameter
// that writes its member. Neither side by itself establishes a mutation.
export function* importedWrites(anchors) {
  const parameters = new Map()
  for (const d of anchors) if (d.parameterWrites) parameters.set(d.symbolId,d)
  for (const d of anchors) {
    for (const key of d.mutates ?? []) yield {key,sites:[d]}
    for (const [root,path] of d.memberMutations ?? []) yield {key:root+'.'+path.join('.'),sites:[d]}
    const forwarded = d.forwardedImports
    if (!forwarded) continue
    const target = parameters.get(forwarded.target)
    for (const {index,name,path} of target?.parameterWrites ?? []) {
      for (const [slot,origin] of forwarded.origins) if (slot===index || slot===name) {
        const key = origin+(origin.endsWith('#')?'':'.')+path.join('.')
        yield {key,sites:[d,target]}
      }
    }
  }
}

const at = row=>JSON.stringify([row.file,row.line,row.column])
const slot = (id,index)=>JSON.stringify([id,index])
const push = (map,key,value)=>{
  if (!map.has(key)) map.set(key,[])
  map.get(key).push(value)
}

// Some modules keep an imported value in their namespace without declaring
// it as a public export. Follow only the local binding at that import site.
// This relation can withdraw a proof, never resolve a call or publish a name.
function bindingIndex({imports,reexports,anchors},symbols,resolve) {
  const aliases = new Map(), bindings = new Map()
  for (const d of anchors) if (d.kind==='import-anchor' && d.from===d.file+'#<module>' && d.local)
    push(bindings,at(d),d)
  for (const imp of imports) for (const d of bindings.get(at(imp)) ?? []) {
    if (d.module==='*' || !imp.names?.includes(d.module) || d.plugin!==imp.plugin) continue
    push(aliases,d.file+'#'+d.local,{ref:imp.target+'#'+d.module,site:d})
  }
  for (const d of reexports) if (d.imported!=='*' && d.name!=='*')
    push(aliases,d.file+'#'+d.name,{ref:d.target+'#'+d.imported,site:{...d,from:d.file+'#<module>'}})
  return function* bindingsOf(name) {
    const pending = [{ref:name}], seen = new Set()
    for (const item of pending) {
      const {ref} = item
      if (seen.has(ref)) continue
      seen.add(ref)
      const id = symbols.has(ref) ? ref : resolve(ref,true)
      if (id) {
        const sites = []
        for (let step=item;step.site;step=step.via) sites.push(step.site)
        yield {id,sites}
      } else for (const next of aliases.get(ref) ?? []) pending.push({...next,via:item})
    }
  }
}

// Trace only parameter slots which have a declared member write. The same
// value can travel through multiple helpers, including recursive calls.
// Keep the writer, each transfer and the import chain as invalidation inputs.
function* transferredWrites(declarations,inputs,bindingsOf) {
  const writers = declarations.filter(d=>d.parameterWrites?.length)
  if (!writers.length) return
  const incoming = new Map()
  for (const row of inputs) {
    if (row.kind!=='argument' || !row.to || !(row.value.owner || row.value.symbol)) continue
    for (const {id,sites} of bindingsOf(row.to)) push(incoming,slot(id,row.index),{row,sites})
  }
  for (const d of writers) for (const {index,name,path} of d.parameterWrites) {
    if (path.length!==1) continue
    const pending = [{id:d.symbolId,index,name}], seen = new Set()
    for (const step of pending) for (const arg of [step.index,step.name]) {
      if (arg==null) continue
      const key = slot(step.id,arg)
      if (seen.has(key)) continue
      seen.add(key)
      for (const transfer of incoming.get(key) ?? []) {
        const {value} = transfer.row
        if (value.owner) {
          pending.push({id:value.owner,index:value.index,name:value.keyword,transfer,via:step})
        } else {
          const sites = [d,transfer.row,...transfer.sites]
          for (let link=step;link.transfer;link=link.via) sites.push(link.transfer.row,...link.transfer.sites)
          yield {key:value.symbol+'.'+path[0],sites}
        }
      }
    }
  }
}

export function* memberWrites(facts,inputs,symbols,resolve) {
  const declarations = facts.anchors.filter(a=>a.kind==='decl-anchor' &&
    (a.forwardedImports || a.parameterWrites || a.mutates || a.memberMutations))
  if (!declarations.length) return
  const bindingsOf = bindingIndex(facts,symbols,resolve)
  for (const rows of [importedWrites(declarations),transferredWrites(declarations,inputs,bindingsOf)])
    for (const {key,sites} of rows) {
      const dot = key.lastIndexOf('.')
      if (dot<=key.indexOf('#')) continue
      for (const {id,sites:via} of bindingsOf(key.slice(0,dot))) {
        const target = symbols.get(id)
        if (target?.kind!=='type' || sites[0].plugin!==target.plugin) continue
        const evidence = [...sites,...via]
        if (evidence.some(s=>s.plugin && s.plugin!==target.plugin)) continue
        yield {owner:id,member:key.slice(dot+1),sites:evidence}
      }
    }
}

// A caller may hand a type, its instance-side method table or an instance
// to a helper. Preserve which view is being changed as the argument travels
// through parameters. A static property update on a type cannot hide an
// instance member. These negative inputs never become values or calls.
export function* projectedWrites(members,inputs,symbols,resolve) {
  const writers = members.filter(row=>row.kind==='replace')
  if (!writers.length) return
  const incoming = new Map()
  function record(row) {
    if (row.kind!=='argument' || !row.to || !row.memberView && !row.value.owner) return
    const target = resolve(row.to,row.imported)
    if (symbols.get(target)?.kind==='function') push(incoming,slot(target,row.index),row)
  }
  for (const row of members) record(row)
  for (const row of inputs) record(row)
  for (const writer of writers) {
    const {owner,index} = writer.value, provider = symbols.get(owner)
    if (!provider?.plugin) continue
    const pending = [{id:owner,index,view:writer.memberView,via:null,row:writer}]
    const seen = new Set()
    for (const step of pending) {
      const key = slot(step.id,step.index), signature = step.view+key
      if (seen.has(signature)) continue
      seen.add(signature)
      for (const row of incoming.get(key) ?? []) {
        const {memberView,value} = row
        if (value.owner) {
          if (symbols.get(value.owner)?.plugin!==provider?.plugin) continue
          if (memberView==='project' && step.view!=='instance') continue
          pending.push({id:value.owner,index:value.index,view:memberView ? 'type' : step.view,via:step,row})
          continue
        }
        const shadow = memberView==='own'
        if ((shadow ? 'instance' : memberView)!==step.view) continue
        const sites = [row]
        for (let item=step;item;item=item.via) sites.push(item.row)
        if (value.protocol) {
          yield {protocol:value.protocol,plugin:provider.plugin,member:writer.key,sites}
          continue
        }
        const id = resolve(value.symbol,value.imported), type = symbols.get(id)
        if (type?.kind!=='type' || type.plugin!==provider?.plugin) continue
        yield {owner:id,member:writer.key,sites,shadow}
      }
    }
  }
}
