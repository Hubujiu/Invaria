import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {makeDecision,targets} from '../core/overlay.mjs'
import {transaction} from '../core/store.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const app='src/app.ts', data='src/store.ts', cfg='invaria.bindings.json'
const entry=name=>app+'#'+name
const ids=['A','B'].map(name=>data+'#'+name)
const provider=`export const A=new Map(), B=new Map()
export function choose(p){if(p)return A;return B}
export function same(){return A}`
const files={
  [data]:provider,
  [app]:`import {same,choose} from './store'
export function idle(){}
export function lookup(p){return choose(p).get(p)}
export function clear(p){choose(p).clear()}
export function plain(p){return same().get(p)}
export function unknown(){same().custom()}`,
  'invaria.json':{modules:{store:data,app},entities:Object.fromEntries(['A','B'].map((name,i)=>
    [name,{binding:ids[i],owner:'store',public:['same','choose']}]))}
}
const rationale='Review the possible receivers of the method.'
const human={code:'HUMAN_REQUIRED'}, invalid={code:'INVALID_RESOLUTION'}
const call=u=>({calls:[{from:u.enclosing,to:entry('idle')}]})
const accesses=(u,kind,bindings=ids)=>({accesses:bindings.map(binding=>({from:u.enclosing,binding,kind}))})
const scenario=check=>()=>fixture(files,async(root,put)=>{
  const analysts=Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,analyze:({issue})=>({
    effect:issue.evidence.flow.effects[0].kind,targets:[ids[0]],evidence:[app],complete:true,rationale
  })}]))
  const ask=(op,args={},actor='human')=>pool.run(()=>bus.dispatch(op,args,{root,actor,analysts}))
  const initial=await ask('sync',{initFromRepo:true})
  const {facts}=await ask('facts')
  const find=name=>facts.uncertainties.find(u=>u.enclosing===entry(name))
  const resolve=(u,supplementalFacts,actor)=>ask('uncertainty resolve',{id:u.id,rationale,supplementalFacts},actor)
  const query=(u,kind,view='confirmed')=>ask('effects',{start:u.enclosing,kind,view})
  const open=async(u,kind,expected=ids)=>{
    const result=await query(u,kind,'possible')
    assert.equal(result.truth,'unknown')
    assert.equal(result.complete,false)
    assert.equal(result.counts.frontiers,1)
    assert.equal(result.counts.confirmed,0)
    assert.deepEqual(result.items.map(i=>i.binding).sort(),expected)
  }
  await check({ask,root,put,initial,facts,find,resolve,query,open})
})

test('a call alone cannot replace the read or write of a returned receiver',scenario(
  async({ask,put,find,resolve,query,open,facts})=>{
    for (const [name,kind,expected] of [['plain','read',[ids[0]]],['lookup','read',ids],['clear','write',ids]]) {
      const u=find(name), {id,enclosing:from,evidence:{flow}}=u
      assert(!flow.parameter)
      assert.deepEqual(flow.effects.map(e=>[e.target,e.kind]),expected.map(target=>[target,kind]))
      await assert.rejects(resolve(u,call(u),'ai'),human)
      await assert.rejects(ask('uncertainty dismiss',{id,rationale},'ai'),human)
      await assert.rejects(resolve(u,call(u)),invalid)
      const all=accesses(u,kind,expected)
      await assert.rejects(resolve(u,{...call(u),...all}),invalid)
      if (expected.length>1) await assert.rejects(resolve(u,accesses(u,kind,[ids[0]])),invalid)
      const rule={id:name,from,uncertaintyId:id,kind:'call',target:entry('idle'),evidence:[app],rationale,complete:true}
      put({[cfg]:{version:1,bindings:[rule]}})
      await assert.rejects(ask('bindings preview'),invalid)
      await assert.rejects(ask('bindings import'),invalid)
      await open(u,kind,expected)
      await resolve(u,all)
      const result=await query(u,kind)
      assert.equal(result.complete,true)
      assert.equal(result.staticTruth,'unknown')
      assert.deepEqual(result.items.map(i=>i.binding).sort(),expected)
      for (const item of result.items) {
        assert.deepEqual(item.assumptions,[id])
        assert.equal(item.path.at(-1).provenance,'human')
        if (kind==='write') assert.deepEqual(item.diagnostics.map(d=>d.rule),['OWNER_WRITE'])
      }
      await ask('undo')
      await open(u,kind,expected)
    }
    // An explicit human dismissal remains a separate assumption. An open
    // method without any known effects still permits a reviewed call.
    const u=find('lookup')
    await ask('uncertainty dismiss',{id:u.id,rationale})
    const dismissed=await query(u,'read')
    assert.equal(dismissed.truth,'false')
    assert.equal(dismissed.staticTruth,'unknown')
    const unknown=find('unknown')
    await resolve(unknown,call(unknown))
    assert.deepEqual((await ask('facts')).facts,facts)
  }))

