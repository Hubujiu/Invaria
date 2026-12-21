// Synthetic Git history of real source edits, verified in two CLI processes.
// Only the fixed, reviewed test fixture is executable. No signing key is used.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hash, json, snapshot } from '../../snapshot.mjs'
import { compile } from '../../model.mjs'
import { verificationInputs } from '../../contracts.mjs'
import { root, repository } from '../../test/fixture.mjs'
import { replay } from '../../test/replay.mjs'
import { trustedFixtures, sourcePatches, observeFixture, verifier, api } from './cases.mjs'

const out=path.join(root,'output/contracts')
const work=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-contracts-'))
const repo=path.join(work,'repo')
const {commit,git}=repository(repo)
const {build,proofs,observations}=trustedFixtures()
const {save,check,load,invoke,results,isolated}=replay(out,work,repo)
const revisions={}, scenarios={}
try {
  for(const scenario of Object.keys(sourcePatches))
    assert.deepEqual(observeFixture(scenario),observations[scenario],scenario)
  fs.mkdirSync(path.join(repo,'invaria.tests'))
  const base=build(), guide=JSON.parse(base.guide)
  const model=compile(base)
  for(const m of model.modules)guide[m.id].digest=m.digest
  const receipt=id=>{
    const subject=hash(JSON.stringify(['invaria.subject/v1','retry',verificationInputs(build(id))]))
    assert(proofs[subject],id)
    return {[subject]:proofs[subject]}
  }
  const proof=id=>json({...receipt('good'),...receipt(id)})
  const tag=(name,changes)=>{revisions[name]=commit(name,changes)}
  tag('good',{'invaria.json':base.policy,'guide.json':json(guide),...base.tests,'invaria.proofs.json':proof('good')})
  assert.deepEqual(snapshot(repo).sources,base.sources)
  for(const [id,patch] of Object.entries(sourcePatches))if(id!=='good') {
    git('switch','-q','--detach','good')
    tag(id,{...patch,[verifier]:build(id).tests[verifier],'invaria.proofs.json':proof(id)})
  }
  git('switch','-q','--detach','good')
  tag('pending',sourcePatches.retry)
  git('switch','-q','--detach','retry')
  const relaxed=JSON.parse(base.policy)
  delete relaxed.contracts
  tag('relaxed',{'invaria.json':json(relaxed)})
  assert.equal(git('diff','--name-only','retry','relaxed'),'invaria.json')
  git('switch','-q','--detach','retry')
  tag('fixed',{[api]:base.sources[api],'invaria.proofs.json':proof('good')})
  git('switch','-q','main')
  git('bundle','create',path.join(work,'contracts.bundle'),'--all')
  const bundle=fs.readFileSync(path.join(work,'contracts.bundle'))
  save('contracts.bundle',bundle)
  for(const [name,rule,line,status='violation'] of [
    ['good'],['order_read','DEPENDENCY',1],['signature','SIGNATURE',5],['catalog_write','OWNER_WRITE',6],
    ['retry','TEST_FAILED',5],['helper','TEST_FAILED',5],['formatting'],['test_edit'],
    ['pending','TEST_REQUIRED',5,'unknown'],['relaxed','TEST_FAILED',5],['fixed']
  ]) {
    const args=name==='good'?['check']:['pr','--base',['relaxed','fixed'].includes(name)?'retry':'good']
    const exit=rule?1:name==='test_edit'?3:0
    const verdict=check(name,exit,...args,'--head',name)
    assert.deepEqual(verdict.diagnostics.map(d=>[d.rule,d.line,d.status]),rule?[[rule,line,status]]:[])
    const m=load(name)
    assert.equal(m.compiler,verdict.compiler)
    if(name==='fixed')assert.equal(verdict.pr.fixed[0].rule,'TEST_FAILED')
    if(name==='relaxed') {
      assert.deepEqual(verdict.pr.retained,[verdict.diagnostics[0].id])
      assert.deepEqual(verdict.pr.policy.candidate,[])
    }
    if(name!=='good')assert.equal(verdict.pr.policy.requiresApproval,['test_edit','relaxed'].includes(name))
    scenarios[name]={exit,rule,verification:m.contracts[0].verification.state,subject:m.contracts[0].verification.subject}
  }
  const reader=(name,exit,project,...args)=>JSON.parse(invoke(name,exit,[...args,'--model',path.join(out,project,'model.json')]))
  const changes=reader('changes',1,'helper','changes')
  assert.deepEqual(changes.entities,['stock'])
  assert.deepEqual(changes.required,['retry'])
  save('changes.json',json(changes))
  const manifest=JSON.parse(invoke('requests',1,['contracts','--head','pending']))
  assert.equal(manifest.contracts[0].verification.subject,scenarios.retry.subject)
  const underBase=JSON.parse(invoke('requests_base',3,['contracts','--base','good','--head','test_edit']))
  assert.equal(underBase.contracts[0].verification.subject,scenarios.good.subject)
  assert.notEqual(underBase.contracts[0].verification.subject,load('test_edit').pr.policy.contracts[0].verification.subject)
  const waived=JSON.parse(invoke('requests_relaxed',1,['contracts','--base','retry','--head','relaxed']))
  assert.equal(waived.contracts[0].verification.state,'failed')
  assert.equal(waived.contracts[0].verification.subject,scenarios.retry.subject)
  save('requests.json',json(manifest))
  const found=reader('discover',0,'good','find','同一订单重试','--limit','1')
  assert.equal(found.rows[0].id,api+'#reserve')
  save('discovery.json',json(found))
  const report={compiler:model.compiler,isolated,revisions,bundle:hash(bundle),observations,scenarios,results}
  save('report.json',json(report))
  console.log('PASS signed verifier, dependency and signature history, '+results.length+' CLI pairs')
} finally { fs.rmSync(work,{recursive:true,force:true}) }
