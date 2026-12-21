// Optional module rules. Inspect resolved facts before projection drops imports
// and unprotected storage. Never infer permissions from today's dependencies.
import { compare } from './snapshot.mjs'

export function validateBoundaries(policy, {record, name, requireValue}) {
  const module=id=>typeof id==='string' && Object.hasOwn(policy.modules,id)
  const modules=items=>Array.isArray(items) && items.every(module) && new Set(items).size===items.length
  if(policy.dependencies!==undefined) {
    requireValue(record(policy.dependencies) && Object.keys(policy.dependencies).length,'expected named dependency rules')
    for(const [id,rule] of Object.entries(policy.dependencies)) {
      requireValue(name.test(id) && record(rule) && Object.keys(rule).length===2 &&
        modules(rule.from) && rule.from.length &&
        (modules(rule.only) || modules(rule.deny) && rule.deny.length), 'invalid dependency rule '+id)
    }
  }
  if(policy.layers!==undefined) {
    const list=policy.layers
    requireValue(Array.isArray(list) && list.length>1 && list.every(row=>modules(row)&&row.length) &&
      modules(list.flat()) && list.flat().length===Object.keys(policy.modules).length,
      'layers must place every module exactly once, top to bottom')
  }
  if(policy.acyclic!==undefined) requireValue(policy.acyclic===true,'acyclic must be true or omitted')
}

function append(map,key,value) {
  if(!map.has(key))map.set(key,[])
  map.get(key).push(value)
}

// Iterative Kosaraju. Emit one real closed path per nontrivial strongly
// connected component. The entire component remains visible for exploration.
function* cycles(deps) {
  const next=new Map(), reverse=new Map(), order=[], visited=new Set()
  for(const d of deps) {append(next,d.from,d);append(reverse,d.to,d)}
  for(const start of next.keys()) {
    if(visited.has(start))continue
    visited.add(start)
    const stack=[{id:start,i:0}]
    while(stack.length) {
      const top=stack.at(-1), edge=next.get(top.id)?.[top.i++]
      if(!edge) { order.push(stack.pop().id);continue }
      if(visited.has(edge.to))continue
      visited.add(edge.to)
      stack.push({id:edge.to,i:0})
    }
  }
  const assigned=new Set()
  for(const id of order.reverse()) {
    if(assigned.has(id))continue
    assigned.add(id)
    const back=new Map([[id,null]])
    for(const node of back.keys())for(const edge of reverse.get(node)??[]) {
      if(assigned.has(edge.from))continue
      back.set(edge.from,edge)
      assigned.add(edge.from)
    }
    if(back.size<2)continue
    const path=[next.get(id).find(e=>back.has(e.to))]
    while(path.at(-1).to!==id)path.push(back.get(path.at(-1).to))
    yield {path,members:[...back.keys()].sort(compare)}
  }
}

const order=(a,b)=>compare(a.file,b.file)||a.line-b.line||a.column-b.column
export function moduleLinks(facts,home,symbols) {
  const pairs=new Map()
  function observe(kind,site,file) {
    const from=home.get(site.file), to=home.get(file)
    if(!from || !to || from===to)return
    const key=from+':'+to
    if(!pairs.has(key))pairs.set(key,{from,to,sites:0,kinds:new Set(),first:site})
    const pair=pairs.get(key)
    pair.sites++
    pair.kinds.add(kind)
    if(!pair.via || order(site,pair.first)<0) {
      pair.first=site
      pair.via=kind
    }
  }
  for(const dep of facts.imports)observe(dep.typeOnly?'type':'import',dep,dep.target)
  for(const call of facts.calls)observe('call',call,symbols.get(call.to)?.file)
  for(const access of facts.accesses)observe(access.kind,access,symbols.get(access.binding)?.file)
  for(const ref of facts.references??[])observe('reference',ref,symbols.get(ref.to)?.file)
  return [...pairs.values()].sort((a,b)=>compare(a.from,b.from)||compare(a.to,b.to))
}
const witness=({from,to,first,via})=>({file:first.file,line:first.line,column:first.column,from,to,via})
export const describeLink=pair=>({...witness(pair),sites:pair.sites,kinds:[...pair.kinds].sort(compare)})

// Both the gate and PR review use the same conjunction of declared limits.
// Evaluating a hypothetical pair here never inserts an edge into the graph.
export function dependencyLimits({dependencies,layers}) {
  const rules=Object.entries(dependencies??{}).map(([id,d])=>({
    id,from:new Set(d.from),only:!!d.only,targets:new Set(d.only??d.deny)
  }))
  const level=new Map(layers?.flatMap((row,i)=>row.map(id=>[id,i])))
  const upward=(from,to)=>level.get(from)>level.get(to)
  const denied=(from,to,r)=>r.from.has(from)&&r.only!==r.targets.has(to)
  const allowed=(from,to)=>!upward(from,to)&&!rules.some(r=>denied(from,to,r))
  return {rules,upward,denied,allowed}
}

export function enforceBoundaries(policy,{facts,home,symbols,report,link}) {
  const {dependencies,layers,acyclic}=policy
  if(!dependencies && !layers && !acyclic)return
  const {rules,upward,denied}=dependencyLimits(policy)
  const observed=moduleLinks(facts,home,symbols)
  function breach(rule,pair,text,extra={}) {
    const d=report(rule,pair.first,text,undefined,'violation')
    d.dependency={...witness(pair),...extra}
    link(pair.from,pair.to,'dependency',{...witness(pair),breach:true,diagnostic:d.id})
  }
  for(const pair of observed) {
    const {from,to}=pair
    for(const rule of rules)if(denied(from,to,rule))
      breach('DEPENDENCY',pair,'依赖规则 '+rule.id+' 禁止 '+from+' 直接依赖 '+to,{rule:rule.id})
    if(upward(from,to))
      breach('LAYER',pair,from+' 不能反向依赖上层模块 '+to)
  }
  if(acyclic)for(const {path,members} of cycles(observed)) {
    const names=[path[0].from,...path.map(d=>d.to)]
    breach('CYCLE',path[0],'模块形成循环依赖 '+names.join(' → '),{members,path:path.map(witness)})
  }
  return {rules:dependencies,layers,acyclic,observed:observed.map(describeLink)}
}
