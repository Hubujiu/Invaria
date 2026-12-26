import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { hash } from '../src/util.mjs'
import { closure, pathFiles } from './closure.mjs'
import { workspace } from './workspace.mjs'

test('E06 portable history reproduces proofs, conditions, receipt keys and the gate across roots',async t=>{
  const w=await closure(t)
  const clean=workspace(t,pathFiles)
  clean.pin(w.trust)
  const {state}=w.restore
  const r=await clean.call('restore',{...w.restore,policy:clean.policy})
  assert.equal(r.view,w.view)
  assert.equal(r.claims,3)
  const body=fs.readFileSync(w.bundle,'utf8')
  assert.equal(hash(body),w.digest)
  assert.equal(fs.statSync(w.bundle).mode & 0o777,0o600)
  for (const forbidden of [w.root,w.policy,w.author,'PRIVATE KEY',pathFiles['docs/note.txt'],'CREATE TABLE']) {
    assert(!body.includes(forbidden))
  }
  for (const method of ['check','knowledge','graph','queue','history','claim list','export']) {
    assert.deepEqual(await clean.call(method,{state,view:r.view}),await w.call(method,{view:r.view}))
  }
  assert.equal((await clean.call('check',{state})).truth,'FALSE')
  assert.equal((await clean.call('backup',{state,out:join(w.dir,'repack')})).digest,w.digest)
  const first=await clean.call('history',{state,limit:2})
  assert.equal(first.nextOffset,2)
  assert.deepEqual(first.items.map(x=>x.actor),['owner','reader'])
  const revoked=await clean.call('claim revoke',{state,key:w.owner,'expect-view':r.view,request:'withdraw',
    id:w.ids[1],reason:'withdraw a premise'})
  assert.equal(revoked.invalidated,1)
  await assert.rejects(clean.call('restore',{...w.restore,policy:clean.policy}),{code:'INVALID_DESTINATION'})
  assert.equal((await clean.call('check',{state})).truth,'UNKNOWN')
  assert.deepEqual((await clean.call('knowledge',{state})).items,[])
  const out=join(w.dir,'revoked')
  const {digest}=await clean.call('backup',{state,out})
  const later={...w.restore,digest,state:join(w.dir,'later')}
  await assert.rejects(w.call('restore',later),{code:'DIGEST_MISMATCH'})
  await w.call('restore',{...later,bundle:out})
  assert.deepEqual((await w.call('history',{state:later.state})).items.map(i=>i.kind).slice(0,2),['stale','revoke'])
  assert.equal((await w.call('check',{state:later.state})).truth,'UNKNOWN')
})

test('E06 rebuilt state is published only after policy, source, journal and signatures agree',async t=>{
  const w=await closure(t)
  const bytes=fs.readFileSync(w.bundle)
  const fail=async (args={})=>{
    await assert.rejects(w.call('restore',{...w.restore,...args}))
    assert.deepEqual(fs.readdirSync(w.dir),['journal'])
  }
  await fail({digest:'0'.repeat(64)})
  fs.chmodSync(w.bundle,0o644)
  await fail()
  fs.chmodSync(w.bundle,0o600)
  w.put('unrelated.txt','different root')
  await fail()
  fs.unlinkSync(join(w.root,'unrelated.txt'))
  w.pin({...w.trust,rules:[]})
  await fail()
  w.pin(w.trust)
  for (const mutate of [
    b=>b.head.view='v_changed',
    b=>b.events.pop(),
    b=>b.claims[0].review='revoked',
    b=>b.claims[1].proof='[]',
    b=>b.dependencies.pop(),
    b=>b.claims.push(b.claims[0]),
    b=>b.events[0].g=0,
    b=>b.events[1].payload='{}',
    b=>b.sql='ignored'
  ]) {
    const data=JSON.parse(bytes)
    mutate(data)
    const text=JSON.stringify(data)+'\n'
    fs.writeFileSync(w.bundle,text)
    await fail({digest:hash(text)})
  }
  fs.writeFileSync(w.bundle,bytes)
  assert.equal((await w.call('restore',w.restore)).view,w.view)
})

test('E06 archives are never implicitly trusted, overwritten or written inside the scanned tree',async t=>{
  const w=await closure(t)
  await assert.rejects(w.call('backup',{out:w.bundle}),{code:'INVALID_DESTINATION'})
  await assert.rejects(w.call('backup',{out:join(w.root,'out')}),{code:'INVALID_DESTINATION'})
  await assert.rejects(w.call('restore',{...w.restore,state:join(w.root,'db')}),{code:'INVALID_DESTINATION'})
  fs.symlinkSync(w.bundle,join(w.dir,'link'))
  await assert.rejects(w.call('restore',{...w.restore,bundle:join(w.dir,'link')}),{code:'UNTRUSTED_INPUT'})
  for (const field of ['bundle','digest','out']) {
    assert.equal(w.invoke('backup','--input',JSON.stringify({[field]:'untrusted'})).status,2)
  }
  assert.equal(hash(fs.readFileSync(w.bundle)),w.digest)
})

test('E06 repeated returns and resubmissions follow journal sequence after restoration',async t=>{
  const w=await closure(t,{approve:false})
  for (let i=0;i<5;i++) {
    const {receipt}=await w.vote('claim propose',w.author,'rev'+i,{id:'enter',site:1,
      reason:'Candidate '+i,condition:'Ordinary path'})
    await w.vote('claim return',w.owner,'return'+i,{id:receipt.ids[0],reason:'Missing boundary case'})
  }
  const claim=await w.accept('enter')
  const out=join(w.dir,'current')
  const {digest}=await w.call('backup',{out})
  const {state}=w.restore
  await w.call('restore',{...w.restore,bundle:out,digest})
  const after=await w.call('queue',{state})
  assert.equal(after.items.find(r=>r.key==='enter').claim,claim)
  assert.deepEqual(after,await w.call('queue'))
})

test('E06 interruption before publication leaves no partial bundle or state and preserves the original',async t=>{
  const w=await closure(t)
  const out=join(w.dir,'interrupted')
  const before=await w.call('history')
  const publish=t.mock.method(fs,'linkSync',()=>{ throw Object.assign(new Error('interrupted'),{code:'EIO'}) })
  await assert.rejects(w.call('backup',{out}),{code:'EIO'})
  await assert.rejects(w.call('restore',w.restore),{code:'EIO'})
  assert.equal(publish.mock.callCount(),2)
  publish.mock.restore()
  assert.deepEqual(fs.readdirSync(w.dir),['journal'])
  assert.deepEqual(await w.call('history'),before)
  assert.equal((await w.call('backup',{out})).digest,w.digest)
  assert.equal((await w.call('restore',w.restore)).view,w.view)
})
