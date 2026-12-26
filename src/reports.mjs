import { ensure, hash } from './util.mjs'
import { matches, moduleFor, splitSymbol } from './policy.mjs'
import { accepted } from './facts.mjs'
import { locate } from './obligations.mjs'
import { knowledge } from './knowledge.mjs'
import { queue } from './tasks.mjs'
import { project, markdown } from './ops/graph.mjs'
import { evaluate } from './ops/rules.mjs'
import { coverage } from './index/query.mjs'
import { metadata } from './index/store.mjs'
import { document, mermaid, sarif } from './render.mjs'

const kinds=['architecture','modules','calls','data']
const semantic={route:'architecture',inject:'architecture',mapsTo:'architecture',
  call:'calls',flow:'data',read:'data',write:'data'}

// A diagram edge expands to one policy declaration or to all the original
// relation IDs. Grouping does not authorize a new fact or a composed path.
function diagram(kind) {
  const nodes=new Map(), edges=new Map()
  function node(id,label) {
    if (!nodes.has(id)) nodes.set(id,{id,label})
    return id
  }
  function add(from,to,relation,proof,details={}) {
    const id='d_'+hash(JSON.stringify([kind,from,to,relation,details]),'base64url')
    if (!edges.has(id)) edges.set(id,{id,from,to,kind:relation,...details,proofs:[]})
    edges.get(id).proofs.push(proof)
  }
  const result=()=>({kind,nodes:[...nodes.values()],edges:[...edges.values()]})
  return {node,add,result}
}

function definitions({policy,db,head},view) {
  const {node,add}=view
  const mod=name=>node('module:'+name,name)
  for (const name of Object.keys(policy.modules).sort()) mod(name)
  const declarations=[]
  for (const r of policy.rules) {
    if (r.kind==='layers') r.order.forEach((names,i)=>{
      const layer=node('layer:'+r.id+':'+i,r.id+' · L'+i)
      for (const name of names) add(layer,mod(name),'contains',r.id,{basis:'policy'})
    })
    if (r.kind==='entrypoints') for (const file of r.paths) {
      const present=!!db.prepare('SELECT 1 FROM files WHERE file=? AND issue IS NULL').get(file)
      const bound=present && matches(file,policy.domain) && moduleFor(policy,file)===r.module
      const status=bound?'bound':'unknown'
      add(mod(r.module),node('entry:'+file,file),'exposes',r.id,{basis:'policy',status})
      declarations.push({type:'entry',name:file,module:r.module,status,ruleId:r.id})
    }
  }
  for (const name of Object.keys(policy.entities).sort()) {
    const {binding,owner}=policy.entities[name]
    const hit=locate(db,binding)
    const status=hit && matches(hit.file,policy.domain) && Object.hasOwn(policy.modules,owner)?'bound':'unknown'
    add(mod(owner),node('entity:'+name,name),'owns',name,{basis:'policy',status})
    declarations.push({type:'entity',name,module:owner,binding,status,...(hit && {id:hit.id,span:hit.span,
      file:splitSymbol(binding)[0]})})
  }
  return {policyHash:head.policyHash,domain:policy.domain,declarations}
}

function diagrams(session,kind,variant) {
  const graph=project(session,{variant,limit:Infinity})
  const labels=new Map(graph.nodes.map(n=>[n.id,n.label]))
  const views=Object.fromEntries(kinds.map(k=>[k,diagram(k)]))
  const architecture=definitions(session,views.architecture)
  const {policy}=session
  const modules=views.modules
  for (const name of Object.keys(policy.modules).sort()) modules.node('module:'+name,name)
  function group(file) {
    if (file.startsWith('node:')) return modules.node('builtin','Node 内置')
    const name=moduleFor(policy,file)
    return name ? modules.node('module:'+name,name) : modules.node('unassigned','未归属或重叠')
  }
  const relations=[]
  for (const e of graph.edges) {
    const key=e.claim ? semantic[e.kind] : 'modules'
    if (kind!=='all' && kind!==key) continue
    relations.push(e)
    if (!e.claim) modules.add(group(e.from),group(e.to),e.kind,e.id,{basis:'syntax'})
    else {
      const {node,add}=views[key]
      add(node(e.from,labels.get(e.from)),node(e.to,labels.get(e.to)),e.kind,e.id,
        {basis:'reviewed',phase:e.phase ?? 'request',context:e.context ?? 'default'})
    }
  }
  return {architecture,relations,unresolved:graph.unresolved,
    diagrams:kinds.filter(k=>kind==='all' || kind===k).map(k=>views[k].result())}
}

export function report(session,args) {
  const {head,db,policy}=session
  const {format='json',variant='default',kind='all'}=args
  const check=evaluate(session)
  const whole=kind==='all' || kinds.includes(kind)
  const named=whole && (args.kind || ['sarif','mermaid'].includes(format))
  if (!named) {
    ensure(format==='md' || format==='json','INVALID_INPUT','Choose a named diagram kind for this format')
    const graph=project(session,args)
    return format==='md'?markdown(head,check,graph):{check,graph}
  }
  ensure(!['from','to','depth','offset','limit','context'].some(k=>k in args),
    'INVALID_INPUT','Named exports always include the complete selected diagram. Use graph for filters and paging.')
  const meta={...metadata(head),variant}
  if (format==='sarif') {
    ensure(kind==='all' && variant==='default','INVALID_INPUT','SARIF covers the complete gate across all required variants')
    return sarif(meta,check)
  }
  const data=diagrams(session,kind,variant)
  if (format==='mermaid') return mermaid(data.diagrams,meta)
  const scope=coverage(db,head,policy,variant)
  const facts=variant==='default' ? accepted(db) : []
  const pending=variant==='default'?queue(db,policy,{limit:Infinity}).items.filter(t=>t.status!=='confirmed'):[]
  const result={...meta,check,...data,scope,
    unknown:{coverage:'open',pending:pending.map(({id,key,file,name,predicate,status})=>({id,key,file,name,predicate,status})),
      reason:variant==='default'?'Unassigned implementation paths remain open':'No semantic decisions for this variant'},
    knowledge:kind==='all'?knowledge(facts,{limit:Infinity}).items:[],
    coverage:'open',truncated:false}
  return format==='md'?document(result):result
}
