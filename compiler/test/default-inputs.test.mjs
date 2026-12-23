import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const ts='src/actions.ts',py='src/actions.py'
const header={
  [ts]:`export const red=new Map(), blue=new Map()
export function first(){red.clear()}
export function second(){blue.clear()}
`,
  [py]:`red={}
blue={}
def first(): red.clear()
def second(): blue.clear()
`
}
const scenario=(file,code,check)=>()=>fixture({[file]:header[file]+code},async(root,put)=>{
  const ask=(cmd,args={},actor='human')=>pool.run(()=>bus.dispatch(cmd,args,{root,actor}))
  const id=name=>file+'#'+name
  const sync=async(body=code,args={})=>{
    put({[file]:header[file]+body})
    return ask('sync',args)
  }
  const model=async()=>(await ask('model')).model
  const state=async()=>[(await ask('facts')).facts,await model(),(await ask('projection')).projection]
  const full=async()=>{
    const before=await state()
    await ask('sync',{full:true})
    assert.deepEqual(await state(),before)
  }
  const effects=(entry,view='possible')=>ask('effects',{start:id(entry),view,kind:'write'})
  const writes=async(...args)=>(await effects(...args)).items.map(i=>i.binding)
  const site=async name=>(await model()).uncertainties.find(u=>u.enclosing===id(name)&&u.reason.expression==='cb()')
  await sync()
  assert.deepEqual((await ask('facts')).facts.parseErrors,[])
  await check({ask,id,site,sync,model,writes,full})
})
const rationale='Reviewed the default and the explicitly supplied callback.'

for(const [file,code,external] of [
  [ts,`function relay(this:void,cb=first){cb()}
export function omitted(){relay()}
export function supplied(){relay(second)}
`,'export function incoming(cb){relay(cb)}'],
  [py,`def relay(*,cb=first): cb()
def omitted(): relay()
def supplied(): relay(cb=second)
`,'def incoming(cb): relay(cb=cb)']
]){
  test(file+' keeps the actual callback with its invocation before and after review',scenario(file,code,
    async({ask,id,site,sync,model,writes,full})=>{
      const u=await site('relay')
      const flow=u.evidence.flow
      assert.deepEqual(flow.targets,[id('first'),id('second')])
      assert.equal(flow.parameter.owner,id('relay'))
      assert.equal(flow.parameter.index,file===ts?0:'cb')
      assert(!flow.inputGaps)
      assert(!flow.unboundInputs)
      assert.deepEqual(flow.steps.map(s=>[s.from,s.kind,s.source]),[
        [id('omitted'),'default',id('first')],[id('supplied'),'argument',id('second')]
      ])
      for(const [entry,binding] of [['omitted','red'],['supplied','blue']]){
        assert.deepEqual(await writes(entry),[id(binding)])
        assert.deepEqual(await writes(entry,'confirmed'),[])
      }
      const before=(await ask('facts')).facts
      const input={id:u.id,rationale,supplementalFacts:{calls:flow.targets.map(to=>({from:u.enclosing,to}))}}
      await assert.rejects(ask('uncertainty resolve',{id:u.id,rationale,to:id('second')}),{code:'INVALID_RESOLUTION'})
      await assert.rejects(ask('uncertainty resolve',input,'ai'),{code:'HUMAN_REQUIRED'})
      await ask('uncertainty resolve',input)
      assert.deepEqual(await writes('omitted','confirmed'),[id('red')])
      assert.deepEqual(await writes('supplied','confirmed'),[id('blue')])
      assert.deepEqual((await ask('facts')).facts,before)
      await full()
      const edit=await sync(code+external)
      assert(edit.stale.includes(u.id))
      const gap=await site('relay')
      assert.equal(gap.status,'stale')
      assert(gap.evidence.flow.unboundInputs)
      assert.deepEqual([...new Set(gap.evidence.flow.inputGaps.map(g=>g.from))],[id('incoming')])
      assert.deepEqual(await writes('omitted'),[id('red')])
      assert.deepEqual(await writes('supplied'),[id('blue')])
      assert.deepEqual((await writes('incoming')).sort(),[id('blue'),id('red')])
      assert(!(await model()).calls.some(e=>e.uncertaintyId===u.id))
      await assert.rejects(ask('uncertainty resolve',input),{code:'INVALID_RESOLUTION'})
      await full()
      await sync()
      assert.equal((await site('relay')).status,'stale')
      assert.deepEqual(await writes('omitted','confirmed'),[])
      await full()
    }))
}

