import { isBuiltin } from 'node:module'
import { ensure } from './util.mjs'
import { relationId } from './index/resolve.mjs'

export const variants = policy=>['default',...policy.requiredVariants.filter(v=>v!=='default').sort()]
export const defined = (policy,name)=>name==='default' || Object.hasOwn(policy.variants,name)

// A repository may contain files whose literal names start with a graph
// namespace. Escape only these names, leaving ordinary file IDs unchanged.
export const fileNode = file=>/^(node|symbol|file):/.test(file) ? 'file:'+file : file
export const builtin = e=>e.basis==='builtin' || e.request?.startsWith('node:')
export const endpoints = e=>({from:fileNode(e.file),to:builtin(e)?e.target:fileNode(e.target)})

// Keep the language front ends, stored syntax and task proofs independent of
// deployment assumptions. Only resolve exact aliases from the trusted profile.
export function structure(db,policy,variant='default',source) {
  ensure(defined(policy,variant),'INVALID_VARIANT','No trusted profile for this variant')
  const aliases = policy.variants[variant]?.aliases ?? {}
  const files = new Map(db.prepare('SELECT file,issue,lang FROM files ORDER BY file').all().map(f=>[f.file,f]))
  const links = []
  const rows = source===undefined ? db.prepare('SELECT data FROM links ORDER BY file,pos').iterate() :
    db.prepare('SELECT data FROM links WHERE file=? ORDER BY pos').iterate(source)
  for (const {data} of rows) {
    const row = JSON.parse(data)
    const {gap,candidates,request,file} = row
    if (gap==='package-or-alias') {
      if (Object.hasOwn(aliases,request)) {
        const target = aliases[request]
        if (files.get(target)?.issue===null) Object.assign(row,{target,basis:'policy-alias'})
        else Object.assign(row,{gap:'alias-target',candidates:[target]})
      } else if (isBuiltin(request)) Object.assign(row,{target:'node:'+request,basis:'builtin'})
    }
    // An explicit import of a single indexed JSON file establishes a file
    // dependency. It supplies neither a parsed program nor a symbol binding.
    if (gap==='target-gap' && request.endsWith('.json') && candidates.length===1 &&
        candidates[0].endsWith('.json') && files.get(candidates[0])?.issue==='unsupported') {
      Object.assign(row,{target:candidates[0],basis:'metadata'})
    }
    if (row.target) {
      delete row.gap
      delete row.candidates
      row.id = relationId({...row,...endpoints(row)})
    }
    links.push(row)
  }
  return {files,links,variant}
}

// Iterative Kosaraju. Return all intra-component edges so each witness has
// its actual file and span, even with several cycles in a single component.
export function cyclicEdges(edges) {
  const cross = edges.filter(e=>e.sourceModule!==e.targetModule)
  const out = Map.groupBy(cross,e=>e.sourceModule)
  const incoming = Map.groupBy(cross,e=>e.targetModule)
  const seen = new Set(), order = []
  for (const start of out.keys()) {
    if (seen.has(start)) continue
    const stack = [[start,false]]
    while (stack.length) {
      const [name,done] = stack.pop()
      if (done) order.push(name)
      else if (!seen.has(name)) {
        seen.add(name)
        stack.push([name,true])
        for (const edge of out.get(name) ?? []) stack.push([edge.targetModule,false])
      }
    }
  }
  const component = new Map()
  for (const name of order.reverse()) {
    if (component.has(name)) continue
    const group = new Set([name])
    for (const member of group) {
      for (const edge of incoming.get(member) ?? []) if (!component.has(edge.sourceModule)) group.add(edge.sourceModule)
    }
    const members = [...group].sort()
    for (const member of members) component.set(member,members)
  }
  return cross.filter(e=>component.get(e.sourceModule)===component.get(e.targetModule))
    .map(e=>({...e,cycleMembers:component.get(e.sourceModule)}))
}
