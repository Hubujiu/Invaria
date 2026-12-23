import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'
import {effects} from '../model/navigation.mjs'

const file = 'src/control.js', patch = 'src/patch.js'
const source = `const red=new Map()
const blue=new Map()
export class Store {
  constructor() { this.pick=()=>{} }
  pick(cond, cb) { if (cond==='r') red.clear(); else blue.clear(); cb() }
  runner(){ Store.prototype.pick.call(this,'r',work) }
  other() { const f=Store.prototype.pick; f.apply(this,['b',stop]) }
}
const gold=new Map(), teal=new Map()
function work(){ gold.clear() }
function stop(){ teal.clear() }`
const run = (code,check)=>()=>fixture({[file]:code},async(root,put)=>{
  const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  const snapshot = async (full=false)=>{
    const sync = await ask('sync',{full})
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {...sync,facts}
  }
  const possible = start=>ask('effects',{start,kind:'write',view:'possible'})
  const writes = async start=>labels(await possible(start))
  return check({ask,put,snapshot,possible,writes})
})
const labels = report=>report.items.map(i=>i.binding.split('#')[1]).sort()
const left = ['gold','red'], right = ['blue','teal']

test('explicit invocation bypasses the instance, forwards arguments at runtime positions and remains conditional',
  run(source,async({ask,snapshot,writes,possible})=>{
    const {facts} = await snapshot()
    const conditional = facts.uncertainties.find(u=>u.reason.expression==='cb()').evidence.flow
    assert.equal(conditional.parameter.index,1)
    assert.equal(conditional.steps.length,2)
    assert(conditional.steps.every(s=>s.conditional && s.declared && s.index===1))
    assert.deepEqual(await writes('runner'),left)
    assert.deepEqual(await writes('other'),right)
    assert.deepEqual(await writes('pick'),['gold','teal'])
    for (const name of ['runner','other']) {
      const known = await ask('effects',{start:name})
      assert.equal(known.truth,'unknown')
      assert.equal(known.total,0)
      const result = await possible(name)
      assert(result.items.every(e=>e.truth==='unknown' && e.path[0].provenance==='candidate'))
      assert.equal(result.items.find(i=>i.path.length===2).path.at(-1).conditions[0].known,true)
    }
    const {projection} = await ask('projection')
    const u = projection.uncertainties.find(x=>x.site.line===6 && x.subject.kind==='call')
    // Duplicate dispatches at a point and independent hints cannot be
    // pruned by argument evidence for a different question.
    projection.uncertainties.push({...u,id:'unc_1234567890abcdef'})
    const result = effects(projection,{start:'runner',view:'possible',kind:'write'})
    assert.deepEqual(labels(result),['blue','gold','red','teal'])
  }))

test('a third file can replace a method, or only its call operator, and invalidate an earlier decision',
  run(source,async({ask,put,snapshot,writes})=>{
    const base = await snapshot()
    const u = base.facts.uncertainties.find(x=>x.site.line===6 && x.subject.kind==='call')
    await ask('uncertainty resolve',{id:u.id,to:u.evidence.flow.targets[0],rationale:'Temporary test decision.'})
    assert.deepEqual(labels(await ask('effects',{start:'runner',kind:'write'})),['red'])
    const change = code=>put({[patch]:"import {Store} from './control'; const noop=()=>{}; "+code})
    for (const [body,a,b] of [
      ['Store.prototype.pick.call=noop',[],right],
      ['const f=Store.prototype.pick; f.apply=noop',left,[]],
      ['Object.defineProperty(Store.prototype,"pick",{value:noop})',[],[]],
      ['Reflect.set(Store.prototype,"pick",noop)',[],[]],
      ['const proto=Store.prototype; delete proto.pick',[],[]],
      ['Store.prototype.pick[unknown]=noop',[],[]],
      ['Function.prototype.call=noop',[],right],
      ['Object.defineProperty(Function.prototype,"apply",{value:noop})',left,[]],
      ['const Function={prototype:{}}; Function.prototype.call=noop',left,right],
      ['Store.prototype.other=noop',left,right]
    ]) {
      change(body)
      const incremental = await snapshot()
      if (body==='Store.prototype.pick.call=noop') assert(incremental.stale.includes(u.id))
      assert.deepEqual(await writes('runner'),a,body)
      assert.deepEqual(await writes('other'),b,body)
      assert.equal(incremental.factsSha,(await snapshot(true)).factsSha)
    }
    put({[patch]:null})
    assert.equal((await snapshot()).factsSha,base.factsSha)
    assert.equal((await ask('effects',{start:'runner',kind:'write'})).truth,'unknown')
  }))

test('named constructor properties are independent from rebinding or replacing the prototype',
  run(source.replace('export class','export default class'),async({snapshot,put,writes})=>{
    for (const code of ['Store.pick=other','Store["tag"]=42','Object.defineProperty(Store,"options",{value:{}})']) {
      put({[file]:source.replace('export class','export default class')+';'+code})
      const {facts} = await snapshot()
      assert(facts.symbols.some(s=>s.name==='Store' && s.kind==='type'))
      assert.deepEqual(await writes('runner'),left)
      assert.deepEqual(await writes('other'),right)
    }
  }))

test('foreign receivers, getters, static or computed members and replaced Function operators stay open',
  run(source,async({put,snapshot,writes})=>{
    const call = "Store.prototype.pick.call(this,'r',work)"
    for (const code of [
      source.replace(call,"Store.prototype.pick.call({},'r',work)"),
      source.replace(call,"Store.prototype.pick.call(...args)"),
      source.replace(call,"Store.prototype.pick.apply(this,unknown)"),
      source.replace(call,"Store.prototype[dynamic].call(this,'r',work)"),
      source.replace('pick(cond, cb)','static pick(cond, cb)'),
      source.replace('pick(cond, cb)','get pick()'),
      source.replace('pick(cond, cb)','*pick(cond, cb)'),
      source.replace('runner(){','runner(Store){'),
      source.replace('runner(){','[dynamic](){} runner(){'),
      source+';Store.prototype.pick.call=other',
      source+';Store.prototype.pick=other',
      source+';const m=Store.prototype.pick; Object.defineProperty(m,"call",desc)',
      source+';const proto=Store.prototype; Reflect.set(proto,"pick",other)',
      source+';Function.prototype.call=other',
      source+';globalThis.Function.prototype.call=other',
      source+';Store=Unrelated'
    ]) {
      put({[file]:code})
      await snapshot()
      assert.deepEqual(await writes('runner'),[],code)
    }
  }))

test('the TypeScript this annotation and the application receiver occupy no formal slot',
  run('',async({put,snapshot,writes})=>{
    put({[file]:null,'src/control.ts':source.replace('pick(cond, cb)','pick(this: Store, cond: string, cb: () => void)')
      .replace("Store.prototype.pick.call(this,'r',work)","const self=this; Store.prototype['pick'].call(self,'r',work)")})
    await snapshot()
    assert.deepEqual(await writes('runner'),left)
    assert.deepEqual(await writes('other'),right)
  }))
