import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { workspace } from './workspace.mjs'
import { cli } from './helpers.mjs'
import spec from '../eval/m2/frozen/gates.json' with {type:'json'}

const files = {
  'api.js':"import { save } from './logic.js'\nexport function post(x) { return save(x) }\n",
  'logic.js':"import { db } from './db.js'\nexport function save(x) { db.set(x,1) }\n",
  'db.js':'export const db = new Map()\n',
  'util.js':'export function pure() { return 2 }\n',
  'extra.js':'export function extra(x) { return x }\n'
}
const context='normal'
const post='api.js#post', save='logic.js#save', db='db.js#db', pure='util.js#pure'
const q = (id,predicate,from,to,extra={})=>({id,predicate,from,to,context,question:'Check '+id,...extra})
const standard = [
  q('entry','call',post,save),
  q('mutation','write',save,db),
  q('end','summary',post,db,{effect:'write'}),
  q('none','no-effect',pure,db,{effect:'write'}),
  q('limit','summary',pure,db,{effect:'write'})
]
const explanation = {reason:'Selected the indexed operation',condition:'Only on the ordinary path'}

async function trial(t,{sources={},questions=standard,policy={},quorum=1}={}) {
  const w=workspace(t,{...files,...sources})
  const principals={},keys={}
  for (const [person,role] of Object.entries({author:'both',other:'analyst',review:'reviewer',owner:'maintainer',second:'maintainer'})) {
    keys[person]=w.issue(person,role,principals)
  }
  const input={schema:4,domain:'**',modules:{api:'api.js',service:'logic.js',storage:'db.js'},
    entities:{store:{binding:db,owner:'storage'}},rules:[{id:'owner',kind:'ownerWrite',entity:'store'}],
    review:{protected:quorum},questions,principals,...policy}
  w.pin(input)
  let head=await w.call('sync',{policy:w.policy}), seq=0
  async function sync() { head=await w.call('sync');return head }
  const read=(cmd,args={})=>w.call(cmd,{view:head.view,...args})
  async function act(cmd,data,actor='author',request='test-'+ ++seq) {
    const result=await w.call(cmd,{key:keys[actor],'expect-view':head.view,request,...data})
    head=result
    return result
  }
  const propose=async (id,options={})=>{
    const site = ['end','none','limit'].includes(id) ? 0 : 1
    return (await act('claim propose',{id,site,...explanation,...options})).receipt.ids[0]
  }
  const review=(id,kind='approve',actor='owner')=>act('claim '+kind,{id,reason:'Independent judgement'},actor)
  const approve=async (key,options={},actor)=>{
    const id=await propose(key,options)
    await review(id,'approve',actor)
    return id
  }
  const show=async id=>(await read('claim show',{id})).items[0]
  const status=async key=>(await read('queue',{limit:50})).items.find(t=>t.key===key)
  const evidence=async (key,site=1)=>({...((await read('task show',{id:key,site})).template),...explanation})
  async function chain() {
    const a=await approve('entry',{},'review')
    const b=await approve('mutation')
    const c=await approve('end',{requires:[a,b]})
    return {a,b,c}
  }
  return {...w,act,keys,input,read,sync,propose,approve,review,show,status,evidence,chain,view:()=>head.view}
}

const registered={}
function control(group,key,fn) {
  const ids = registered[group] ??= []
  ids.push(key)
  test('M2/'+group+'/'+key,fn)
}

for (const [name,alter] of Object.entries({
  'tampered-coordinate':r=>r.evidence[0].span[1]++,
  'missing-via':r=>r.evidence.splice(r.evidence.findIndex(e=>e.role==='support'),1),
  'wrong-task':r=>r.task='entry',
  'wrong-site':r=>r.site=0,
  'wrong-target':r=>r.target=r.subject,
  'unknown-field':r=>r.approved=true
})) control('S01',name,async t=>{
  const w=await trial(t,{questions:[q('entry','call',post,save,{via:['extra.js#extra']})]})
  const claim=await w.evidence('entry')
  assert.deepEqual(claim.evidence.map(e=>e.role),['call','subject','support','import','target'])
  alter(claim)
  await assert.rejects(w.act('claim submit',{batch:[claim]}),e=>e.code.startsWith('INVALID_'))
  assert.equal((await w.read('claim list')).items.length,0)
})

control('S01','stale-view',async t=>{
  const w=await trial(t)
  const old=w.view()
  await w.propose('entry')
  await assert.rejects(w.act('task take',{id:'none','expect-view':old}),{code:'VIEW_CHANGED'})
  await assert.rejects(w.read('effects',{id:'irrelevant',view:old}),{code:'VIEW_CHANGED'})
})

control('S01','mixed-batch',async t=>{
  const w=await trial(t)
  const good=await w.evidence('entry'), bad=await w.evidence('mutation')
  bad.evidence[0].digest='fake'
  await assert.rejects(w.act('claim submit',{batch:[good,bad]}),{code:'INVALID_EVIDENCE'})
  assert.deepEqual((await w.read('claim list')).items,[])
  const result=await w.act('claim submit',{batch:[good,await w.evidence('mutation')]})
  assert.equal(result.receipt.ids.length,2)
  assert.equal((await w.read('graph',{kind:'call'})).total,0)
  assert.equal((await w.show(result.receipt.ids[1])).history[0].kind,'submit')
})

control('S01','self-review',async t=>{
  const w=await trial(t), id=await w.propose('entry')
  await assert.rejects(w.review(id,'approve','author'),{code:'SELF_REVIEW'})
  assert(!(await w.show(id)).active)
})

control('S01','wrong-role',async t=>{
  const w=await trial(t)
  for (const [key,input] of [['mutation',{}],['none',{extent:'closed'}]]) {
    const id=await w.propose(key,input)
    await assert.rejects(w.review(id,'approve','review'),{code:'UNAUTHORIZED'})
    assert(!(await w.show(id)).active)
  }
})

control('S01','duplicate-vote',async t=>{
  const w=await trial(t,{quorum:2})
  const id=await w.propose('mutation')
  await w.review(id)
  await assert.rejects(w.review(id),{code:'DUPLICATE_VOTE'})
  assert.equal((await w.show(id)).review,'proposed')
})

control('S01','unbound-symbol',async t=>{
  const w=await trial(t,{sources:{'logic.js':'function other(){}'}})
  assert.equal((await w.status('entry')).status,'blocked')
  await assert.rejects(w.propose('entry'),{code:'UNRESOLVED_BINDING'})
  assert.deepEqual((await w.read('task',{id:'entry'})).task.missing,[save])
  w.put('logic.js',files['logic.js'])
  await w.sync()
  assert.equal((await w.status('entry')).status,'open')
})

