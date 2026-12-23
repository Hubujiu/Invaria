import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file='src/state.go', id=name=>file+'#'+name
const inspect=(program,check)=>fixture({[file]:'package sample\n'+program},async root=>{
  const run=(name,args={})=>bus.dispatch(name,args,{root})
  await run('sync')
  const {facts}=await run('facts')
  assert.deepEqual(facts.parseErrors,[])
  const accesses=name=>facts.accesses.filter(a=>a.from===id(name))
  const gaps=name=>facts.uncertainties.filter(u=>u.enclosing===id(name))
  await check({accesses,gaps,run})
})

test('Go scalar inputs are read at evaluation, independent of delivery or callee execution',()=>inspect(`var Count int
var Label = "tag"
var Inbox = make(chan int)
var Data = map[int]string{}
type Item struct { count int }
func take(int, string) {}
func (v *Item) send(){ take((Count), Label); take(v.count, (Label)); Inbox <- (Count) }
func change(){ Data[Count] = Label }
func shadow(Count int){ take(Count, "text"); Inbox <- Count }
`,async({accesses,gaps,run})=>{
  const reads=name=>accesses(name).map(a=>[a.binding,a.kind,a.contract.basis])
  const value=name=>[id(name),'read','field']
  assert.deepEqual(reads('send'),['Count','Label','Item.count','Label','Count'].map(value))
  assert.deepEqual(reads('change'),[[id('Data'),'write','index'],value('Count'),value('Label')])
  assert.deepEqual(reads('shadow'),[])
  assert(gaps('send').some(u=>u.kind==='unmodeled-boundary'))
  const result=await run('effects',{start:id('send'),binding:id('Count'),kind:'read'})
  assert.equal(result.staticTruth,'true')
  assert.equal(result.staticComplete,false)
}))

test('Go built-in contracts distinguish operands and require unshadowed declarations',()=>inspect(`import "reflect"
import u "unsafe"
var Count int
var Rows map[int]int
var Ptr *int
var Buffer []byte
type Item struct { src, dst []byte }
func (v *Item) fill(){ copy(v.dst, v.src); _=len(v.src); v.dst=append(v.dst,v.src...) }
func unknown(any) {}
func pass(){ unknown(Rows); unknown(Ptr); unknown(Buffer); unknown(&Count) }
func other(copy func([]byte,[]byte)){ copy(Buffer, Buffer) }
func check(){ _=u.Sizeof(Count); _=reflect.ValueOf(Count) }
`,({accesses,gaps})=>{
  const ops=accesses('fill').filter(a=>a.contract.basis==='intrinsic')
  assert.deepEqual(ops.map(a=>[a.method,a.kind,a.contract.role,a.binding]),[
    ['copy','write','destination',id('Item.dst')],['copy','read','source',id('Item.src')],
    ['len','read','source',id('Item.src')],['append','read','source',id('Item.src')]])
  assert(ops[0].argumentSite.column<ops[1].argumentSite.column)
  const write=gaps('fill').find(u=>u.subject.effectBound==='may-write')
  assert.deepEqual(write.evidence.flow.contract,{basis:'intrinsic',method:'append',role:'destination'})
  for (const fn of ['pass','other','check']) assert.deepEqual(accesses(fn),[])
  assert.deepEqual(gaps('pass').filter(u=>u.subject.effectBound==='may-escape').map(u=>u.subject.targetSymbol),
    ['Rows','Ptr','Buffer','Count'].map(id))
  assert(gaps('check').some(u=>u.kind==='reflection'))
  assert(gaps('other').some(u=>u.kind==='dynamic-dispatch'))
}))
