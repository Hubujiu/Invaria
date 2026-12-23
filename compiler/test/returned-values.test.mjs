import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const library='src/lib.py', source='src/use.py'
const files = {
  [library]:`table = {}
def stream():
    table[1] = 2
    yield 1
async def events():
    table[2] = 3
    yield 2
async def task(): table[3] = 4
def launch(): return task()
def forward(): return stream()
def ignore(): stream()
def ordinary(): return stream
def cycle(flag): return forward() if flag else again(flag)
def again(flag): return cycle(flag)
`,
  [source]:`from lib import forward, events
def result(): return forward()
def async_iter(): return events()
def now(): return list(forward())
def discarded(): forward()
`
}
test('returning a deferred result leaves a boundary, never a hypothetical execution on creation',()=>fixture(files,
  async(root,put)=>{
    const run = (op,args={})=>bus.dispatch(op,args,{root})
    await run('sync')
    const read = (start,view='frontiers')=>run('effects',{start,view,kind:'write'})
    const {facts} = await run('facts')
    const p = (await run('projection')).projection
    assert.deepEqual(p.deferredResults,facts.deferredResults)
    for (const [start,mode,target] of [
      ['stream','sync','stream.<generator>'],['launch','await','task'],['events','async','events.<generator>'],
      ['forward','forward','stream'],['result','forward','forward'],['async_iter','forward','events']
    ]) {
      const result = await read(start)
      const item = result.items.find(e=>e.kind==='deferred-result')
      assert(item,start)
      assert.equal(item.to,library+'#'+target,start)
      assert.equal(item.consumption,mode)
      assert.deepEqual(item.path,[])
      assert.equal(result.truth,'unknown')
      assert.equal(result.complete,false)
      assert.equal((await read(start,'possible')).total,0)
      assert.equal((await read(start,'confirmed')).total,0)
    }
    for (const start of ['ignore','ordinary','discarded','now'])
      assert(!(await read(start)).items.some(e=>e.kind==='deferred-result'),start)
    assert.equal((await read('now','possible')).total,1)
    assert.equal((await read(library+'#stream.<generator>','confirmed')).total,1)
    put({[library]:files[library].replace('yield 1','return 1')})
    const incremental = await run('sync')
    assert(!(await read('result')).items.some(e=>e.kind==='deferred-result'))
    assert.equal((await read('result','confirmed')).total,1)
    assert.equal((await run('sync',{full:true})).factsSha,incremental.factsSha)
  }))

test('return cycles terminate and stay unmarked without a known deferred producer',()=>fixture({
  [library]:`def lazy(): yield 'value'
def first():
    if flag: return second()
    return lazy()
def second(): return first()
def opaque(): return other()
def other(): return opaque()`
},async root=>{
  await bus.dispatch('sync',{},{root})
  const {facts} = await bus.dispatch('facts',{},{root})
  assert.deepEqual(facts.deferredResults.map(e=>[e.from.split('#')[1],e.to.split('#')[1]]),[
    ['lazy','lazy.<generator>'],['first','second'],['first','lazy'],['second','first']])
}))
