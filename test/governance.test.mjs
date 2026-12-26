import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import { join } from 'node:path'
import { workspace } from './workspace.mjs'
import { project } from './helpers.mjs'
import { cyclicEdges } from '../src/architecture.mjs'
import cases from '../eval/m3/cases.json' with {type:'json'}
import { fixture, score } from '../eval/m3/rules.mjs'

test('G01–03 frozen truth, witnesses and required variants',async t=>{
  for (const c of cases) {
    const {files,policy} = fixture(c)
    const w=workspace(t,files)
    if (policy) w.pin(policy)
    const args = policy ? {policy:w.policy} : {}
    const check = await w.call('check',args)
    score(c,check)
    assert.deepEqual(check,await w.call('check',{...args,view:check.view}))
    const report = await w.call('export',{view:check.view})
    assert.deepEqual(report.check.rules,check.rules)
  }
})

test('G01 self-policy blocks the real offending line of each independent rule',async t=>{
  const w=workspace(t)
  fs.cpSync(join(project,'src'),join(w.root,'src'),{recursive:true})
  w.put('package.json',fs.readFileSync(join(project,'package.json')))
  w.pin(JSON.parse(fs.readFileSync(join(project,'invaria.json'))))
  const clean = await w.call('check',{policy:w.policy})
  assert.equal(clean.truth,'TRUE',JSON.stringify(clean.rules.filter(r=>r.truth!=='TRUE')))
  const probes={
    databaseOwner:['src/util.mjs','node:sqlite'],
    independentOperations:['src/ops/claims.mjs','./graph.mjs'],
    neutralLanguages:['src/languages/javascript.mjs','../frameworks/index.mjs'],
    headlessGovernance:['src/knowledge.mjs','./tools.mjs']
  }
  assert.deepEqual(clean.rules.map(r=>r.ruleId),Object.keys(probes).sort())
  for (const [id,[file,request]] of Object.entries(probes)) {
    const body = fs.readFileSync(join(w.root,file),'utf8')
    if (id==='neutralLanguages') w.put('src/frameworks/index.mjs','export {}')
    w.put(file,"import '"+request+"'\n"+body)
    const r=await w.call('check')
    assert.equal(r.truth,'FALSE')
    const hits=r.rules.filter(x=>x.truth==='FALSE')
    assert.deepEqual(hits.map(x=>x.ruleId),[id])
    assert.deepEqual(hits[0].witnesses.map(x=>[x.file,x.span[0],x.request]),[[file,1,request]])
    w.put(file,body)
    if (id==='neutralLanguages') fs.unlinkSync(join(w.root,'src/frameworks/index.mjs'))
    assert.equal((await w.call('check')).truth,'TRUE')
  }
})

test('G02 a diagnostic graph cannot narrow a gate or invent semantic variants',async t=>{
  const {files,policy}=fixture({rule:'forbidImports',edit:'ui/start:@port',profiles:'both'})
  policy.rules=[{kind:'ownerWrite',entity:'missing',id:'ownership'}]
  const w=workspace(t,files)
  w.pin(policy)
  const r=await w.call('check',{policy:w.policy})
  const graph=await w.call('graph',{variant:'mobile'})
  const hit=r.rules.find(x=>x.variant==='mobile' && x.ruleId==='probe').witnesses[0]
  assert(graph.edges.some(e=>e.id===hit.id && e.basis==='policy-alias'))
  assert.equal((await w.call('export',{variant:'default'})).check.truth,'FALSE')
  assert.equal(r.rules.find(x=>x.variant==='mobile' && x.ruleId==='ownership').truth,'UNKNOWN')
  assert.equal((await w.call('coverage')).dependencies[0].count,3)
  await assert.rejects(w.call('graph',{variant:'constructor'}),{code:'INVALID_VARIANT'})
  await assert.rejects(w.call('check',{variant:'default'}),{code:'INVALID_INPUT'})
})

test('G02 nonexistent, unassigned and ambiguous paths stay visible',async t=>{
  const {files,policy}=fixture({rule:'entrypoints'})
  const w=workspace(t,files)
  w.pin(policy)
  w.put('src/domain/data.json','{}')
  w.put('src/app/service.js',"import '../domain/data.json'")
  const r=await w.call('check',{policy:w.policy})
  assert.equal(r.truth,'FALSE')
  assert.equal(r.rules[0].witnesses[0].basis,'metadata')
  w.put('src/app/service.js',"import '../domain/api'")
  w.put('src/domain/api.ts','export const flag = 1')
  const next=await w.call('check')
  assert.equal(next.truth,'UNKNOWN')
  assert.deepEqual(next.rules[0].gaps[0].candidates,['src/domain/api.ts','src/domain/api.js'])
  w.put('src/app/service.js',"import 'fs'")
  w.pin({schema:4,forbidImports:{bad:{from:'src/app/**',to:'node:fs'}}})
  assert.equal((await w.call('check')).truth,'FALSE')
})

