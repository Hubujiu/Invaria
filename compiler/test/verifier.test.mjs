import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {generateKeyPairSync} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {contractManifest} from '../contracts.mjs'
import {compile} from '../model.mjs'
import {review} from '../pr.mjs'
import {json} from '../snapshot.mjs'
import {selectVariant,verdict} from '../verdict.mjs'
import {navigatorFor} from '../query.mjs'
import {signObservation} from '../../integrations/verifier/sign.mjs'
import {specimen} from '../eval/stock/cases.mjs'
import {trustedNative} from '../eval/stock/native.mjs'
import {root} from './fixture.mjs'

// Fresh test authority. The observation is a protocol test. Business results
// come separately from the closed, executable fixtures in eval/stock.
const key=generateKeyPairSync('ed25519')
const input=specimen('good',key.publicKey.export({format:'der',type:'spki'}).toString('base64'))
const model=compile(input)
const request=contractManifest(model)
const {subject}=request.contracts[0].verification
const observation={contract:'retry',subject,results:{restore:'pass',initial:'pass',mismatch:'pass',idempotent:'fail'},
  measurements:{initial:[12,12],idempotent:[9,6]}}
const sign=(o=observation,m=request,k=key.privateKey)=>signObservation(m,o,k)
const check=proofs=>compile({...input,proofs},model.facts)
const verify=proof=>check(json({[subject]:proof})).contracts[0].verification
test('standalone verifier reads only the key on FD 3 and signs the declared assertion order',t=>{
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-verifier-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}))
  fs.writeFileSync(path.join(cwd,'request.json'),json(request))
  const run=(data,k=key.privateKey)=>{
    fs.writeFileSync(path.join(cwd,'observed.json'),data)
    return spawnSync('/bin/sh',['-c','exec "$1" "$2" request.json observed.json 3<&0','sign',process.execPath,
      path.join(root,'integrations/verifier/sign.mjs')],{cwd,encoding:'utf8',timeout:10000,
      env:{PATH:'/missing'},input:k.export({format:'pem',type:'pkcs8'})})
  }
  const good=run(json(observation))
  assert.equal(good.status,0,good.stderr)
  assert.equal(good.stderr,'')
  assert.deepEqual(JSON.parse(good.stdout),sign())
  const verified=check(good.stdout)
  assert.deepEqual(verified.diagnostics.map(d=>d.rule),['TEST_FAILED'])
  const v=verified.contracts[0].verification
  assert.deepEqual(v.results,['pass','fail','pass','pass'])
  assert.deepEqual(v.measurements,[[12,12],[9,6],null,null])
  for(const bad of [
    run(json(observation),generateKeyPairSync('ed25519').privateKey),
    run(json({...observation,results:{}})),
    run(json(observation).replace('"retry"','"retry", "contr\\u0061ct":"retry"')),
    run(json({...observation,subject:'1'.repeat(64)}))
  ]){
    assert.equal(bad.status,2)
    assert.equal(bad.stdout,'')
    assert.match(bad.stderr,/Verifier:/)
    assert.doesNotMatch(bad.stderr,/PRIVATE KEY/)
  }
})
test('manifest binding, complete observations and consistent optional integer measurements are mandatory',()=>{
  const {results}=observation
  for(const o of [
    {...observation,extra:true},{...observation,contract:'other'},{...observation,variant:'default'},
    {...observation,results:{...results,idempotent:'skip'}},{...observation,results:{...results,novel:'pass'}},
    ...[{},[],null,{unknown:[1,1]},{initial:[1,2]},{idempotent:[9,9]},{initial:['9','9']},
      {initial:[9.1,9.1]},{initial:[1e30,1e30]},{initial:[9,9,9]}].map(measurements=>({...observation,measurements}))
  ])assert.throws(()=>sign(o))
  for(const change of [m=>{m.verificationInputs.sources='1'.repeat(64)},m=>{m.contracts.push(m.contracts[0])},
    m=>{m.contracts[0].verification.reason='missing-test'},m=>{m.verificationInputs.roots=['other']}]){
    const m=structuredClone(request)
    change(m)
    assert.throws(()=>sign(observation,m))
  }
  const pass={...observation,results:{...results,idempotent:'pass'},measurements:undefined}
  assert.equal(verdict(check(json(sign(pass)))).exit,0)
  assert.equal(verify({...sign(pass)[subject],measurements:[[12,12],null,null,null]}).reason,'invalid-proof')
})
test('invalid envelopes are review findings and cannot inject an unsigned value into the model',()=>{
  const {measurements,...plain}=sign()[subject]
  for(const proof of [null,[],false,1,plain,{...plain,measurements:[[12,12],[9,7],null,null]},
      {...plain,measurements:[true,true,true,true]}, {...plain,measurements,extra:'field'}]) {
    const v=verify(proof)
    assert.equal(v.reason,'invalid-proof')
    assert(!v.results&&!v.measurements)
  }
  for(const proofs of ['null','[1]','{','{"q":1,"q":2}']) {
    const m=check(proofs)
    assert.equal(verdict(m).exit,1)
    assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.status]),[['TEST_REQUIRED','unknown']])
    assert.equal(m.contracts[0].verification.reason,'invalid-proof')
  }
})
test('the same stock operation under different macros cannot share a receipt or an explanation',()=>{
  const {build}=trustedNative(),input=build(true)
  const m=compile({...input,proofs:'{}'})
  const a=m.contracts[0].verification,b=m.variants[0].contracts[0].verification
  assert.notEqual(a.subject,b.subject)
  assert.deepEqual(m.diagnostics.map(d=>d.variant),['default','fast'])
  const fast=selectVariant(m,'fast')
  assert.equal(selectVariant(fast,'default'),m)
  for(const view of [m,fast]) {
    const nav=navigatorFor(view)
    for(const [i,d] of m.diagnostics.entries()){
      const detail=nav.explain({id:d.id})
      assert.equal(detail.findingVariant,d.variant)
      assert.equal(detail.contract.verification.subject,[a.subject,b.subject][i])
    }
  }
  const changed=review(build(),input)
  assert.deepEqual(changed.checks.map(c=>c.verification[0].state),['passed','failed'])
  const nav=navigatorFor(changed)
  assert.deepEqual(nav.explain({id:changed.diagnostics[0].id}).contract.verification.measurements,[null,[9,8]])
  const policy=JSON.parse(input.policy)
  delete policy.contracts
  const same={...input,policy:json(policy),tests:{}}
  const proposed=review(same,input)
  assert.equal(verdict(proposed).exit,1)
  const [{id,variant}]=proposed.pr.policy.candidate
  assert.equal(variant,'fast')
  assert.equal(navigatorFor(proposed).explain({id}).contract.verification.state,'failed')
})
