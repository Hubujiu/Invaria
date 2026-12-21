import assert from 'node:assert/strict'
import path from 'node:path'
import { root } from './inputs.mjs'
import { compile } from '../model.mjs'
import { review } from '../pr.mjs'
import { extract } from '../facts.mjs'
import { snapshot, json } from '../snapshot.mjs'
import { sarif } from '../report.mjs'
import { verdict, release } from '../verdict.mjs'
import { navigatorFor } from '../query.mjs'
import { contractManifest } from '../contracts.mjs'
import { additional, variations, variants } from '../test/variations.mjs'
import { fixture, projects } from '../test/boundary-cases.mjs'
import { policies } from './policies.mjs'
import { trustedFixtures, observeFixture, sourcePatches } from './stock/cases.mjs'
import { sameMembers } from './oracle.mjs'
import { handles } from './handles.mjs'
import { programChecks } from './programs.mjs'
import { tsDispatch } from './ts-dispatch.mjs'
import { csharp } from './csharp.mjs'
import { pythonDispatch } from './python-dispatch.mjs'
import { lifetimes } from './lifetimes.mjs'
import { drizzleAudit } from './drizzle-audit.mjs'
import { goMethods } from '../test/go-method-runtime.mjs'
import { buildChanges } from '../test/policy-builds.mjs'

function location(d) {
  return d.rule+'@'+d.file+':'+d.line+':'+d.column+(d.variant?'#'+d.variant:'')
}
function sarifSite(row) {
  const {artifactLocation:{uri},region:{startLine:line,startColumn:column}}=row.locations[0].physicalLocation
  return location({rule:row.ruleId,file:decodeURIComponent(uri),line,column,variant:row.properties.variant})
}

export function gateObservation(model,schema) {
  assert.equal(model.schema,schema)
  assert.equal(model.compiler,release)
  const {exit,status,diagnostics}=verdict(model),{pr}=model
  const [run]=sarif(model).runs
  assert.equal(run.tool.driver.semanticVersion,release)
  assert.equal(run.properties.exitCode,exit)
  assert.equal(run.properties.status,status)
  assert.equal(run.properties.requiresApproval,!!pr?.policy.requiresApproval)
  const trusted=run.results.filter(r=>r.properties.scope==='trusted')
  const other=run.results.filter(r=>r.properties.scope==='proposal')
  assert.equal(trusted.length+other.length,run.results.length)
  assert.deepEqual(trusted.map(sarifSite),diagnostics.map(location))
  const fail=[],unknown=[]
  for(const d of diagnostics) {
    assert(['violation','unknown'].includes(d.status))
    const bucket=d.status==='unknown'?unknown:fail
    bucket.push(location(d))
  }
  const out={exit,fail:fail.sort(),unknown:unknown.sort()}
  if(pr) {
    assert.equal(pr.policy.changed,pr.policy.requiresApproval)
    assert.equal(pr.policy.requiresApproval,other.length>0)
    assert.equal(run.properties.fixed,pr.fixed.length)
    const prior=new Set(pr.retained.map(d=>d.id))
    sameMembers('PR finding identities',diagnostics.map(d=>d.id),[...pr.added,...pr.retained].map(d=>d.id))
    for(const [i,row] of trusted.entries())
      assert.equal(row.baselineState,prior.has(diagnostics[i].id)?'unchanged':'new')
    if(pr.policy.requiresApproval && !pr.policy.error) {
      // A finding shared by both policies is emitted once, as trusted.
      // Also check its coordinates so a reused identifier cannot hide a move.
      const primary=new Map(diagnostics.map(d=>[d.id,location(d)])),extra=[]
      for(const finding of pr.policy.candidate) {
        if(primary.has(finding.id))assert.equal(location(finding),primary.get(finding.id))
        else extra.push(location(finding))
      }
      assert.deepEqual(extra.sort(),other.filter(r=>r.ruleId!=='POLICY_REVIEW').map(sarifSite).sort())
    }
    Object.assign(out,{pr:[pr.added.length,pr.retained.length,pr.fixed.length],
      files:pr.patches.map(p=>p.file),review:pr.policy.requiresApproval,proposal:other.map(sarifSite).sort()})
  }
  const reason=model.contracts?.[0]?.verification?.reason
  if(reason)out.reason=reason
  if(model.checks&&model.contracts?.[0]?.verification) {
    const builds=[model,...model.variants].map(view=>view.contracts[0].verification)
    assert.equal(new Set(builds.map(v=>v.subject)).size,model.checks.length)
    out.builds=builds.map(v=>[v.variant,v.state,v.reason??v.results])
  }
  return out
}

function samples(id,spec) {
  const file=spec.file.startsWith('src/')?spec.file:'src/orders/'+spec.file
  if(projects.includes(id)) {
    const f=fixture(id)
    assert.equal(f.file,file)
    return {input:f.input,file,direct:f.bad,uncertain:f.unknown}
  }
  const input=snapshot(path.join(root,'examples/polyglot',id))
  const body=input.sources[file]
  assert(body,file+' is missing from '+id)
  return {input,file,...(additional.includes(id)?variations(id,body):variants(file,body))}
}

