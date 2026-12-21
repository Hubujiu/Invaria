import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { review } from '../pr.mjs'
import { summary, sarif } from '../report.mjs'
import { verdict } from '../verdict.mjs'
import { navigatorFor } from '../query.mjs'
import { json } from '../snapshot.mjs'
import { policyDiff } from '../policy-diff.mjs'
import { base, trustedFixtures, verifier } from '../eval/stock/cases.mjs'
import { checkout, direct, relax } from './fixture.mjs'
import { fixture } from './boundary-cases.mjs'

const settings=JSON.parse(base.policy)
const change=edit=>({...base,policy:json({...settings,...edit})})
const bypass={...base,sources:{...base.sources,[checkout]:direct}}
const effects=(model,params={})=>navigatorFor(model).changes({policy:true,...params})
const brief=row=>[row.kind,row.effect,row.subject,row.before,row.after]

test('absorbing the order directory cannot hide a retained baseline diagnostic',()=>{
  const model=review(bypass,{...bypass,policy:relax(bypass.policy)})
  const nav=navigatorFor(model),page=effects(model,{limit:1})
  assert.equal(verdict(model).exit,1)
  assert.deepEqual([page.total,page.next,page.requiresApproval,page.baselineOnly],[2,1,true,1])
  assert.equal(model.pr.policy.candidate.length,0)
  assert.deepEqual(page.examples,[model.pr.retained[0].id])
  assert.equal(nav.explain({id:page.examples[0]}).rule,'OWNER_WRITE')
  assert.deepEqual(page.rows.map(brief),[['ownerScope','widened','src/orders','orders','inventory']])
  assert.deepEqual(effects(model,{offset:1}).rows.map(brief),[['ownerScope','widened','src/store','store','inventory']])
  assert.equal(nav.changes().total,0)
  assert.equal(nav.changes().policy.counts.widened,2)
  assert.deepEqual(sarif(model).runs[0].properties.policyChanges,page.counts)
  assert.match(summary(model),/放宽 2 .*仅基线判定命中 1 条诊断/)
  assert.doesNotMatch(summary(model),/src\/store|inventory|ledger#stock/)
  const legacy=structuredClone(model)
  delete legacy.pr.policy.effects
  assert.throws(()=>effects(legacy),/Recompile/)
})

test('dependency deltas combine all deny, only and layer rules and create no synthetic calls',()=>{
  const deny={from:['orders'],deny:['catalog','ledger']}
  const only={from:['orders'],only:['inventory','payments','catalog']}
  const old=change({dependencies:{deny,only},acyclic:true})
  const head=change({dependencies:{only}})
  const model=review(old,head)
  const pairs=effects(model).rows.filter(r=>r.kind==='dependency')
  assert.deepEqual(pairs.map(brief),[['dependency','widened','orders → catalog',false,true]])
  assert(!model.boundaries.observed.some(r=>r.from==='orders'&&r.to==='catalog'))
  assert.equal(effects(model).rows.find(r=>r.kind==='cycle').effect,'widened')
  assert.equal(model.pr.policy.candidate.length,0)
  assert.equal(model.pr.patches.length,0)
  assert.equal(verdict(model).exit,3)
  const layers=[['store','catalog'],['orders','inventory','payments','ledger']]
  const restricted=change({dependencies:{deny,only},layers})
  const keep=review(restricted,change({dependencies:{only},layers}))
  assert.equal(effects(keep).rows.some(s=>s.kind==='dependency'),false)
  assert.equal(effects(keep).counts.widened,0)
})

test('changes distinguish protection, declarations, contract pins, verifier and executable inputs',()=>{
  const trusted=trustedFixtures().build()
  const amended=JSON.parse(trusted.policy)
  const {retry}=amended.contracts
  const {publicKey}=generateKeyPairSync('ed25519')
  retry.verify.key=publicKey.export({format:'der',type:'spki'}).toString('base64')
  retry.verify.assertions=['initial','restore','additional']
  retry.verify.intent='Should not leak controlled content'
  delete retry.signature
  amended.entities.stock.public.push('hold')
  const changed=review(trusted,{...trusted,policy:json(amended),tests:{[verifier]:'not executed'}})
  const page=effects(changed,{limit:30})
  assert(page.requiresApproval)
  for(const [kind,count] of [['authority',1],['assertion',3],['entry',1],['intent',1],['signature',1],['test',1]])
    assert.equal(page.rows.filter(r=>r.kind===kind).length,count,kind)
  assert.equal(page.counts.widened,4)
  assert.equal(page.counts.narrowed,1)
  assert(!json(page).includes(retry.verify.key))
  assert(!json(page).includes('not executed'))
  assert.doesNotMatch(summary(changed)+json(sarif(changed)),/Should not leak|additional|not executed/)
  const removed=review(trusted,base)
  const gone=effects(removed,{limit:30}).rows
  for(const kind of ['contract','verification','signature','test'])assert(gone.some(r=>r.kind===kind&&r.effect==='widened'))
  const transfer=change({entities:{stock:{owner:'catalog',binding:'ledger#stock2',public:['describe']}}})
  assert.deepEqual(effects(review(base,transfer)).rows.map(r=>r.kind).sort(),['binding','entry','entry','entry','owner'])
})

test('dropped failing build stays visible and a changed default macro is shown separately',()=>{
  const f=fixture('native')
  const prior={...f.input,sources:{...f.input.sources,[f.file]:f.bad}}
  const changed={...prior,analysis:f.relaxation['invaria.analysis.json']}
  const m=review(prior,changed)
  const delta=effects(m)
  assert.equal(delta.exit,1)
  assert.deepEqual(delta.rows.map(brief),[['build','widened','fast',true,false]])
  assert.equal(m.pr.retained[0].variant,'fast')
  assert.deepEqual(delta.examples,[m.pr.retained[0].id])
  const options=JSON.parse(changed.analysis)
  options.clang.defines.FAST=1
  const analysis=effects(review(changed,{...changed,analysis:json(options)}))
  assert.deepEqual(analysis.rows.map(brief),[['analysis','changed','default / clang / defines','{"FAST":0}','{"FAST":1}']])
})

test('even reformatting requires review and a malformed proposal is never a clean result',()=>{
  const rewrite=effects(review(base,{...base,policy:base.policy+'\n'}))
  assert.equal(rewrite.rows[0].kind,'format')
  assert.equal(rewrite.exit,3)
  for(const policy of [undefined,'{','{"entities":{},"entities":{}}']){
    const page=effects(review(base,{...base,policy}))
    assert.equal(page.rows[0].kind,'invalid')
    assert.equal(page.valid,false)
    assert.equal(page.exit,1)
    assert.equal('baselineOnly' in page,false)
  }
  assert.equal(effects(review(base,base)).total,0)
})

test('large policy comparisons are bounded, explicit and leave both policies unchanged',()=>{
  const modules={...settings.modules}
  for(let i=1;i<=800;i++)modules['m'+i]='src/m'+i
  const left=change({modules})
  const right=change({modules,dependencies:{expensive:{from:['orders'],only:[]}},
    layers:[['orders'],Object.keys(modules).filter(m=>m!=='orders')]})
  const selected=[left,right].map(x=>x.policy)
  const mock={diagnostics:[]}
  const delta=policyDiff(left,right,mock,mock,{})
  assert.equal(delta.pairsOmitted,true)
  assert.equal(delta.rows.length,256)
  assert.equal(delta.omitted,807-256)
  assert.deepEqual([left.policy,right.policy],selected)
})
