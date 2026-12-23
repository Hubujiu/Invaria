import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {claimDigest,makeDecision,targets,overlay} from '../core/overlay.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/main.js'
const policy = {modules:{owner:'src'},entities:{data:{owner:'owner',binding:file+'#state',public:['choose']}}}
const source = `export const state = new Map()
function local(){state.clear()}
function unrelated(){}
export {unrelated as local}
export function choose(k,other){(k?local:other)()}`
const expr = (code,check)=>fixture({[file]:code,'invaria.json':policy},async (root,put)=>{
  const ask = (name,args={})=>bus.dispatch(name,args,{root})
  await ask('sync',{initFromRepo:true})
  const {facts} = await ask('facts')
  const u = facts.uncertainties.find(u=>u.enclosing===file+'#choose')
  return check({ask,put,facts,u})
})

test('a local candidate and a public alias of the same spelling are distinct identities',()=>
  expr(source,async ({ask,facts,u,put})=>{
    assert.equal(facts.exports[file+'#local'],file+'#unrelated')
    assert.deepEqual(u.evidence.candidates.map(s=>s.symbolId),[file+'#local'])
    const {model} = await ask('model')
    assert.equal(model.verdict,'blocked')
    assert.equal(model.uncertainties.find(s=>s.id===u.id).scope,'CRITICAL_PROTECTED')
    const result = await ask('effects',{start:'choose',kind:'write',view:'possible'})
    assert.deepEqual(result.items.map(hit=>hit.binding),[file+'#state'])
    const {context} = (await ask('bindings context',{ids:[u.id]})).items[0]
    assert.deepEqual(context.sources.filter(s=>s.role==='candidate').map(s=>s.symbol),[file+'#local'])
    put({'src/consumer.js':"import {local} from './main'; export function external(){ local() }"})
    await ask('sync')
    const {facts:next} = await ask('facts')
    assert.equal(next.calls.find(c=>c.from.endsWith('#external')).to,file+'#unrelated')
    assert.equal(next.uncertainties.find(x=>x.id===u.id).dependencyDigest,u.dependencyDigest)
    put({[file]:source.replace('state.clear()','state.set(1,2)')})
    await ask('sync')
    const {facts:changed} = await ask('facts')
    assert.notEqual(changed.uncertainties.find(x=>x.id===u.id).dependencyDigest,u.dependencyDigest)
  }))

test('closed candidates constrain direct decisions, imported archives and existing approvals',()=>
  expr(source.replace('export {unrelated as local}','function noop(){}').replace('local:other','local:noop'),
    async({u,facts,ask,put})=>{
      assert(u.evidence.candidateSetClosed)
      const symbols = targets(facts), to = file+'#unrelated', rationale = 'Unrelated implementation'
      const unrelated = {calls:[{from:u.enclosing,to}]}
      for (const actor of ['human','ai']) {
        const error = {code:'INVALID_RESOLUTION',message:/outside the closed candidate set/}
        await assert.rejects(ask('uncertainty resolve',{id:u.id,to,actor,rationale}),error)
        const row = makeDecision(u,symbols,unrelated,{status:'resolved',rationale,actor})
        assert.equal(claimDigest(row),row.claimDigest)
        put({'invaria.resolutions.json':{schema:3,resolutions:[row]}})
        await assert.rejects(ask('resolutions import'),error)
        const view = overlay(facts,new Map([[u.id,row]]),symbols)
        assert.equal(view.uncertainties.find(r=>r.id===u.id).status,'stale')
        assert(!view.calls.some(c=>c.uncertaintyId===u.id))
        assert.equal((await ask('model')).model.verdict,'blocked')
      }
      await ask('uncertainty resolve',{id:u.id,to:file+'#local',rationale:'Select a member of the closed set'})
      assert((await ask('model')).model.calls.some(c=>c.uncertaintyId===u.id && c.to===file+'#local'))
    }))
