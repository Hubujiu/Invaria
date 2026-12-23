import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {effects} from '../model/navigation.mjs'
import {fixture} from './helpers.mjs'

const cases={
  ts:{
    'src/producer.ts':`const table=new Map()
export function* produce(){table.set(1,'a'); yield 1}`,
    'src/reexport.ts':"export {produce as make} from './producer'",
    'src/client.ts':`import {make} from './reexport'
function resume(iter){return iter.next()}
export function use(){resume(make())}
export function inactive(){resume(make)}
export function saved(){const x=make();resume(x)}`
  },
  py:{
    'src/client.py':`table={}
def produce():
    table['key']=1
    yield 1
def resume(it):
    for item in it: pass
def use(): resume(produce())
def inactive(): resume(produce)
def saved():
    data=produce()
    resume(data)`
  }
}
for (const [ext,files] of Object.entries(cases))
  test(ext+' resumption applies only to the produced value on each supplying call',()=>fixture(files,async(root,put)=>{
    const client='src/client.'+ext
    const ask=(name,args={},actor='human')=>bus.dispatch(name,args,{root,actor})
    const id=name=>client+'#'+name
    const scan=async code=>{
      if (code) put({[client]:code})
      const change=await ask('sync')
      const {facts}=await ask('facts')
      const u=facts.uncertainties.find(s=>s.enclosing===id('resume') && s.evidence.flow?.consumption)
      return {change,facts,u}
    }
    const {facts,u}=await scan()
    const flow=u.evidence.flow
    const factory=ext==='ts'?'src/producer.ts#produce':id('produce')
    const to=factory+(ext==='ts'?'.<body>':'.<generator>')
    assert.deepEqual(flow.targets,[to])
    assert.deepEqual(flow.parameter,{owner:id('resume'),index:0})
    assert(!flow.unboundInputs)
    const check=async view=>{
      for (const entry of ['use','inactive','saved']) {
        const q={start:id(entry),kind:'write',view}
        const {generationId,variant,...result}=await ask('effects',q)
        assert.deepEqual(result,effects((await ask('projection')).projection,q))
        assert.equal(result.total,entry==='inactive'?0:1)
      }
    }
    await check('possible')
    const decision={id:u.id,to,rationale:'Review the values actually consumed by the iterator.'}
    await assert.rejects(ask('uncertainty resolve',decision,'ai'),{code:'HUMAN_REQUIRED'})
    await assert.rejects(ask('uncertainty resolve',{...decision,to:factory}),{code:'INVALID_RESOLUTION'})
    await ask('uncertainty resolve',decision)
    await check('confirmed')
    assert.deepEqual((await ask('facts')).facts,facts)
    const changed=await scan(files[client]+(ext==='ts'?'\nfunction missing(){resume(external())}':'\ndef missing(): resume(external())'))
    assert(changed.change.stale.includes(u.id))
    assert(changed.u.evidence.flow.unboundInputs)
    await assert.rejects(ask('uncertainty resolve',decision),{code:'INVALID_RESOLUTION'})
    const restored=await scan(files[client])
    assert.equal(restored.change.factsSha,(await ask('sync',{full:true})).factsSha)
    assert.equal((await ask('effects',{start:id('use'),view:'confirmed',kind:'write'})).total,0)
  }))