control('S01','approval-replay',async t=>{
  const w=await trial(t)
  const submit={id:'mutation',...explanation,site:1,'expect-view':w.view()}
  const p=await w.act('claim propose',submit,'author','submit')
  assert((await w.act('claim propose',submit,'author','submit')).replayed)
  const id=p.receipt.ids[0]
  const approve={id,reason:'Independent decision','expect-view':w.view()}
  await w.act('claim approve',approve,'owner','decision')
  await w.review(id,'revoke')
  const view=w.view()
  const again=await w.act('claim approve',approve,'owner','decision')
  assert(again.replayed)
  assert.equal(view,w.view())
  assert(!(await w.show(id)).active)
  await assert.rejects(w.act('claim approve',{...approve,reason:'changed'},'owner','decision'),{code:'REQUEST_REUSED'})
})

control('positive','quorum',async t=>{
  const w=await trial(t,{quorum:2})
  const id=await w.propose('mutation')
  await w.review(id)
  assert.equal((await w.read('graph',{kind:'write'})).total,0)
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  await w.review(id,'approve','second')
  assert((await w.show(id)).active)
  assert.deepEqual((await w.show(id)).authorization.votes,['owner','second'])
  assert.equal((await w.read('graph',{kind:'write'})).total,1)
  assert.equal((await w.call('check')).truth,'FALSE')
})

for (const [name,body] of Object.entries({
  'open-branch':'function pure(){if (unknown) return 1;return 2}',
  'external-argument':'function pure(x) { return 2 }',
  'dynamic-call':'function pure() { return globalThis[unknown]() }',
  'unread-site':'function pure() { console.log(1); console.log(2); return 2 }'
})) control('S02',name,async t=>{
  const w=await trial(t,{sources:{'util.js':body}})
  const data=await w.read('task',{id:'none',limit:1})
  assert(data.gaps.includes('body-not-bounded'))
  await assert.rejects(w.propose('none',{extent:'closed'}),{code:'COVERAGE_OPEN'})
  assert.equal((await w.read('claim list')).items.length,0)
})

control('S02','missing-variant',async t=>{
  const w=await trial(t,{policy:{requiredVariants:['default','debug']}})
  await assert.rejects(w.propose('none',{extent:'closed'}),/missing-variant:debug/)
  assert.equal((await w.call('check')).truth,'UNKNOWN')
})

control('S02','partial-exclusion',async t=>{
  const w=await trial(t)
  await assert.rejects(w.propose('none',{extent:'witness'}),{code:'COVERAGE_OPEN'})
  await assert.rejects(w.propose('none',{extent:'closed',unknowns:['unread callback']}),/unread callback/)
  await assert.rejects(w.propose('mutation',{extent:'closed'}),{code:'COVERAGE_OPEN'})
  const partial=await w.approve('none',{extent:'partial',unknowns:['unread callback']})
  await assert.rejects(w.propose('limit',{extent:'closed',requires:[partial]}),{code:'INVALID_DEPENDENCY'})
  assert.equal((await w.read('effects',{id:(await w.show(partial)).subject})).total,0)
})

control('S02','empty-summary',async t=>{
  const w=await trial(t)
  await assert.rejects(w.propose('end'),{code:'INVALID_PATH'})
  await assert.rejects(w.propose('limit',{extent:'closed'}),{code:'COVERAGE_OPEN'})
})

control('S02','cycle',async t=>{
  const w=await trial(t,{questions:[...standard,q('back','call',save,post)],
    sources:{'logic.js':files['logic.js'].replace('db.set','post(x); db.set')}})
  const enter=await w.approve('entry'), back=await w.approve('back'), write=await w.approve('mutation',{site:2})
  await assert.rejects(w.propose('end',{requires:[enter,back,write]}),{code:'INVALID_PATH'})
  await assert.rejects(w.propose('end',{requires:[enter,enter,write]}),{code:'INVALID_DEPENDENCY'})
})

for (const [key,overrides,code] of [
  ['registration-only',{predicate:'route'},'INVALID_PATH'],
  ['disconnected-hop',{to:pure},'INVALID_PATH'],
  ['incompatible-context',{context:'other'},'INVALID_DEPENDENCY'],
  ['wrong-effect',{effect:'read'},'INVALID_PATH']
]) control('S02',key,async t=>{
  const options=standard.map(q=>q.id===(key==='wrong-effect'?'end':'entry') ? {...q,...overrides} : q)
  const w=await trial(t,{questions:options})
  const a=await w.approve('entry'), b=await w.approve('mutation')
  await assert.rejects(w.propose('end',{requires:[a,b]}),{code})
  const report=await w.read('graph',{from:(await w.show(a)).subject,to:(await w.show(b)).target})
  assert.equal(report.pathTruth,'UNKNOWN')
})

control('S02','unapproved-upstream',async t=>{
  const w=await trial(t)
  const a=await w.approve('entry'), b=await w.propose('mutation')
  await assert.rejects(w.propose('end',{requires:[a,b]}),{code:'INVALID_DEPENDENCY'})
  await w.review(b,'reject')
  await assert.rejects(w.propose('end',{requires:[a,b]}),{code:'INVALID_DEPENDENCY'})
})

control('S02','incomplete-review',async t=>{
  const w=await trial(t,{quorum:2})
  const a=await w.approve('entry'), b=await w.approve('mutation')
  assert.equal((await w.show(b)).authorization.required,2)
  await assert.rejects(w.propose('end',{requires:[a,b]}),{code:'INVALID_DEPENDENCY'})
  assert.equal((await w.call('check')).truth,'UNKNOWN')
})

control('S02','exclusive-conflict',async t=>{
  const questions=standard.map(q=>q.id==='entry' ? {...q,exclusive:'implementation'}:q)
  questions.push(q('alternative','call',post,pure,{exclusive:'implementation'}))
  const w=await trial(t,{questions})
  const {a,b,c}=await w.chain()
  const alternative=await w.approve('alternative')
  for (const id of [alternative,a]) {
    const r=await w.show(id)
    assert.equal(r.review,'disputed')
    assert(!r.active)
    assert.equal(r.history.at(-1).kind,'conflict')
  }
  assert.equal((await w.show(c)).applicability,'stale')
  assert((await w.show(b)).active)
  assert.equal((await w.read('graph',{kind:'call'})).total,0)
  await w.review(alternative,'reject')
  assert(!(await w.show(a)).active)
  await assert.rejects(w.review(a),{code:'INVALID_REVIEW'})
})

control('positive','literal-closed',async t=>{
  const w=await trial(t)
  const id=await w.approve('none',{extent:'closed'})
  const f=await w.show(id)
  assert(f.active)
  const result=await w.read('effects',{id:f.subject,target:f.target,effect:'write',context})
  assert.equal(result.items[0].meaning,'excluded-in-selected-body')
  assert.equal((await w.read('effects',{id:f.subject,effect:'read',context})).total,0)
  assert.equal((await w.read('effects',{id:f.subject,effect:'write',context:'different'})).total,0)
  assert.equal((await w.read('graph',{from:f.subject,to:f.target})).pathTruth,'UNKNOWN')
  assert.equal((await w.call('check')).truth,'UNKNOWN')
})

control('positive','delegated-closed',async t=>{
  const w=await trial(t)
  const id=await w.approve('none',{extent:'closed'})
  const s=await w.approve('limit',{extent:'closed',requires:[id]})
  assert((await w.show(s)).active)
  assert.equal((await w.read('effects',{id:(await w.show(id)).subject})).total,2)
  await w.review(id,'revoke')
  assert.deepEqual((await w.show(s)).reasons,['claim:'+id,'revoke'])
})

