import test from 'node:test'
import assert from 'node:assert/strict'
import { closure, pathFiles } from './closure.mjs'
import { workspace } from './workspace.mjs'

const full={kind:'all'}

test('P04 declaration proofs and all projected relationships expand exactly once',async t=>{
  const w=await closure(t)
  const graph=await w.call('graph')
  const r=await w.call('export',full)
  assert.equal(r.view,w.view)
  assert.equal(r.truncated,false)
  assert.equal(r.coverage,'open')
  assert.deepEqual(r.relations,graph.edges)
  assert.deepEqual(r.knowledge,(await w.call('knowledge')).items)
  assert.deepEqual(r.architecture.declarations.map(d=>[d.type,d.status]),[['entry','bound'],['entity','bound']])
  const [architecture,modules,calls,data]=r.diagrams
  assert.deepEqual(architecture.edges.map(e=>e.kind),['exposes','contains','contains','contains','owns'])
  assert.deepEqual(modules.edges.map(e=>[e.from,e.to]),[
    ['module:app','module:domain'],['module:domain','module:domain'],['module:ui','module:app']])
  const witness=r.check.rules.find(rule=>rule.ruleId==='owner').witnesses[0]
  assert.equal(witness.claim,w.ids[1])
  assert.deepEqual(calls.edges[0].proofs,[graph.edges.find(e=>e.claim===w.ids[0]).id])
  assert.deepEqual(data.edges[0].proofs,[graph.edges.find(e=>e.claim===w.ids[1]).id])
  const expanded=r.diagrams.flatMap(d=>d.edges.filter(e=>e.basis!=='policy').flatMap(e=>e.proofs))
  assert.deepEqual(expanded.sort(),graph.edges.map(e=>e.id).sort())
  for (const d of r.diagrams) {
    const one=await w.call('export',{kind:d.kind,view:w.view})
    assert.deepEqual(one.diagrams,[d])
    const nodes=new Set(d.nodes.map(n=>n.id))
    for (const e of d.edges) assert(nodes.has(e.from) && nodes.has(e.to))
  }
  const md=await w.call('export',{...full,format:'md',view:w.view})
  const chart=await w.call('export',{format:'mermaid',view:w.view})
  for (const d of r.diagrams) for (const e of d.edges) assert(md.includes(e.id) && chart.includes(e.id))
  for (const id of [...expanded,...w.ids]) assert(md.includes(id))
  assert.equal(md.split('```mermaid').length-1,4)
  assert(md.includes('stock.set(k, 1)') && md.includes('src/app/service.js:2:'))
  assert(!md.includes('<user>') && !md.includes('[a](b)'))
  assert(chart.startsWith('flowchart LR') && chart.includes(w.view))
  for (const args of [{kind:'calls',limit:1},{kind:'data',context:'order'},{kind:'write',format:'mermaid'},
    {kind:'calls',format:'sarif'},{format:'sarif',variant:'mobile'}]) {
    await assert.rejects(w.call('export',args),{code:'INVALID_INPUT'})
  }
})

test('P04 SARIF preserves evidence and separate gaps on the same failing rule',async t=>{
  const w=await closure(t)
  const sarif=await w.call('export',{format:'sarif'})
  const [{properties,results}]=sarif.runs
  assert.deepEqual(Object.keys(sarif).sort(),['$schema','runs','version'])
  assert.equal(properties.view,w.view)
  assert.equal(properties.truth,'FALSE')
  assert.deepEqual(results.map(f=>[f.ruleId,f.level]),[['owner','error'],['owner','warning']])
  assert.equal(results[0].properties.evidence.claim,w.ids[1])
  const loc=results[0].locations[0].physicalLocation
  assert.equal(loc.artifactLocation.uri,'src/app/service.js')
  assert.equal(loc.region.startLine,2)
  assert.equal(results[1].properties.evidence.reason,'unanalysed-implementation')
  const cli=JSON.parse(w.invoke('export','--format','sarif').stdout)
  assert.deepEqual(cli,sarif)
  const other=workspace(t)
  assert.equal((await other.call('export',{format:'sarif'})).runs[0].results[0].properties.truth,'UNKNOWN')
})

test('P04 hostile names stay literal in Markdown, Mermaid and artifact URIs',async t=>{
  const file='src/[x]" | 你好 `<tag>%%.js'
  const w=workspace(t,{[file]:"import 'node:fs'"})
  w.pin({schema:4,modules:{core:'src'},rules:[{id:'exports',kind:'entrypoints',module:'core',paths:[file]}],
    forbidImports:{blocked:{from:'src/**',to:'node:fs'}}})
  await w.call('sync',{policy:w.policy})
  const md=await w.call('export',{...full,format:'md'})
  assert(!md.includes('<tag>') && !md.includes('[x]" |'))
  const chart=await w.call('export',{format:'mermaid'})
  assert(!chart.includes('<tag>') && !chart.includes('[x]"'))
  const uri=(await w.call('export',{format:'sarif'})).runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri
  assert.equal(decodeURIComponent(uri),file)
  assert(!/["<> ]/.test(uri))
})

test('P04 incomplete proposals never become diagram arrows or business notes',async t=>{
  const w=await closure(t,{approve:false})
  await w.vote('claim propose',w.author,'pending',{id:'enter',site:1,condition:'if invoked',reason:'observed call'})
  const report=await w.call('export',full)
  assert(report.unknown.pending.some(t=>t.status==='proposed'))
  assert.deepEqual(report.diagrams[2].edges,[])
  assert.deepEqual(report.knowledge,[])
  const md=await w.call('export',{kind:'data',format:'md'})
  assert(md.includes('待分析') && md.includes('UNKNOWN'))
  assert(!md.includes('observed call'))
  w.put('src/domain/store.js',pathFiles['src/domain/store.js'].replace('stock =','db ='))
  await w.call('sync')
  const next=await w.call('export',full)
  assert.equal(next.architecture.declarations.find(d=>d.type==='entity').status,'unknown')
  assert.equal(next.check.truth,'UNKNOWN')
})
