import {compare,unique} from './util.mjs'

const point=r=>[r.from,r.line,r.column,r.end ?? r.line].join('\0')
const slot=(owner,index)=>owner+'\0'+index
function push(map,key,row) {
  if (!map.has(key)) map.set(key,[])
  map.get(key).push(row)
}

// Only an independently linked call can carry a binding into another
// scope. A method candidate, a default or a reviewed edge cannot do so.
function forwarded(facts,language,symbols,resolve) {
  const calls=new Map(), edges=new Map()
  for (const call of facts.calls) {
    const key=point(call)
    calls.set(key,calls.has(key) ? null : call.to)
  }
  for (const [file,{ir,plugin}] of language) for (const row of ir.syntax?.flow ?? []) {
    const value=row.value
    if (row.kind!=='argument' || !row.to || row.declared || row.memberView || row.guards ||
        row.sourceGuards || value.declared || value.resourceKind || !Number.isInteger(row.index)) continue
    const to=resolve(facts,file,row.to)
    if (calls.get(point(row))!==to || symbols.get(to)?.plugin!==plugin) continue
    const owner=value.symbol ? resolve(facts,file,value.symbol) : value.stable && value.owner
    if (!owner || symbols.get(owner)?.plugin!==plugin) continue
    const source=value.symbol ? owner : slot(owner,value.index)
    const from=row.from, caller=symbols.get(from)
    push(edges,source,{source,to:slot(to,row.index),from,...(!caller && {digest:ir.syntax.scopes[from]})})
  }
  return edges
}

// Look for mutations only while sealing a constructor key's actual inputs.
// An operation through a formal also needs a matching write capability
// on this particular binding. No transfer here adds an access or a call.
export function guardWrites(facts,language,symbols,resolve) {
  const changes=new Map()
  let indirect=false, edges
  for (const [file,{ir,plugin}] of language) for (const write of ir.syntax?.bindingWrites?.sites ?? []) {
    const {from,index,method,digest}=write, target=resolve(facts,file,write.target)
    if (symbols.get(target)?.plugin!==plugin) continue
    const key=index===undefined ? target : slot(target,index)
    if (index!==undefined) indirect=true
    const names=[write,...(write.captures ?? [])].flatMap(part=>part.inputs ?? ir.syntax.dependencies?.[part.from] ?? [])
    const inputs=unique(names.map(name=>resolve(facts,file,name)))
    push(changes,key,{from,method,digest,inputs})
  }
  return id=>{
    const symbol=symbols.get(id)
    if (!symbol || !['state','value'].includes(symbol.kind)) return []
    const possible=language.get(symbol.file)?.ir.syntax?.bindingWrites?.possible?.[id]
    if (indirect) edges ??= forwarded(facts,language,symbols,resolve)
    const incoming=new Map([[id,[]]]), active=new Set(), edits=[]
    for (const key of incoming.keys()) {
      for (const change of changes.get(key) ?? []) {
        if (change.method && !possible?.includes(change.method) &&
            !symbol.operations?.some(op=>op.method===change.method && op.kind==='write')) continue
        active.add(key)
        edits.push(change)
      }
      for (const edge of edges?.get(key) ?? []) push(incoming,edge.to,edge)
    }
    // Retain all forwarding routes that supplied an observed write. A
    // separate read or an unmodified argument has no bearing on this key.
    for (const key of active) for (const edge of incoming.get(key)) {
      active.add(edge.source)
      edits.push({...edge,inputs:symbols.has(edge.from) ? [edge.from] : []})
    }
    // Preserve statement order inside a writer, independently of file load order.
    return edits.sort((a,b)=>compare(a.from,b.from))
  }
}