control('positive','conditional-chain',async t=>{
  const w=await trial(t)
  const {a,b,c}=await w.chain()
  const f=await w.show(c)
  assert(f.active)
  const report=await w.read('export',{from:f.subject,to:f.target})
  assert.equal(report.graph.pathTruth,'TRUE')
  assert.deepEqual(report.graph.edges.map(r=>r.claim),[a,b])
  assert.deepEqual(report.graph.assumptions.map(r=>r.id),[c,a,b])
  assert.equal(report.graph.summary,c)
  assert.equal(report.check.truth,'FALSE')
  assert.equal(report.check.rules[0].witnesses.length,1)
  assert.equal(report.check.rules[0].witnesses[0].claim,b)
  const depth=await w.read('graph',{from:f.subject,to:f.target,depth:1})
  assert.equal(depth.pathTruth,'UNKNOWN')
  assert(depth.frontier.length)
  const effects=await w.read('effects',{id:f.subject,effect:'write',context})
  assert.equal(effects.items[0].id,c)
  assert.deepEqual(effects.items[0].path,[a,b])
  const numbers=(await w.read('coverage')).semantics
  assert.equal(numbers.obligations.decided,3)
  assert.equal(numbers.completion,'open')
  assert.equal(numbers.directWriteQuestions.confirmed,0)
})

for (const [name,change,why] of [
  ['body',w=>w.put('logic.js',files['logic.js'].replace('x,1','x,2')),'file:logic.js'],
  ['add-candidate',w=>w.put('alt.js','function save() { return 1 }'),'name:save'],
  ['profile-or-configuration',w=>w.put('package.json','{"type":"module"}'),'config'],
  ['delete',w=>fs.unlinkSync(join(w.root,'logic.js')),'file:logic.js'],
  ['rename',w=>fs.renameSync(join(w.root,'logic.js'),join(w.root,'moved.js')),'file:logic.js']
]) control('S05',name,async t=>{
  const w=await trial(t)
  const {a,b,c}=await w.chain()
  change(w)
  const sync=await w.sync()
  assert.equal(sync.stale,3)
  for (const id of [a,b,c]) {
    const item=await w.show(id)
    assert.equal(item.applicability,'stale')
    if (id===c && ['delete','rename'].includes(name)) {
      assert.deepEqual(item.reasons,['resolution:api.js'])
    } else assert(item.reasons.includes(why))
    assert(!item.active)
  }
  assert.notEqual((await w.status('end')).status,'confirmed')
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  assert.equal((await w.read('graph',{kind:'write'})).total,0)
})

for (const [name,extra,change] of [
  ['missing-file-created',{watch:['optional.js']},w=>w.put('optional.js','export const z=0')],
  ['declared-dependency',{lookup:['PotentialBinding']},w=>w.put('new.js','class PotentialBinding {}')]
]) control('S05',name,async t=>{
  const w=await trial(t,{questions:standard.map(q=>q.id==='mutation' ? {...q,...extra}:q)})
  const {a,b,c}=await w.chain()
  change(w)
  const sync=await w.sync()
  assert.equal(sync.stale,2)
  assert((await w.show(a)).active)
  assert.equal((await w.show(c)).reasons[0],'claim:'+b)
})

for (const kind of ['revoke','dispute']) control('S05',kind,async t=>{
  const w=await trial(t)
  const {a,b,c}=await w.chain()
  const d=await w.review(b,kind)
  assert.equal(d.invalidated,1)
  assert((await w.show(a)).active)
  assert(!(await w.show(b)).active)
  assert.deepEqual((await w.show(c)).reasons,['claim:'+b,kind])
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  assert.equal((await w.read('graph',{kind:'write'})).total,0)
  assert.equal((await w.read('claim list',{active:true})).items.length,1)
})

control('S05','trust-change',async t=>{
  const w=await trial(t)
  const {a,b,c}=await w.chain()
  const next=structuredClone(w.input)
  delete next.principals.owner
  w.pin(next)
  await assert.rejects(w.read('claim list'),{code:'POLICY_CHANGED'})
  assert.equal((await w.sync()).stale,3)
  w.pin(w.input)
  await w.sync()
  assert.equal((await w.read('claim list',{active:true})).items.length,0)
  for (const id of [a,b,c]) assert((await w.show(id)).reasons.includes('policy'))
})

control('S05','rollback',async t=>{
  const w=await trial(t)
  const {a,b,c}=await w.chain()
  const old=await w.evidence('mutation')
  w.put('logic.js',files['logic.js'].replace('db.set','db.delete'))
  await w.sync()
  w.put('logic.js',files['logic.js'])
  await w.sync()
  for (const id of [a,b,c]) assert(!(await w.show(id)).active)
  await assert.rejects(w.act('claim submit',{batch:[old]}),{code:'INVALID_TASK'})
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  assert.equal((await w.status('mutation')).status,'stale')
})

control('S05','parent-of-summary',async t=>{
  const questions=[...standard,q('external','call','outer.js#outer',post),q('upstream','summary','outer.js#outer',db,{effect:'write'})]
  const w=await trial(t,{sources:{'outer.js':'function outer(x){post(x)}'},questions})
  const {a,b,c}=await w.chain()
  const d=await w.approve('external')
  const e=await w.approve('upstream',{site:0,requires:[d,c]})
  const record=await w.show(e)
  const result=await w.read('effects',{id:record.subject})
  assert.deepEqual(result.items[0].path,[d,a,b])
  const revoked=await w.review(b,'revoke')
  assert.equal(revoked.invalidated,2)
  assert.deepEqual((await w.show(e)).reasons,['claim:'+c,'claim:'+b,'revoke'])
  assert((await w.show(d)).active)
  assert.equal((await w.read('effects',{id:record.subject})).total,0)
})

for (const [name,edit] of [
  ['no-change',()=>{}],
  ['unrelated-document',w=>w.put('CONTRIBUTING.md','Note\\n')],
  ['format-only',w=>w.put('logic.js','// unchanged\n'+files['logic.js'].replace('x,1','x, 1'))],
  ['unrelated-module',w=>w.put('extra.js','export function extra(x){return x + 1}')]
]) control('retain',name,async t=>{
  const w=await trial(t)
  const {a,b,c}=await w.chain()
  const original=await w.show(b)
  edit(w)
  const newHead=await w.sync()
  assert.equal(newHead.stale,0)
  if (name==='no-change') assert.equal(newHead.parsed,0)
  for (const id of [a,b,c]) assert((await w.show(id)).active)
  const moved=await w.show(b)
  if (name==='format-only') {
    assert.notEqual(moved.evidence[0].digest,original.evidence[0].digest)
    assert.equal(moved.evidence[0].span[0],3)
    assert.equal(moved.history.at(-1).kind,'relocated')
  }
  const full=await w.call('sync',{full:true})
  assert.equal(newHead.view,full.view)
  assert.equal((await w.read('graph',{kind:'write'})).total,1)
})

