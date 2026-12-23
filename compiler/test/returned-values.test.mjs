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

test('an explicit deferred view follows only returned producers and any later body access',()=>fixture(files,
  async(root,put)=>{
    const ask = (name,args={})=>bus.dispatch(name,args,{root})
    await ask('sync')
    const deferred = (start,args={})=>ask('effects',{start,kind:'write',view:'deferred',...args})
    const before = await ask('projection')
    for (const [start,mode,hops] of [['stream','sync',0],['launch','await',0],['async_iter','async',1],
      ['result','sync',2],['again','sync',3]]) {
      const r = await deferred(start)
      assert.equal(r.truth,'unknown',start)
      assert.equal(r.complete,false)
      assert.equal(r.counts.confirmed,0)
      assert.equal(r.counts.deferred,1,start)
      assert.equal(r.counts.unmatchedReturns,0)
      const [item]=r.items
      assert.equal(item.consumption,mode)
      assert.deepEqual(item.path.map(e=>e.consumption),[...Array(hops).fill('forward'),mode,undefined])
      assert.deepEqual(item.path.map(e=>e.provenance),[...Array(hops).fill('static'),'conditional','static'])
      assert.equal(item.binding,library+'#table')
      assert.equal(item.truth,'unknown')
      assert.equal(item.staticTruth,'unknown')
      assert.deepEqual(item.hypotheses,[])
      assert.deepEqual(item.assumptions,[])
      assert.equal((await deferred(start,{view:'possible'})).total,0)
      const short = await deferred(start,{depth:hops+1})
      assert.equal(short.total,0)
      assert(short.deferredTruncated)
      assert.equal((await deferred(start,{binding:item.binding,kind:'read'})).total,0)
    }
    for (const start of ['ordinary','discarded','now','ignore']) assert.equal((await deferred(start)).total,0)
    assert.deepEqual(await ask('projection'),before)
    put({[library]:files[library].replace('yield 1','return 1')})
    const edit = await ask('sync')
    assert.equal((await deferred('result')).total,0)
    assert.equal((await deferred('result',{view:'confirmed'})).total,1)
    assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
  }))

test('a returned invocation cannot borrow a discarded sibling or outlive its own dismissal',()=>fixture({
  'src/streams.js':`const state = new Map()
    class Writer {
      *steps() {state.set(1,true); yield 1}
      getResult() {this.steps(); return this.steps()}
      pass() {const it=this.steps(); return it}
    }`
},async root=>{
  const ask = (name,args={})=>bus.dispatch(name,args,{root,actor:'human'})
  await ask('sync')
  const deferred = (start='getResult')=>ask('effects',{start,view:'deferred'})
  const sites = (await ask('facts')).facts.uncertainties.filter(r=>r.enclosing.endsWith('#getResult@1'))
    .sort((a,b)=>a.site.column-b.site.column)
  assert.equal(sites.length,2)
  const result = await deferred()
  assert.deepEqual(result.items.map(r=>r.hypotheses),[[sites[1].id]])
  assert.equal(result.items[0].path[0].column,sites[1].site.column)
  assert.equal(result.items[0].path[1].kind,'consume')
  const pass = await deferred('pass')
  assert.equal(pass.total,0)
  assert.equal(pass.counts.unmatchedReturns,1)
  await ask('uncertainty dismiss',{id:sites[1].id,rationale:'Exclude only the second dynamic dispatch in this fixture.'})
  const dismissed = await deferred()
  assert.equal(dismissed.total,0)
  assert.equal(dismissed.counts.unmatchedReturns,1)
  assert.equal((await ask('effects',{start:'getResult',view:'possible'})).total,0)
}))

test('C# iterator creation and forwarding expose separate conditional effects through MCP-compatible queries',()=>fixture({
  'src/Stream.cs':`using System.Collections.Generic;
  class App {
    static int[] data;
    static IEnumerable<int> Generate() { yield return data[0]; }
    public static IEnumerable<int> Read() { return (Generate()); }
    public static void Discard() { Generate(); }
  }`
},async root=>{
  const ask = (name,args={})=>bus.dispatch(name,args,{root})
  await ask('sync')
  const [item] = (await ask('effects',{start:'Read',view:'deferred'})).items
  assert.equal(item?.binding,'src/Stream.cs#data')
  assert.equal(item.consumption,'sync')
  assert.equal(item.path.filter(e=>e.kind==='consume').length,1)
  assert.equal((await ask('effects',{start:'Read',view:'possible'})).total,0)
  assert.equal((await ask('effects',{start:'Discard',view:'deferred'})).total,0)
}))

test('the conditional view excludes eager work and separates alternatives, filters and page boundaries',()=>fixture({
  'src/queue.js':`const now=new Map(), red=new Map(), blue=new Map()
    function* one(){red.set(1,1);yield 1}
    async function* two(){blue.set(2,1);yield 2}
    export function choose(flag){now.set(0,1);return flag?one():two()}
    export const fixed=()=>false ? one():two()
    export const only=()=>true ? one():two()`
},async root=>{
  const run=(name,args={})=>bus.dispatch(name,args,{root})
  await run('sync')
  const read = (start,args={})=>run('effects',{start,view:'deferred',...args})
  const initial=await read('choose',{view:'confirmed'})
  assert.deepEqual(initial.items.map(i=>i.binding),['src/queue.js#now'])
  const first=await read('choose',{limit:1})
  assert.equal(first.total,2)
  assert.equal(first.counts.confirmed,initial.total)
  const second=await read('choose',{offset:first.nextOffset,limit:1})
  assert.deepEqual(first.counts,second.counts)
  for (const [item,mode,fn] of [[first.items[0],'sync','only'],[second.items[0],'async','fixed']]) {
    assert.equal(item.consumption,mode)
    assert.equal((await read(fn)).total,1)
    assert.equal((await read(fn,{binding:item.binding})).items[0].consumption,mode)
  }
  assert.equal((await read('choose',{view:'possible'})).total,0)
}))
