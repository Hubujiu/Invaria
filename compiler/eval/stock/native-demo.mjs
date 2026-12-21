// A second history exercises a contract on independently compiled variants.
// No native program runs as part of this PR comparison.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {hash,json} from '../../snapshot.mjs'
import {compile} from '../../model.mjs'
import {root,repository} from '../../test/fixture.mjs'
import {fixture} from '../../test/boundary-cases.mjs'
import {replay} from '../../test/replay.mjs'
import {trustedNative,hold} from './native.mjs'

const out=path.join(root,'output/contracts')
const work=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-builds-'))
const repo=path.join(work,'repo')
const {commit,git}=repository(repo,fixture('native').dir)
const {save,check,load,invoke,results,isolated}=replay(out,work,repo)
const {proofs,build,observations}=trustedNative()
const revisions={},scenarios={}
try {
  const input=build(),changed=build(true),model=compile(input),next=compile(changed)
  const guide=JSON.parse(input.guide)
  for(const m of model.modules)guide[m.id].digest=m.digest
  const subject=m=>m.contracts[0].verification.subject
  const pick=(...models)=>json(Object.fromEntries(models.map(m=>[subject(m),proofs[subject(m)]])))
  const [fast]=next.variants
  fs.mkdirSync(path.join(repo,'invaria.tests'))
  const tag=(id,files)=>{revisions[id]=commit(id,files)}
  tag('native_good',{'guide.json':json(guide),'invaria.json':input.policy,...input.tests,
    'invaria.proofs.json':pick(model,...model.variants)})
  tag('native_pending',{[hold]:changed.sources[hold],'invaria.proofs.json':pick(next)})
  tag('native_replay',{'invaria.proofs.json':json({[subject(next)]:proofs[subject(next)],
    [subject(fast)]:proofs[subject(next)]})})
  git('switch','-q','--detach','native_pending')
  tag('native_fast',{'invaria.proofs.json':pick(next,fast)})
  tag('native_fixed',{[hold]:input.sources[hold],'invaria.proofs.json':pick(model,...model.variants)})
  git('switch','-q','main')
  git('bundle','create',path.join(work,'native-contracts.bundle'),'--all')
  const bundle=fs.readFileSync(path.join(work,'native-contracts.bundle'))
  save('native-contracts.bundle',bundle)
  for(const [name,rule,reason] of [['native_good'],['native_pending','TEST_REQUIRED','missing-proof'],
    ['native_replay','TEST_REQUIRED','invalid-proof'],['native_fast','TEST_FAILED'],['native_fixed']]) {
    const args=name==='native_good'?['check']:['pr','--base',name==='native_fixed'?'native_fast':'native_good']
    const exit=rule?1:0
    const v=check(name,exit,...args,'--head',name)
    const m=load(name)
    assert.deepEqual(v.diagnostics.map(d=>[d.rule,d.variant,d.line]),rule?[[rule,'fast',14]]:[])
    if(name==='native_fixed')assert.equal(v.pr.fixed[0].variant,'fast')
    const verification=[m,...m.variants].map(view=>{
      const {variant,state,reason,subject}=view.contracts[0].verification
      return {variant,state,reason,subject}
    })
    assert.equal(verification[0].state,'passed')
    assert.equal(verification[1].reason,reason)
    assert.notEqual(verification[0].subject,verification[1].subject)
    scenarios[name]={exit,rule,verification}
  }
  const trusted=JSON.parse(invoke('native_requests',1,['contracts','--base','native_good','--head','native_pending']))
  const cached=JSON.parse(invoke('native_cached',1,['contracts','--model',path.join(out,'native_pending','model.json')]))
  assert.deepEqual(trusted,cached)
  assert.equal(subject(trusted),subject(next))
  assert.equal(subject(trusted.variants[0]),subject(fast))
  save('native-requests.json',json(trusted))
  save('native-report.json',json({compiler:model.compiler,isolated,revisions,bundle:hash(bundle),observations,scenarios,results}))
  console.log('PASS separate native approval subjects, copied receipt refused, fast-only failure, '+results.length+' CLI pairs')
}finally{fs.rmSync(work,{recursive:true,force:true})}