control('retain','independent-proof',async t=>{
  const w=await trial(t,{sources:{'api.js':files['api.js']+'export function other(x){save(x)}'},
    questions:[...standard,q('other','call','api.js#other',save)]})
  const {a,b,c}=await w.chain()
  const d=await w.approve('other')
  await w.review(a,'revoke')
  assert((await w.show(b)).active && (await w.show(d)).active)
  assert(!(await w.show(c)).active)
  assert.equal((await w.call('check')).truth,'FALSE')
})

control('positive','read-after-session',async t=>{
  const w=await trial(t)
  const {a,b,c}=await w.chain()
  const first=await w.show(c)
  const result=w.invoke('effects',first.subject,'--context',context,'--effect','write','--view',w.view())
  assert.equal(result.status,0,result.stderr)
  const saved=JSON.parse(result.stdout)
  assert.equal(saved.view,w.view())
  assert.deepEqual(saved.items[0].path,[a,b])
  assert.equal(saved.items[0].id,c)
  assert(!result.stdout.includes('return save(x)'))
})

control('positive','lease-recovery',async t=>{
  const w=await trial(t)
  const time=Date.now()
  t.mock.method(Date,'now',()=>time)
  const lease=await w.act('task take',{id:'entry',seconds:3})
  assert.equal(lease.receipt.until,time+3000)
  assert.equal((await w.status('entry')).status,'leased')
  await assert.rejects(w.act('task take',{id:'entry'},'other'),{code:'TASK_LEASED'})
  await assert.rejects(w.act('claim propose',{id:'entry',site:1,...explanation},'other'),{code:'TASK_LEASED'})
  Date.now.mock.mockImplementation(()=>time+3001)
  await w.act('task take',{id:'entry'},'other')
  assert.equal((await w.status('entry')).actor,'other')
  await w.act('task release',{id:'entry'},'other')
  assert.equal((await w.status('entry')).status,'open')
  await assert.rejects(w.act('task release',{id:'entry'}),{code:'LEASE_REQUIRED'})
  await w.act('task abstain',{id:'entry',reason:'Call target unconfirmed'})
  assert.equal((await w.status('entry')).status,'abstained')
  assert.equal((await w.read('coverage')).semantics.obligations.decided,0)
  await w.act('task take',{id:'entry'})
  await w.propose('entry')
  await assert.rejects(w.act('task take',{id:'entry'}),{code:'TASK_BUSY'})
})

control('positive','return-for-evidence',async t=>{
  const w=await trial(t)
  const first=await w.propose('entry')
  await w.review(first,'return')
  assert.equal((await w.status('entry')).status,'needs-evidence')
  assert.equal((await w.show(first)).review,'returned')
  const next=await w.approve('entry',{reason:'Additional evidence'})
  assert((await w.show(next)).active)
  assert(!(await w.show(first)).active)
})

control('positive','partial-visible',async t=>{
  const w=await trial(t)
  const id=await w.approve('mutation',{extent:'partial',unknowns:['unknown backend']})
  const p=await w.show(id)
  assert.equal(p.review,'confirmed')
  assert.equal(p.coverage,'partial')
  assert(!p.active)
  assert.equal((await w.read('claim list',{active:true})).items.length,0)
  assert.equal((await w.status('mutation')).status,'needs-evidence')
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  const corrected=await w.approve('mutation')
  assert((await w.show(corrected)).active)
})

control('positive','fresh-authority',async t=>{
  const w=await trial(t)
  const before=await w.chain()
  await w.review(before.b,'revoke')
  const b=await w.approve('mutation')
  assert.notEqual(b,before.b)
  const c=await w.approve('end',{requires:[before.a,b]})
  assert.notEqual(c,before.c)
  assert((await w.show(c)).active && !(await w.show(before.c)).active)
})

test('every frozen M2 mechanism check is registered exactly once',()=>{
  for (const [key,all] of Object.entries(spec.controls)) assert.deepEqual(registered[key].toSorted(),all.toSorted())
})

test('ad hoc questions keep signed provenance, missing lookups, task history and policy boundaries',async t=>{
  const w=await trial(t,{questions:[]})
  const input={from:post,to:save,predicate:'call',question:'Check boundary',context,
    watch:['backend.json'],lookup:['Future'],via:['extra.js#extra']}
  const {receipt:{key,task}}=await w.act('task open',input)
  await assert.rejects(w.act('task open',{...input,question:'A duplicate'}),{code:'DUPLICATE_TASK'})
  await assert.rejects(w.act('task open',{...input,to:'bad.js#missing'}),{code:'UNRESOLVED_BINDING'})
  const r=await w.read('task show',{id:key})
  assert.equal(r.task.id,task)
  assert.deepEqual(r.gaps,['unavailable:backend.json','external-lookup','untrusted-scope'])
  await w.act('task take',{id:key})
  await w.act('task abstain',{id:key,reason:'Missing input'})
  assert.equal((await w.read('task show',{id:key})).status,'abstained')
  const id=await w.approve(key)
  const log=await w.read('task history',{id:key})
  assert.deepEqual(log.items.map(r=>r.kind),['task-open','task-take','task-abstain','submit','approve'])
  assert.equal(log.items[2].actor,'author')
  assert.equal((await w.read('task history',{id:task,limit:1})).nextOffset,1)
  const coverage=(await w.read('coverage')).semantics
  assert.deepEqual(coverage.obligations.assigned.agent,{known:1,decided:1})
  const copy=structuredClone(w.input)
  delete copy.principals.author
  w.pin(copy)
  await w.sync()
  assert.equal((await w.show(id)).applicability,'stale')
  await assert.rejects(w.read('task',{id:key}),{code:'INVALID_TASK'})
  w.pin(w.input)
  await w.sync()
  assert.equal((await w.read('queue',{predicate:'call'})).total,0)
})

test('leases are retired when their revision disappears, even without a submission',async t=>{
  const w=await trial(t)
  const {receipt:{task}}=await w.act('task take',{id:'entry'})
  w.put('api.js','export function post(x) { return x }')
  await w.sync()
  assert.equal((await w.status('entry')).status,'open')
  const log=await w.read('task history',{id:task})
  assert.equal(log.items.at(-1).kind,'task-retired')
  w.put('api.js',files['api.js'])
  await w.sync()
  await w.act('task take',{id:'entry'},'other')
})

test('closed questions require a trusted exact finite domain, including all declared controls',async t=>{
  const w=await trial(t,{questions:[{...standard[3],watch:['absent.json']}]})
  await assert.rejects(w.propose('none',{extent:'closed'}),/unavailable:absent.json/)
  const {receipt:{key}}=await w.act('task open',{from:pure,to:db,context,predicate:'no-effect',effect:'read',question:'Read?'})
  await assert.rejects(w.propose(key,{site:0,extent:'closed'}),/untrusted-scope/)
  const next=w.input
  next.questions=[{...standard[3],gaps:['plugin not enumerated']}]
  w.pin(next)
  await w.sync()
  await assert.rejects(w.propose('none',{extent:'closed'}),/plugin not enumerated/)
})