test('G02 malformed rules, overlapping levels, untrusted variant fields and duplicate variants are invalid',async t=>{
  const w=workspace(t)
  for (const spec of [
    {kind:'layers',order:[['app'],['app']]},
    {kind:'layers',order:[['app'],[]]},
    {kind:'layers',order:[['app'],['db']],adjacent:'no'},
    {kind:'forbidDependency',from:'app',to:'app'},
    {kind:'entrypoints',module:'app',paths:[]},
    {kind:'onlyImports',from:'src/**',allow:['../external']},
    {kind:'noCycles',exclude:'src/**'}
  ]) {
    w.pin({schema:4,rules:[{id:'x',...spec}]})
    await assert.rejects(w.call('check',{policy:w.policy}),{code:'INVALID_POLICY'})
  }
  for (const item of [
    {variants:{mobile:{aliases:{'@db':'../db'}}}},
    {variants:{mobile:{aliases:{},ignore:['ui/']}}},
    {requiredVariants:['a','a']}
  ]) {
    w.pin({schema:4,...item})
    await assert.rejects(w.call('check',{policy:w.policy}))
  }
})

test('G01 each cross-module SCC edge has a witness and intercomponent edges are excluded',()=>{
  const graph = ['ab','ba','aa','bc','cd','dc','ed','de','ef','gh','hg','gi','ji','jk']
  const edges = graph.map(([sourceModule,targetModule])=>({sourceModule,targetModule}))
  const hits=cyclicEdges(edges)
  assert.deepEqual(hits.map(e=>e.sourceModule+e.targetModule),['ab','ba','cd','dc','ed','de','gh','hg'])
  assert.deepEqual(hits[3].cycleMembers,['c','d','e'])
  assert.deepEqual(cyclicEdges(Array.from({length:20000},(_,i)=>({sourceModule:i,targetModule:i+1}))),[])
})

test('G02 policy aliases, anchors, coverage, gate and graph use a single resolution profile',async t=>{
  const {files,policy}=fixture({rule:'forbidImports',edit:'ui/start:@port',profiles:'both'})
  const file='src/ui/start.js'
  const w=workspace(t,files)
  w.pin(policy)
  const check=await w.call('check',{policy:w.policy})
  for (const variant of ['default','mobile']) {
    const {items}=await w.call('anchors',{file,variant,role:'import'})
    const [link]=items[0].dependencies
    assert.equal(link.basis,'policy-alias')
    assert.equal(link.target,policy.variants[variant].aliases['@port'])
    const graph=await w.call('graph',{variant})
    assert(graph.edges.some(e=>e.id===link.id))
    if (variant==='mobile') assert.equal(check.rules[1].witnesses[0].id,link.id)
    const scope=await w.call('coverage',{variant})
    assert.equal(scope.variant,variant)
    assert.deepEqual(scope.dependencies,[{state:'resolved',count:3}])
    if (variant==='mobile') assert.deepEqual(scope.semantics.claims,[])
  }
  for (const name of ['anchors','coverage']) {
    await assert.rejects(w.call(name,{variant:'undefined',...(name==='anchors' && {file})}),{code:'INVALID_VARIANT'})
  }
  w.put(file,"import 'fs'")
  w.pin({schema:4,variants:{default:{aliases:{fs:'src/app/service.js'}}}})
  await assert.rejects(w.call('check'),{code:'INVALID_POLICY'})
  w.pin({schema:4,forbidImports:{builtin:{from:file,to:'node:fs'}}})
  const result=await w.call('check')
  assert.equal(result.truth,'FALSE')
  const builtin=(await w.call('anchors',{file})).items[0].dependencies[0]
  assert.deepEqual(builtin,result.rules[0].witnesses[0])
})

test('G02 no vacuous public boundary or unrelated syntax gap in a closed direction',async t=>{
  const {files,policy}=fixture({rule:'forbidDependency'})
  const w=workspace(t,files)
  w.pin(policy)
  w.put('src/ui/new.js','function {')
  assert.equal((await w.call('check',{policy:w.policy})).truth,'TRUE')
  w.put('src/domain/new.js','function {')
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  const only=workspace(t,{'src/api.js':'export {}'})
  only.pin({schema:4,modules:{app:'src'},rules:[{id:'api',kind:'entrypoints',module:'app',paths:['src/api.js']}]})
  const row=(await only.call('check',{policy:only.policy})).rules[0]
  assert.equal(row.truth,'UNKNOWN')
  assert.deepEqual(row.gaps,[{reason:'empty-comparison'}])
})

test('P04 real paths sharing graph prefixes cannot masquerade as symbols or builtins',async t=>{
  const file='symbol:entry.js', dep='node:service.js'
  const w=workspace(t,{[file]:"import './node:service.js'\nimport 'node:fs'",[dep]:"import './file:end.js'",'file:end.js':'export {}'})
  w.pin({schema:4,forbidImports:{guard:{from:'**',to:'node:service.js'}}})
  const r=await w.call('check',{policy:w.policy})
  assert.equal(r.truth,'TRUE')
  const graph=await w.call('graph',{from:'file:'+file,to:'file:file:end.js'})
  assert.equal(graph.pathTruth,'TRUE')
  assert.equal(graph.edges[0].to,'file:'+dep)
  assert.equal((await w.call('graph',{from:'file:'+file,to:'node:fs'})).pathTruth,'TRUE')
  assert.deepEqual((await w.call('refs',{target:dep})).items.map(e=>e.id),graph.path.slice(0,1))
  assert.equal((await w.call('graph',{from:file,to:dep})).pathTruth,'UNKNOWN')
})