function navigate(model,query) {
  const nav=navigatorFor(model)
  const [match]=nav.find({query,limit:1}).rows
  assert.equal(match?.reason,'documentation')
  assert.equal(match.routes.length,1)
  const request=match.routes[0]
  assert.equal(request.entity,'stock')
  assert.equal(request.entry,match.id)
  assert(request.entry.endsWith('#Reserve'))
  const result=nav.route({...request,includeSource:false})
  assert.equal(result.owner,'inventory')
  assert.equal(result.exit,0)
  const at=result.sites.find(s=>s.label==='ENTRY'),write=result.sites.find(s=>s.label.startsWith('WRITE'))
  assert.equal(at.line,match.line)
  assert.equal(at.file,match.id.split('#')[0])
  assert.equal(nav.read({file:write.file,line:write.line,lines:1}).line,write.line)
  return {query,entry:at.file+':'+at.line+':'+at.column,write:write.file+':'+write.line}
}

function policyObservation(model){
  const {exit,requiresApproval,valid,baselineOnly,examples=[],counts,rows}=navigatorFor(model).changes({policy:true,limit:30})
  assert(requiresApproval)
  assert.deepEqual(sarif(model).runs[0].properties.policyChanges,counts)
  const unmatched=examples.map(id=>model.diagnostics.find(d=>d.id===id).rule)
  return {exit,valid,baselineOnly:baselineOnly??null,unmatched,
    counts:[counts.widened,counts.narrowed,counts.changed],rows:rows.map(r=>[r.kind,r.subject])}
}

export function matrix(manifest,record) {
  const gate=m=>gateObservation(m,manifest.modelSchema)
  const selected=new Map()
  handles(record,gate)
  goMethods(record,gate)
  drizzleAudit(record)
  lifetimes(record)
  pythonDispatch(record,gate)
  csharp(record,gate)
  tsDispatch(record)
  programChecks(record,gate)
  for(const [name,samples] of Object.entries(buildChanges)){
    const m=review(...samples())
    record('policy/'+name,gate(m))
    record('navigation/policy-'+name,policyObservation(m))
  }
  for(const [id,model] of policies()){
    record('policy/'+id,gate(model))
    if(model.pr?.policy.changed)record('navigation/policy-'+id,policyObservation(model))
    if(['public','direct'].includes(id))selected.set(id,model)
  }
  const {build,observations}=trustedFixtures()
  sameMembers('signed cases',Object.keys(sourcePatches),Object.keys(manifest.stock))
  for(const id of Object.keys(sourcePatches)){
    const observation=observeFixture(id)
    assert.deepEqual(observation,observations[id],'Outdated test fixture '+id)
    const m=review(build(),build(id))
    if(id==='test_edit')record('navigation/policy-verifier',policyObservation(m))
    const v=m.contracts[0].verification
    const failed=Object.keys(observation.results).filter(k=>observation.results[k]==='fail')
    assert.deepEqual(v.assertions,Object.keys(observation.results))
    assert.deepEqual(v.results,Object.values(observation.results))
    assert.equal(v.state,failed.length?'failed':'passed')
    if(id==='test_edit') {
      const candidate=m.pr.policy.contracts[0].verification
      assert.notEqual(candidate.subject,v.subject)
      assert.equal(candidate.state,'passed')
      assert(m.pr.policy.tests[0].hunks.length)
    }
    record('stock/'+id,{...gate(m),quantities:observation.quantities,failed})
    if(['good','catalog_write','helper'].includes(id))selected.set(id,m)
  }
  for(const [id,spec] of Object.entries(manifest.projects)) {
    const key='project/'+id+'/'
    const {input,file,direct,uncertain}=samples(id,spec)
    const changed=body=>({...input,sources:{...input.sources,[file]:body}})
    assert(direct!==uncertain && direct!==input.sources[file] && uncertain!==input.sources[file])
    const facts=extract(input.sources,input.analysis,input.sourceRoots)
    const model=compile(input,facts)
    const coverage=navigatorFor(model).coverage({limit:30})
    assert.equal(coverage.missingEntries,0)
    assert.equal(coverage.rows.reduce((n,c)=>n+c.writePaths,0),1)
    record(key+'public',gate(model),{adapters:coverage.rows.map(c=>c.adapter).sort()})
    record(key+'direct',gate(compile(changed(direct))))
    const unknown=compile(changed(uncertain))
    record(key+'unknown',gate(unknown))
    if(id==='dispatch')selected.set('possible',unknown)
    const pin=signature=>compile({...input,policy:json({...JSON.parse(input.policy),
      contracts:{reserve:{entity:'stock',entry:'Reserve',signature}}})},facts)
    const {signature,kind}=contractManifest(model).entries[0]
    record(key+'pin',{...gate(pin(spec.signature)),signature,kind})
    record(key+'drift',gate(pin('incompatible-declaration')))
    record(key+'navigate',navigate(model,spec.query??'预留库存'))
    if(id==='native') {
      const bad=changed(direct)
      const proposed={...bad,analysis:fixture(id).relaxation['invaria.analysis.json']}
      record('navigation/policy-build',policyObservation(review(bad,proposed)))
    }
  }
  return Object.fromEntries(selected)
}