test('legacy site submissions cannot bypass a protected quorum',async t=>{
  const w=await trial(t,{quorum:2})
  const syntax=(await w.read('queue',{predicate:'write'})).items.find(r=>!r.key)
  const {template}=await w.read('task',{id:syntax.id})
  const answer=await w.act('claim submit',{batch:[{...template,...explanation}]})
  const [id]=answer.receipt.ids
  await assert.rejects(w.review(id,'approve','review'),{code:'UNAUTHORIZED'})
  await w.review(id)
  assert(!(await w.show(id)).active)
  await w.review(id,'approve','second')
  assert((await w.show(id)).active)
})

test('the typed graph retains conditions and unknowns and does not invent dependencies',async t=>{
  const w=await trial(t,{questions:[
    q('bind','route',post,save),q('move','flow',save,db),q('read','read',save,db),
    q('inject','inject',post,save),q('model','mapsTo',save,db)]})
  for (const key of ['bind','move','read','inject','model']) {
    const id=await w.approve(key,{unknowns:['<script>|branch']})
    const record=await w.show(id)
    const filtered=await w.read('claim list',{predicate:record.predicate,active:true,context})
    assert.equal(filtered.items.length,1)
    const graph=await w.read('graph',{kind:record.predicate})
    assert.equal(graph.total,1)
    assert.equal(graph.edges[0].claim,id)
    assert.equal(graph.edges[0].phase,record.phase)
    const md=await w.read('export',{kind:record.predicate,format:'md'})
    assert(md.includes(id) && !md.includes('<script>'))
  }
  assert.equal((await w.read('graph',{kind:'write'})).total,0)
  assert.equal((await w.read('queue',{risk:'ordinary',status:'confirmed'})).total,5)
  assert.equal((await w.call('check')).truth,'UNKNOWN')
})

test('journal and dependency records are both checked before consuming a signed summary',async t=>{
  const w=await trial(t)
  const {c}=await w.chain()
  const d=new DatabaseSync(join(w.state,'index.sqlite'))
  d.prepare("DELETE FROM dependencies WHERE id=? AND key LIKE 'claim:%'").run(c)
  d.close()
  await assert.rejects(w.read('graph'),{code:'INVALID_HISTORY'})
  await assert.rejects(w.call('check'),{code:'INVALID_HISTORY'})
})

test('policy validation rejects unbound scopes, unsupported kinds and broadening by duplicate tasks',async t=>{
  const w=await trial(t)
  const base=standard[0]
  for (const patch of [
    {questions:[{...base,predicate:'maybe'}]}, {questions:[{...base,id:'q_spoofed'}]},
    {questions:[base,{...base,id:'alias'}]}, {questions:[{...base,from:'../private#func'}]},
    {questions:[{...base,watch:['../../file']}]}, {questions:[{...base,lookup:['a','a']}]},
    {questions:[{...base,extra:true}]}, {questions:[{...base,effect:'read'}]},
    {questions:[{...base,exclusive:'impl'},{...standard[1],exclusive:'impl'}]},
    {review:{protected:0}}, {review:{protected:3}}
  ]) {
    w.pin({...w.input,...patch})
    await assert.rejects(w.sync(),{code:'INVALID_POLICY'})
  }
  w.pin(w.input)
  await w.sync()
})

test('CLI supports typed workflow, exact views and JSON arguments without a model',async t=>{
  const w=await trial(t)
  for (const key of ['di','routing','flow','orm','summary','review','evidence','incremental','init']) {
    assert.equal(cli(['guide',key]).topic,key.toUpperCase())
  }
  const site=w.invoke('task','show','entry','--site','1','--view',w.view())
  assert.equal(JSON.parse(site.stdout).template.site,1)
  const p=w.invoke('claim','propose','entry','--site','1','--reason','Calls save','--condition','conditional',
    '--expect-view',w.view(),'--request','propose','--key',w.keys.author,'--unknowns','["caller"]')
  assert.equal(p.status,0,p.stderr)
  const {view,receipt:{ids}}=JSON.parse(p.stdout)
  const vote=w.invoke('claim','approve',ids[0],'--expect-view',view,'--request','approve','--key',w.keys.review,'--reason','checked')
  assert.equal(vote.status,0,vote.stderr)
  const log=w.invoke('task','history','entry','--view',JSON.parse(vote.stdout).view)
  assert.equal(JSON.parse(log.stdout).total,2)
})

test('an approved inner summary must not hide a repeated function on a longer path',async t=>{
  const questions=[...standard,
    q('recursive','call',save,post),
    q('recursiveEffect','summary',save,db,{effect:'write'})]
  const w=await trial(t,{questions,sources:{'logic.js':"import { post } from './api.js'\n"+
    files['logic.js'].replace('db.set(x,1)','db.set(x,1); if(x>1) post(x-1)')}})
  const {c}=await w.chain()
  const back=await w.approve('recursive',{site:2})
  await assert.rejects(w.propose('recursiveEffect',{site:0,requires:[back,c]}),{code:'INVALID_PATH'})
  assert.equal((await w.read('claim list',{active:true,predicate:'summary'})).items.length,1)
})

test('a declared lookup watches implementations of candidates as well as membership',async t=>{
  const questions=standard.map(q=>q.id==='mutation' ? {...q,lookup:['extra']}:q)
  const w=await trial(t,{questions})
  const {a,b,c}=await w.chain()
  w.put('extra.js','export function extra(x) { return x+1 }')
  assert.equal((await w.sync()).stale,2)
  assert((await w.show(a)).active)
  assert((await w.show(b)).reasons.includes('file:extra.js'))
  assert((await w.show(c)).reasons.includes('claim:'+b))
})

test('knowledge-only citations retain evidence coordinates, provenance, assumptions and gaps',async t=>{
  const w=await trial(t,{questions:standard.map(q=>q.id==='mutation' ? {...q,gaps:['deployment']}:q)})
  const b=await w.approve('mutation',{unknowns:['durability']})
  const full=await w.show(b)
  const brief=(await w.read('claim list',{brief:true,active:true})).items[0]
  for (const key of ['id','predicate','phase','context','variant','reviewer','author','from','to','active',
    'applicability','evidenceStatus','review','condition','reason','requires','unknowns','gaps','coverage']) {
    assert.deepEqual(brief[key],full[key],key)
  }
  assert.deepEqual(brief.citations,full.evidence.map(r=>[r.role,r.file,...r.span]))
  assert.deepEqual(brief.gaps,['deployment'])
  assert.equal(brief.from,save)
  assert.equal(brief.to,db)
  assert.equal((await w.read('graph',{from:full.subject,to:full.target,context})).pathTruth,'TRUE')
  const other=await w.read('export',{from:full.subject,to:full.target,context:'different'})
  assert.equal(other.graph.pathTruth,'UNKNOWN')
  assert.equal(other.graph.total,0)
  assert.equal(other.check.truth,'FALSE')
  const hit=other.check.rules[0].witnesses[0]
  assert.deepEqual(hit.unknowns,brief.unknowns)
  assert.equal(hit.context,context)
  assert((await w.read('export',{context,format:'md'})).includes('限于场景 '+context))
})