test('old call-only decisions and AI dismissals expire before offline reanalysis',scenario(
  async({root,ask,put,find,facts,initial,open})=>{
    const read=find('lookup'), write=find('clear'), single=find('plain')
    const decisions=[[read,'ai','resolved'],[write,'human','resolved'],[single,'ai','dismissed']]
    const old=decisions.map(([u,actor,status])=>makeDecision(u,targets(facts),status==='resolved'?call(u):{},
      {status,actor,rationale}))
    for (const row of old) {
      put({'old.json':{schema:3,resolutions:[row]}})
      await assert.rejects(ask('resolutions import',{file:'old.json'}),
        row.provenance.actor==='ai'?human:{code:'STALE_RESOLUTION'})
    }
    await transaction(root,'write',({write})=>{for (const row of old) write.resolution(row)})
    const sync=await ask('sync',{reanalyze:true})
    assert.equal(sync.factsSha,initial.factsSha)
    assert.deepEqual(sync.stale.sort(),old.map(r=>r.uncertaintyId).sort())
    assert.deepEqual(sync.reanalysis.counts,{partial:2})
    for (const item of sync.reanalysis.items) assert(item.coverageGaps.includes('open-inputs'))
    const {model}=await ask('model')
    for (const [u,actor] of decisions) {
      const current=model.uncertainties.find(row=>row.id===u.id)
      assert.equal(current.status,'stale')
      assert.equal(current.resolution.staleReason,actor==='ai'?'review-required':'evidence-changed')
      assert(!model.calls.some(e=>e.uncertaintyId===u.id))
    }
    await open(single,'read',[ids[0]])
    const {generationId,reviewDigest}=await ask('bindings preview')
    const verify=async status=>{
      const {projection}=await ask('projection')
      for (const u of [read,write]) assert.equal(projection.uncertainties.find(i=>i.id===u.id).status,status)
      await open(read,'read')
      await open(write,'write')
    }
    await ask('bindings import',{generationId,reviewDigest},'ai')
    await verify('partial')
    await ask('undo')
    await verify('stale')
    assert.equal((await ask('sync',{full:true})).factsSha,initial.factsSha)
    await verify('stale')
  }))

test('undo rechecks an old approval and restoring the provider leaves an expired review open',scenario(
  async({ask,put,root,facts,find,resolve,open,initial})=>{
    const u=find('clear'), {id}=u
    const old=makeDecision(u,targets(facts),call(u),{actor:'human',status:'resolved',rationale})
    await transaction(root,'write',({write})=>write.resolution(old))
    await ask('uncertainty reopen',{id,rationale})
    await ask('undo')
    const restored=(await ask('uncertainty inspect',{id})).uncertainty
    assert.equal(restored.status,'stale')
    assert.equal(restored.resolution.staleReason,'evidence-changed')
    await open(u,'write')
    await resolve(u,accesses(u,'write'))
    put({[data]:provider.replace('if(p)return A;return B','return A')})
    assert.deepEqual((await ask('sync')).stale,[id])
    await open(u,'write',[ids[0]])
    put({[data]:provider})
    assert.equal((await ask('sync')).factsSha,initial.factsSha)
    assert.equal((await ask('uncertainty inspect',{id})).uncertainty.status,'stale')
    await open(u,'write')
  }))
