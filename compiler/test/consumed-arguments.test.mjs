import assert from 'node:assert/strict'
import test from 'node:test'
import {activationReader} from '../core/activation.mjs'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const programs = {
  js:`const red=new Map(),blue=new Map()
function a(){red.clear()}
function b(){blue.clear()}
function* stream(op){op();yield 1}
function relay(fn){return stream(fn)}
function first(){return relay(a)}
function second(){return relay(b)}
function now(){for(const v of first()){}}
function alias(){const t=second(); t.next()}
function direct(){stream(a).next()}
function mixed(){stream(a).next(); stream(b)}
function earlier(){const i=stream(a), j=stream(b); i.next()}
function later(){const i=stream(a), j=stream(b); j.next()}
function both(){first().next(); second().next()}
function dropped(){first()}
function call(op){for (const v of relay(op)){}}
function sendA(){call(a)}
function sendB(){call(b)}
function noLink(fn){fn().next()}
`,
  py:`red={}
blue={}
def a(): red[0]=1
def b(): blue[0]=1
def stream(op):
    op()
    yield 1
def relay(fn): return stream(fn)
def first(): return relay(a)
def second(): return relay(b)
def now(): return list(first())
def alias():
    t=second()
    next(t)
def direct(): return next(stream(a))
def mixed():
    next(stream(a))
    return stream(b)
def earlier():
    i,j=stream(a),stream(b)
    next(i)
def later():
    i=stream(a)
    j=stream(b)
    next(j)
def both():
    next(first())
    next(second())
def dropped(): first()
def call(op):
    for _ in relay(op): pass
def sendA(): call(a)
def sendB(): call(b)
def noLink(fn): next(fn())
`
}
const scan = (ext,source,check)=>()=>fixture({['src/task.'+ext]:source},async(root,put)=>{
  const file = 'src/task.'+ext
  const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  const read = (start,view='possible')=>ask('effects',{start,view,kind:'write'})
  const names = async(start,view)=>(await read(start,view)).items.map(i=>i.binding.split('#')[1]).sort()
  const sync = async(full=false)=>{
    const result = await ask('sync',{full})
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {...result,facts}
  }
  const initial = await sync()
  return check({file,ask,read,names,sync,initial,put})
})

for (const [ext,code] of Object.entries(programs)) {
  test(ext+' consumption carries only the creator arguments through repeated calls, aliases and returns',
    scan(ext,code,async({read,names,initial,ask,file,put,sync})=>{
      const {facts} = initial
      for (const name of ['now','direct','earlier','mixed','sendA','alias','later','sendB','both']) {
        const expected = name==='both' ? ['blue','red'] : ['alias','later','sendB'].includes(name) ? ['blue'] : ['red']
        assert.deepEqual(await names(name),expected,name)
        assert.deepEqual(await names(name,'confirmed'),[],name)
        assert((await read(name)).items.every(i=>i.truth==='unknown'))
      }
      for (const name of ['first','second','dropped','noLink']) assert.deepEqual(await names(name),[])
      assert.deepEqual(await names('first','deferred'),['red'])
      assert.deepEqual(await names('second','deferred'),['blue'])
      assert.deepEqual(await names('dropped','deferred'),[])
      const [consumption] = (await read('now')).items[0].path
      assert.equal(consumption.consumption,'sync')
      assert.deepEqual(consumption.activation.map(step=>step.to.split('#')[1]),['first','relay','stream'])
      assert.equal(consumption.provenance,'candidate')
      const issue = facts.uncertainties.find(u=>u.id===consumption.uncertaintyId)
      assert.deepEqual(issue.evidence.flow.activation,consumption.activation)
      const context = (await ask('bindings context',{ids:[issue.id]})).items[0].context
      assert.deepEqual(context.issue.evidence.flow.activation,consumption.activation)
      assert(!facts.calls.some(c=>c.to===consumption.to))
      await ask('uncertainty resolve',{id:issue.id,to:consumption.to,rationale:'Temporary consumption decision'})
      put({[file]:code.replace('return relay(a)','return relay(b)')})
      const edit = await sync()
      assert(edit.stale.includes(issue.id))
      assert.deepEqual(await names('now'),['blue'])
      assert.deepEqual(await names('now','confirmed'),[])
      assert.equal(edit.factsSha,(await sync(true)).factsSha)
      put({[file]:code})
      assert.equal((await sync()).factsSha,initial.factsSha)
      assert.deepEqual(await names('now'),['red'])
      assert.deepEqual(await names('now','confirmed'),[])
    }))
}

test('awaiting a stored coroutine preserves the source call without awaiting discarded results',
  scan('py',`red={}
blue={}
def a(): red[0]=1
def b(): blue[0]=1
async def job(callback): callback()
def first(): return job(a)
def second(): return job(b)
async def own():
    x=job(a)
    y=job(b)
    await x
async def forward(): await second()
`,async({names,read})=>{
    assert.deepEqual(await names('own'),['red'])
    assert.deepEqual(await names('forward'),['blue'])
    assert.deepEqual(await names('second'),[])
    const [edge] = (await read('forward')).items[0].path
    assert.equal(edge.consumption,'await')
    assert.deepEqual(edge.activation.map(a=>a.to.split('#')[1]),['second','job'])
  }))

test('a partial, ambiguous or truncated return chain cannot pick one invocation',()=>{
  const site = {file:'src/demo',line:2,column:3,end:2}
  const call = {...site,from:'owner',to:'factory'}
  const store = {...site,from:'factory',to:'body',consumption:'sync'}
  const step = {...site,kind:'store',from:'factory',to:'factory',source:'body',channel:'iterator'}
  const flow = {consumption:'sync',targets:['body'],steps:[step],digest:'current'}
  const row = {producerSite:site,from:'owner',value:{result:'factory'}}
  const point = n=>JSON.stringify([n.from,n.line,n.column])
  const activate = (calls=[call],deferredResults=[store])=>activationReader({deferredResults},
    new Map([[point(call),calls]]),point,i=>i)
  assert.deepEqual(activate()(row,flow).activation,[call])
  assert.equal(activate([call,call])(row,flow),flow)
  assert.equal(activate([call],[])(row,flow),flow)
  assert.equal(activate([call],[store,store])(row,flow),flow)
  assert.equal(activate()({...row,producerSite:{...site,column:4}},flow),flow)
  assert.equal(activate()({...row,producerSite:undefined},flow),flow)
  assert.equal(activate()({...row,value:{result:'other'}},flow),flow)
  for (const extra of [{steps:[]},{truncated:true},{targets:['body','other']},{consumption:'async'}]) {
    const wider = {...flow,...extra}
    assert.equal(activate()(row,wider),wider)
  }
})