test('reanalysis shows the most recently retired revision',async t=>{
  const w=await trial(t)
  const initial=await w.approve('mutation')
  w.put('logic.js',files['logic.js'].replace('x,1','x,2'))
  await w.sync()
  const later=await w.approve('mutation')
  assert.notEqual(initial,later)
  w.put('logic.js',files['logic.js'])
  await w.sync()
  assert.equal((await w.status('mutation')).previous,later)
})

test('mixed syntax and named tasks still verify every current claim after one namespace expires',async t=>{
  const w=await trial(t)
  const syntax=(await w.read('queue',{predicate:'write'})).items.find(r=>!r.key)
  const direct=(await w.read('task',{id:syntax.id})).template
  const call=await w.evidence('entry')
  const result=await w.act('claim submit',{batch:[call,{...direct,...explanation}]})
  const [a,b]=result.receipt.ids
  await w.review(a,'approve','review')
  await w.review(b)
  assert((await w.show(a)).active && (await w.show(b)).active)
  w.put('api.js',files['api.js'].replace('save(x)','save(x+1)'))
  assert.equal((await w.sync()).stale,1)
  assert(!(await w.show(a)).active)
  assert((await w.show(b)).active)
  assert.equal((await w.call('check')).truth,'FALSE')
  w.put('logic.js',files['logic.js'].replace('set(x,1)','set(x,2)'))
  assert.equal((await w.sync()).stale,1)
  assert.equal((await w.call('check')).truth,'UNKNOWN')
})

test('a long proof rechecks every supporting file across relocation and replacement',async t=>{
  const names=Array.from({length:8},(_,i)=>'support'+i)
  const via=names.map(key=>key+'.js#'+key)
  const sources=Object.fromEntries(names.map(key=>[key+'.js','function '+key+'(){return 1}']))
  const w=await trial(t,{questions:[{...standard[0],via}],sources})
  const id=await w.approve('entry')
  const original=await w.show(id)
  const support=f=>f.evidence.filter(q=>q.role==='support')
  assert.deepEqual(support(original).map(e=>e.file),Object.keys(sources))
  w.put('support2.js','// moved\n'+sources['support2.js'])
  assert.equal((await w.sync()).stale,0)
  const current=await w.show(id)
  assert(current.active)
  assert.notEqual(support(original)[2].sha,support(current)[2].sha)
  assert.equal(support(current)[2].span[0],2)
  w.put('support2.js',sources['support2.js'].replace('1','2'))
  assert.equal((await w.sync()).stale,1)
  assert((await w.show(id)).reasons.includes('file:support2.js'))
  assert.equal((await w.read('graph',{kind:'call'})).total,0)
})

test('public and private members with the same spelling retain distinct exact bindings',async t=>{
  const name='storage.ts'
  const src='export class Cell { value=1; #value=2; store(n:number) { this.#value=n } }'
  const to=name+'#Cell.#value'
  const w=await trial(t,{sources:{[name]:src},questions:[],policy:{
    entities:{store:{binding:to,owner:'storage'}},modules:{service:name,storage:'db.js'}
  }})
  const open={predicate:'write',from:name+'#Cell.store',to,context,question:'Which field is assigned?'}
  const {key}=(await w.act('task open',open)).receipt
  const shown=await w.read('task show',{id:key,site:1})
  const publicKey=(await w.act('task open',{...open,to:name+'#Cell.value'})).receipt.key
  const second=await w.read('task show',{id:publicKey})
  assert.notEqual(shown.task.target,second.task.target)
  const target=await w.read('inspect',{id:shown.task.target})
  assert.equal(target.symbol.name,'#value')
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  const id=await w.propose(key)
  await assert.rejects(w.review(id,'approve','review'),{code:'UNAUTHORIZED'})
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  await w.review(id)
  assert.equal((await w.call('check')).truth,'FALSE')
  assert.equal((await w.show(id)).to,to)
  const via=(await w.act('task open',{from:to,to:name+'#Cell.store',predicate:'mapsTo',context,
    via:[name+'#Cell.#value'],question:'Which declaration?'})).receipt.key
  const detail=await w.read('task show',{id:via,site:0})
  assert.equal(detail.task.name,'Cell.#value')
  assert.equal(detail.task.subject,shown.task.target)
  assert.equal(detail.template.evidence[1].role,'support')
  w.put(name,src.replace('#value=2','#value=3'))
  assert.equal((await w.sync()).stale,1)
  assert.equal((await w.call('check')).truth,'UNKNOWN')
})

test('private member references cannot silently truncate at the second separator or select an ambiguous field',async t=>{
  const w=await trial(t,{sources:{'cells.ts':'namespace A { export class X { #id=0 } }\n'+
    'namespace B { export class X { #id=1 } }\n'},questions:[]})
  const hits=(await w.read('find',{names:['#id']})).items
  assert.deepEqual(hits.map(x=>x.owner),[['X'],['X']])
  const open={predicate:'read',from:post,to:'cells.ts#X.#id',context,question:'Which id?'}
  await assert.rejects(w.act('task open',open),{code:'UNRESOLVED_BINDING'})
  for (const to of ['logic.js#save#other','logic.js#save.#','logic.js#save.##id','logic.js##x','logic.js','../x#X.#id']) {
    await assert.rejects(w.act('task open',{...open,to}),{code:'INVALID_POLICY'})
  }
  assert.equal((await w.read('queue',{predicate:'read'})).total,0)
})

test('agent guidance links a declared resource to its policy without promoting a call to a write',async t=>{
  const w=await trial(t,{questions:[]})
  const open=async (predicate,from,to,more={})=>
    (await w.act('task open',{from,to,context,predicate,question:'Evidence?',...more})).receipt.key
  const a=await open('call',post,save)
  const b=await open('call',save,db)
  const c=await open('summary',post,db,{effect:'write'})
  assert.equal((await w.read('task show',{id:a})).governance,undefined)
  const detail=await w.read('task show',{id:b})
  assert.deepEqual(detail.governance.rules,['owner'])
  assert.equal(detail.governance.predicate,'write')
  assert.match(detail.governance.note,/call/)
  assert.equal(detail.task.predicate,'call')
  const first=await w.approve(a), last=await w.approve(b)
  await assert.rejects(w.propose(c,{site:0,requires:[first,last]}),{code:'INVALID_PATH'})
  const query={id:detail.task.subject,target:detail.task.target,context,effect:'write'}
  assert.equal((await w.read('effects',query)).total,0)
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  const end=await open('write',save,db)
  assert.equal((await w.read('task show',{id:end})).governance,undefined)
  const request=await w.approve(end)
  assert.equal((await w.call('check')).truth,'FALSE')
  await assert.rejects(w.propose(c,{site:0,requires:[first,request]}),{code:'KNOWLEDGE_REQUIRED'})
  const summary=await w.propose(c,{site:0,requires:[first,request],notes:accountNotes()})
  await reviewAccount(w,summary)
  assert.deepEqual((await w.show(summary)).requires,[first,request])
  await w.review(request,'revoke')
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  assert.equal((await w.show(summary)).applicability,'stale')
  assert((await w.show(last)).active)
})

