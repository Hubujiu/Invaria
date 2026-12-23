import { containerType, operationsFor } from './collections.mjs'

// A fresh container local to one invocation is usually a temporary. A
// nested function capturing that binding gives it a lexical owner we can
// report, without treating different invocations as one runtime object.
export function capturedContainers(ts,source,ast,locals,declarations,bindings,location,ids) {
  const {constant,fn,reassigned,symbol,unwrap,walk,writes} = ast
  const candidates = new Map(), owners = new Map()
  function scope(node) {
    for (let p=node.parent;p;p=p.parent) if (fn(p)) return p
  }
  for (const d of locals) {
    const protocol = containerType(ts,ast,d.initializer)
    if (!protocol) continue
    const ref = symbol(d.name), factory = scope(d), owner = declarations.get(factory)
    if (!owner || ref?.declarations?.length!==1 || reassigned.has(ref)) continue
    const id = owner.id+'.'+d.name.text
    if (ids.has(id)) continue
    const item = {factory,d,ref,id,owner:owner.id.slice(source.fileName.length+1),protocol,changed:new Set()}
    owners.set(id,owners.has(id) ? null : item)
    candidates.set(ref,item)
  }
  if (!candidates.size) return
  function origin(node,depth=0) {
    if (!node || depth>12) return
    const n = unwrap(node)
    if (!ts.isIdentifier(n)) return
    const ref = symbol(n)
    if (candidates.has(ref)) return candidates.get(ref)
    const d = ref?.valueDeclaration
    if (d && constant(d) && ts.isIdentifier(d.name) && !reassigned.has(ref))
      return origin(d.initializer,depth+1)
  }
  walk(source,n=>{
    if (!ts.isIdentifier(n) || ts.isDeclarationName(n) || ts.isPartOfTypeNode(n)) return
    const item = origin(n)
    if (item && !item.captured && scope(n)!==item.factory) item.captured = true
  })
  writes.each((receiver,key)=>origin(receiver)?.changed.add(key==='__proto__' ? undefined : key))
  const slots = []
  for (const item of owners.values()) {
    if (!item?.captured) continue
    const {d,id,ref,owner,protocol,changed} = item
    const slot = {owner,member:d.name.text,kind:'collection'}
    const operations = operationsFor(ast,protocol,method=>changed.has(undefined) || changed.has(method))
    item.data = {...location(d),id,name:owner+'.'+slot.member,kind:'state',slot,protocol,operations}
    ids.add(id)
    declarations.set(d,item.data)
    // Keep the call boundary open. Giving shape() a static state target
    // would turn a possible method effect into a confirmed access.
    bindings.set(ref,{local:true})
    slots.push(item.data)
  }
  return {slots,collection:node=>origin(node)?.data}
}