test('Only a proven ECMAScript omission activates the default at a known call',scenario(ts,`
function missing(label,cb=first){cb()}
function call(){missing('x')}
function literal(){missing('x',undefined)}
function empty(){missing('x',void 0)}
function alias(){const absent=undefined; missing('x',absent)}
const unset=undefined
function named(){missing('x',unset)}
function provided(cb=first){cb()}
function direct(){provided(second)}
function bridge(cb=second){provided(cb)}
function through(){bridge()}
function hidden(cb=first){cb()}
function shadow(){const undefined=second; hidden(undefined)}
`,async({id,site,writes,ask,full})=>{
  const missing=await site('missing')
  assert(!missing.evidence.flow.inputGaps)
  assert.deepEqual(missing.evidence.flow.targets,[id('first')])
  assert.equal(missing.evidence.flow.steps.length,5)
  assert(missing.evidence.flow.steps.every(s=>s.kind==='default'&&s.index===1))
  for(const caller of ['call','literal','empty','alias','named']) assert.deepEqual(await writes(caller),[id('red')])
  for(const caller of ['direct','through','shadow']) assert.deepEqual(await writes(caller),[id('blue')])
  const supplied=await site('provided')
  assert.deepEqual(supplied.evidence.flow.targets,[id('second')])
  await assert.rejects(ask('uncertainty resolve',{id:supplied.id,rationale,to:id('first')}),{code:'INVALID_RESOLUTION'})
  await ask('uncertainty resolve',{id:missing.id,rationale,to:id('first')})
  assert.deepEqual(await writes('alias','confirmed'),[id('red')])
  await full()
}))

test('Python omitted, reordered keyword and positional-only arguments use the formal slot',scenario(py,`
def actions(label='x',cb=first): cb()
def run(): actions(label='k')
def switch(): actions(cb=second,label='v')
def positional(cb=first,/,**extra): cb()
def default(): positional(cb=second)
def same(): positional(second,cb=first)
def variable(*items,cb=first): cb()
def extra(): variable(second)
def after(): variable(first,cb=second)
def bridge(cb): actions(cb=cb)
def indirect(): bridge(second)
`,async({id,site,writes,full})=>{
  const u=await site('actions')
  assert.equal(u.evidence.flow.parameter.index,1)
  assert(!u.evidence.flow.inputGaps)
  assert.equal(u.evidence.flow.steps.find(s=>s.from===id('switch')).formalIndex,1)
  for(const [entry,key] of [['run','red'],['switch','blue'],['default','red'],['same','blue'],
    ['extra','red'],['after','blue'],['indirect','blue']])
    assert.deepEqual(await writes(entry),[id(key)])
  await full()
}))

for(const [file,code] of [
  [ts,`function relay(cb=first){cb()}
function shadow(undefined){relay(undefined)}
function spread(args){relay(...args)}
function changed(){let job=first;job=second;relay(job)}
function opaque(input){relay(input)}
function none(){relay(null)}
`],
  [py,`def relay(cb=first): cb()
def opaque(value): relay(cb=value)
def spread(values): relay(*values)
def changed(): job=first; job=second; relay(job)
def kwargs(items): relay(**items)
def none(): relay(None)
`]
]){
  test(file+' never certifies an unknown, expanded or rebound argument as omitted',scenario(file,code,
    async({ask,id,site,writes,full})=>{
      const u=await site('relay')
      const flow=u.evidence.flow
      assert(flow.unboundInputs)
      const missing=new Set(flow.inputGaps.map(g=>g.from))
      for(const name of ['spread','changed','opaque','none',file===ts?'shadow':'kwargs']){
        assert(missing.has(id(name)),name)
        assert.deepEqual(await writes(name,'confirmed'),[])
      }
      await assert.rejects(ask('uncertainty resolve',{id:u.id,rationale,to:id('first')}),{code:'INVALID_RESOLUTION'})
      await full()
    }))
}