test('a model is not its field: show only resolved policy members, and require separate evidence',async t=>{
  const model='db.js#Store', target=model+'.quantity'
  const sources={
    'db.js':'export class Store { quantity=0; #reserved=1 }\nexport class StoreLog { quantity=1 }\n',
    'other.js':'export class Store { quantity=0 }\n',
    'logic.js':"import { Store } from './db.js'\nexport function save(x) { persist(Store,x,'quantity') }\n"
  }
  const refs={stock:target,private:model+'.#reserved',unknown:model+'.missing',
    log:'db.js#StoreLog.quantity',other:'other.js#Store.quantity'}
  const entities=Object.fromEntries(Object.entries(refs).map(([name,binding])=>[name,{binding,owner:'storage'}]))
  const rules=Object.keys(refs).map(entity=>({id:entity,kind:'ownerWrite',entity}))
  const w=await trial(t,{sources,questions:[],policy:{domain:'logic.js',entities,rules}})
  const open=async (to,predicate='write')=>(await w.act('task open',{
    from:save,to,context,predicate,question:'Which request?'
  })).receipt.key
  const key=await open(model)
  const before=w.view()
  const detail=await w.read('task show',{id:key,site:1})
  assert.deepEqual(detail.governance.rules,['private','stock'])
  assert.deepEqual(detail.governance.resources,[
    {rule:'private',binding:refs.private,owner:'storage',relation:'member'},
    {rule:'stock',binding:target,owner:'storage',relation:'member'}
  ])
  assert.equal(detail.governance.total,2)
  assert.equal(detail.to,model)
  assert.equal(detail.template.target,detail.task.target)
  assert.equal(detail.view,before)
  const coarse=await w.approve(key)
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  const exact=await open(target)
  assert.equal((await w.read('task show',{id:exact})).governance,undefined)
  const fact=await w.approve(exact)
  const check=await w.call('check')
  assert.deepEqual(check.rules.flatMap(r=>r.witnesses.map(f=>[r.ruleId,f.claim])),[['stock',fact]])
  assert.notEqual((await w.show(coarse)).target,(await w.show(fact)).target)
  await w.review(fact,'revoke')
  assert.equal((await w.call('check')).truth,'UNKNOWN')
  assert((await w.show(coarse)).active)
})

test('guidance is scoped to real declarations, owner rules and the configured domain',async t=>{
  const sources={'db.js':'export class Model { id=1; id=2 }\n'}
  const ref='db.js#Model'
  const entities={ambiguous:{binding:ref+'.id',owner:'storage'},orphan:{binding:ref,owner:'unknown'},
    model:{binding:ref,owner:'storage'}}
  const rules=['ambiguous','orphan','missing','model'].map(entity=>({id:entity,kind:'ownerWrite',entity}))
  const w=await trial(t,{questions:[],sources,policy:{domain:'logic.js',entities,rules}})
  async function hint(from,predicate) {
    const {key}= (await w.act('task open',{predicate,from,to:ref,context,question:'Scope?'})).receipt
    return (await w.read('task show',{id:key})).governance
  }
  assert.equal(await hint(post,'call'),undefined)
  assert.equal(await hint(save,'write'),undefined)
  assert.equal(await hint(save,'read'),undefined)
  const guidance=await hint(save,'flow')
  assert.deepEqual(guidance.rules,['model'])
  assert.deepEqual(guidance.resources,[{rule:'model',owner:'storage',binding:ref,relation:'exact'}])
})

test('owner hints are bounded, deterministic and recalculated after the declaration changes',async t=>{
  const names=Array.from({length:12},(_,i)=>'field'+String(i).padStart(2,'0')).reverse()
  const entities=Object.fromEntries(names.map(id=>[id,{binding:'db.js#Item.'+id,owner:'storage'}]))
  const rules=names.map(id=>({id,kind:'ownerWrite',entity:id}))
  const sources={'db.js':'export class Item { '+names.map(n=>n+'=1').join(';')+' }\n'}
  const w=await trial(t,{sources,questions:[],policy:{rules,entities}})
  const {key}= (await w.act('task open',{predicate:'summary',effect:'write',from:post,
    to:'db.js#Item',context,question:'Is there a write effect?'})).receipt
  const show=()=>w.read('task show',{id:key})
  const initial=await show()
  assert.equal(initial.governance.total,12)
  assert.deepEqual(initial.governance.rules,names.toSorted().slice(0,10))
  assert.deepEqual(initial,await show())
  w.put('db.js','export class Item { field11=1 }\n')
  await w.sync()
  const updated=await show()
  assert.deepEqual(updated.governance.rules,['field11'])
  assert.notEqual(initial.task.id,updated.task.id)
  w.put('db.js','export class Other {}\n')
  await w.sync()
  const removed=await show()
  assert.deepEqual(removed.task.missing,['db.js#Item'])
  assert.equal(removed.governance,undefined)
})

function accountNotes() {
  return [
    {part:'inputs',hop:1,text:'post receives x and passes x to save'},
    {part:'branches',hop:1,text:'No truthiness guard, including 0'},
    {part:'transform',hop:2,text:'Preserve x, set the constant 1'},
    {part:'request',hop:2,text:'db.set(x,1)',basis:'operation'},
    {part:'order',hop:2,text:'Set before returning from save'},
    {part:'failure',hop:1,text:'Errors from save are not caught by post'},
    {part:'limits',hop:2,text:'Only an in-memory map',basis:'target'}
  ]
}

async function reviewAccount(w,id,actor='owner',changes={}) {
  const packet=await w.read('review',{id})
  return w.act('claim approve',{id,reason:'Check zero and failure branches',seen:packet.stamp,
    probe:'What if x is 0?',answer:'The operation still requests set(0,1)',...changes},actor)
}

async function pendingAccount(t,options={}) {
  const w=await trial(t,options)
  const a=await w.approve('entry'), b=await w.approve('mutation')
  const summary=await w.propose('end',{notes:accountNotes(),requires:[a,b],unknowns:['flush']})
  return {w,a,b,summary}
}

