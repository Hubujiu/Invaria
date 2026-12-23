import assert from 'node:assert/strict'
import test from 'node:test'
import {WorkerPool} from '../plugins/worker.mjs'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const rationale='Reviewed the current method and field definitions.'
const prefix="import {Service} from './leaf'; import {Base} from './root'; import {install} from './config';"
const setter="Object.defineProperty(obj,'jobs',{set(v){forward(v)}})"
function run(language,check) {
  const file=n=>'src/'+n+'.'+language
  const root=file('root'),leaf=file('leaf'),patch=file('patch'),caller=file('app')
  const source={
    [caller]:"import './patch'; import {Service} from './leaf'; class Client { #port=new Service(); run(){this.#port.send()} }",
    [root]:"import {start} from './setup'; export class Base { #count=0; constructor(){ start(this) } send(){this.#count++} }",
    [leaf]:"import {Base} from './root'; export class Service extends Base { constructor(){super();this.jobs=[]} read(){return this.jobs} }",
    [file('setup')]:"import {configure} from './config'; export function start(input){ configure(input) }",
    [file('config')]:"export function configure(target){} export function install(obj){}",
    [patch]:prefix
  }
  return fixture(source,async(workspace,put)=>{
    const ask=(cmd,args={})=>pool.run(()=>bus.dispatch(cmd,args,{root:workspace}))
    const sync=async(updates={},full=false)=>{
      put(updates)
      const edit=await ask('sync')
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      if (full) assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
      return {edit,facts}
    }
    const dispatch=facts=>facts.uncertainties.find(u=>u.reason.expression==='this.#port.send()')
    const read=leaf+'#read@1', method=root+'#send@1', binding=leaf+'#Service.jobs'
    const {facts}=await sync()
    const call=dispatch(facts).id
    const field=facts.uncertainties.find(u=>u.enclosing===read && u.subject.effectBound==='may-read').id
    const confirm=async()=>{
      await ask('uncertainty resolve',{id:call,rationale,to:method})
      await ask('uncertainty resolve',{id:field,rationale,supplementalFacts:{accesses:[{kind:'read',from:read,binding}]}})
    }
    const counts=async()=>[
      (await ask('effects',{start:caller+'#run@1',kind:'write',view:'confirmed'})).total,
      (await ask('effects',{start:read,kind:'read',view:'confirmed'})).total
    ]
    await confirm()
    assert.deepEqual(await counts(),[1,1])
    await check({root,file,patch,source,sync,counts,call,field,method,dispatch})
  })
}

for (const lang of ['js','ts']) {
  test(lang+' a constructor passing its receiver through another module depends on the mutation in the final helper',()=>
    run(lang,async({file,source,sync,counts,call,field,dispatch})=>{
      const change=file('config')
      const edit=source[change].replace('configure(target){}',
        'configure(target){ const obj=target; obj.send=other; '+setter+' }')
      const result=await sync({[change]:edit},true)
      for (const id of [call,field]) assert(result.edit.stale.includes(id))
      assert(!dispatch(result.facts).evidence.flow?.targets.length)
      assert.deepEqual(await counts(),[0,0])
      const reverted=await sync({[change]:source[change]},true)
      assert.equal(dispatch(reverted.facts).evidence.flow.targets.length,1)
      assert.deepEqual(await counts(),[0,0])
    }))

  test(lang+' instance and type projections preserve aliases without mixing in static member writes',async()=>{
    for (const [expr,helper] of [
      ['const {prototype:obj}=Base; obj.send=other; '+setter],
      ["import * as source from './leaf'; const {Service:C}=source; const obj=C.prototype; obj.send=other; "+setter],
      ['function update(C){const obj=C.prototype; obj.send=other; '+setter+'} update(Service)'],
      ['const obj=Reflect.getPrototypeOf(Service.prototype); obj.send=other; '+setter],
      ['install(Service.prototype)','obj.send=other; '+setter],
      ['function update(C){ install(C.prototype) } update(Base)','obj.send=other; '+setter],
      ['install(Service)','obj.prototype.send=other; '+setter.replace('obj','obj.prototype')],
      ['function swap(){this.send=other; '+setter.replace('obj','this')+'} swap.call(Service.prototype)']
    ]) await run(lang,async({file,patch,sync,counts,call,field,source,dispatch})=>{
      const cfg=file('config')
      const code=source[cfg].replace('install(obj){}','install(obj){'+(helper??'')+'}')
      const unrelated=await sync({[patch]:prefix+`
        function set(C){C.send=other; Object.defineProperty(C,'jobs',desc)}
        set(Service); Base.prototype.unrelated=other; Service.send=other;`,
        [cfg]:code})
      assert.deepEqual(unrelated.edit.stale,[],expr)
      assert.deepEqual(await counts(),[1,1])
      const changed=await sync({[patch]:prefix+expr},true)
      for (const id of [call,field]) assert(changed.edit.stale.includes(id),expr)
      assert(!dispatch(changed.facts).evidence.flow?.targets.length,expr)
      assert.deepEqual(await counts(),[0,0],expr)
    })
  })
}

test('a shared root descriptor can invalidate a provisional field independently of the selected method',()=>
  run('js',async({sync,patch,counts,field,call})=>{
    const {edit}=await sync({[patch]:prefix+setter.replace('obj','Object.prototype')},true)
    assert(edit.stale.includes(field))
    assert(!edit.stale.includes(call))
    assert.deepEqual(await counts(),[1,0])
  }))