test('the exact approved preview is reusable without proposals, code or review conversation',async t=>{
  const {w,a,b,summary}=await pendingAccount(t)
  const pending=await w.read('review',{id:summary})
  assert.equal((await w.read('knowledge')).total,0)
  assert.equal(pending.preview.notes[3].proof.role,'call')
  assert.equal(pending.preview.notes[6].proof.role,'target')
  assert.equal(pending.preview.question,'Check end')
  assert.deepEqual(pending.preview.path.map(e=>e.id),[a,b])
  await reviewAccount(w,summary)
  const {items:[{reviewer,...account}],coverage}=await w.read('knowledge',{query:'Check end',context})
  assert.equal(coverage,'open')
  assert.equal(reviewer,'owner')
  assert.deepEqual(account,pending.preview)
  assert.equal((await w.read('knowledge',{id:summary,query:'constant 1'})).total,1)
  assert.equal((await w.read('knowledge',{context:'different'})).total,0)
  assert(!JSON.stringify(account).includes('What if x is 0?'))
  const approved=(await w.show(summary)).history.at(-1).payload.signed.action
  assert.equal(approved.probe,'What if x is 0?')
  assert.equal(approved.seen,pending.stamp)
  await assert.rejects(w.read('review',{id:summary}),{code:'INVALID_REVIEW'})
  await w.review(a,'dispute')
  assert.equal((await w.read('knowledge',{id:summary})).total,0)
  assert.equal((await w.call('check')).truth,'FALSE')
  assert.equal((await w.show(summary)).applicability,'stale')
})

test('structured review requires a new packet on each view and a distinct counterexample response',async t=>{
  const {w,summary}=await pendingAccount(t)
  const {stamp}=await w.read('review',{id:summary})
  await assert.rejects(w.review(summary),{code:'REVIEW_REQUIRED'})
  await assert.rejects(reviewAccount(w,summary,'owner',{answer:'What if x is 0?'}),{code:'REVIEW_REQUIRED'})
  await assert.rejects(reviewAccount(w,summary,'review'),{code:'UNAUTHORIZED'})
  await w.act('task take',{id:'none'})
  await assert.rejects(reviewAccount(w,summary,'owner',{seen:stamp}),{code:'REVIEW_REQUIRED'})
  assert.equal((await w.show(summary)).review,'proposed')
  await w.review(summary,'return')
  const newId=await w.propose('end',{requires:(await w.show(summary)).requires,notes:accountNotes()})
  assert.notEqual(newId,summary)
  await assert.rejects(reviewAccount(w,newId,'owner',{seen:stamp}),{code:'REVIEW_REQUIRED'})
  await reviewAccount(w,newId)
  assert.deepEqual((await w.read('knowledge')).items.map(i=>i.id),[newId])
})

test('ad hoc summaries cannot bypass the handoff requirement with batch submit or missing sections',async t=>{
  const w=await trial(t,{questions:standard.slice(0,2)})
  const a=await w.approve('entry'), b=await w.approve('mutation')
  const {key}= (await w.act('task open',{predicate:'summary',effect:'write',from:post,to:db,
    context,question:'What happens even for a false key?'})).receipt
  const {template,record}=await w.read('task show',{id:key,requires:[a,b]})
  assert.equal(Object.keys(record.parts).length,7)
  const item={...template,...explanation}
  const submit=notes=>w.act('claim submit',{batch:[{...item,...notes && {notes}}]})
  await assert.rejects(submit(),{code:'KNOWLEDGE_REQUIRED'})
  for (const [index,patch,code] of [
    [0,{part:'transform'},'INCOMPLETE_NOTES'], [0,{hop:2},'INCOMPLETE_NOTES'],
    [3,{hop:1},'INCOMPLETE_NOTES'], [2,{hop:3},'INVALID_NOTES'],
    [4,{basis:'inferred'},'INVALID_INPUT'],[3,{part:'invented'},'INVALID_INPUT']
  ]) {
    const notes=accountNotes()
    Object.assign(notes[index],patch)
    await assert.rejects(submit(notes),{code})
  }
  await assert.rejects(submit([...accountNotes(),accountNotes()[0]]),{code:'INVALID_NOTES'})
  assert.equal((await w.read('knowledge')).total,0)
  const id=(await submit(accountNotes())).receipt.ids[0]
  await reviewAccount(w,id)
  assert.equal((await w.read('knowledge')).items[0].question,'What happens even for a false key?')
})

test('proof references move with the source, a body edit retires the record even after reverting',async t=>{
  const {w,summary}=await pendingAccount(t)
  await reviewAccount(w,summary)
  const note=async ()=>(await w.read('knowledge',{id:summary})).items[0].notes[3]
  const old=await note()
  w.put('logic.js','\n'+files['logic.js'])
  assert.equal((await w.sync()).stale,0)
  const moved=await note()
  assert.equal(moved.proof.span[0],old.proof.span[0]+1)
  assert.equal(moved.proof.digest,old.proof.digest)
  w.put('logic.js',files['logic.js'].replace('x,1','x,2'))
  await w.sync()
  assert.equal((await w.read('knowledge')).total,0)
  w.put('logic.js',files['logic.js'])
  await w.sync()
  assert.equal((await w.read('knowledge')).total,0)
})

test('direct requests may carry accounts but unrelated predicates and partial witnesses cannot',async t=>{
  const w=await trial(t)
  const notes=accountNotes().map(n=>({...n,hop:1}))
  await assert.rejects(w.propose('entry',{notes}),{code:'INVALID_NOTES'})
  await assert.rejects(w.propose('mutation',{notes,extent:'partial',unknowns:['dynamic']}),{code:'INVALID_NOTES'})
  const id=await w.propose('mutation',{notes})
  await reviewAccount(w,id)
  assert.equal((await w.read('knowledge')).items[0].path[0].id,id)
  await w.review(id,'revoke')
  assert.equal((await w.read('knowledge')).total,0)
})

test('readers can page identical endpoints, retain a second context and verify its independent quorum',async t=>{
  const retry=standard.slice(0,3).map(r=>({...r,id:'retry_'+r.id,context:'retry',question:'Retry '+r.id}))
  const w=await trial(t,{questions:[...standard,...retry],quorum:2})
  const summaries=[]
  for (const prefix of ['','retry_']) {
    const entry=await w.approve(prefix+'entry',{},'review')
    const mutation=await w.propose(prefix+'mutation')
    await w.review(mutation)
    await w.review(mutation,'approve','second')
    const id=await w.propose(prefix+'end',{site:0,notes:accountNotes(),requires:[entry,mutation]})
    await reviewAccount(w,id)
    assert.equal((await w.read('knowledge',{id})).total,0)
    await reviewAccount(w,id,'second',{probe:'How many writes when x is 1?',answer:'One set request'})
    summaries.push({id,entry,mutation})
  }
  const a=await w.read('knowledge',{limit:1})
  assert.equal(a.total,2)
  assert.equal(a.nextOffset,1)
  const b=await w.read('knowledge',{limit:1,offset:a.nextOffset})
  assert.equal(b.nextOffset,undefined)
  assert.deepEqual([a.items[0].id,b.items[0].id],summaries.map(x=>x.id).sort())
  assert.equal((await w.read('knowledge',{query:'Retry',context})).total,0)
  const [record]=(await w.read('knowledge',{query:'Retry',context:'retry'})).items
  assert.equal(record.id,summaries[1].id)
  assert.deepEqual(record.path.map(s=>s.id),[summaries[1].entry,summaries[1].mutation])
  await w.review(summaries[0].mutation,'revoke')
  const remaining=await w.read('knowledge')
  assert.equal(remaining.total,1)
  assert.deepEqual(remaining.items,[record])
  assert.equal((await w.read('knowledge',{id:summaries[0].id})).total,0)
})
