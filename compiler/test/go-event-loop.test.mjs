import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const app='src/desk/panel.go', service='src/desk/updates.go', order='src/desk/order.go'
const id=name=>app+'#'+name
const worker=name=>service+'#'+name
const scan=(files,check)=>fixture(files,async(root,put)=>{
  const run=(name,args={})=>bus.dispatch(name,args,{root})
  const refresh=async(changes={},full=false)=>{
    put(changes)
    const sync=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,sync}
  }
  const effects=(name,kind='write',view='possible')=>run('effects',{start:id(name),kind,view})
  return check((await refresh()).facts,{run,refresh,effects})
})
const possible=async(effects,name,kind='write')=>{
  const result=await effects(name,kind)
  assert.equal(result.complete,false)
  assert.equal(result.staticTruth,'unknown')
  assert.equal(result.truth,'unknown')
  assert.deepEqual((await effects(name,kind,'confirmed')).items,[])
  assert(result.items.every(item=>item.path[0].provenance==='candidate'))
  return result.items.map(i=>i.binding).sort()
}
const issue=(f,name)=>f.uncertainties.find(u=>u.enclosing===id(name) && u.kind==='unmodeled-boundary')
const ordering=`package desk
type ascending []int
func (a ascending) Len() int { return len(a) }
func (a ascending) Less(i,j int) bool { return a[i]<a[j] }
func (a ascending) Swap(i,j int) { a[i],a[j]=a[j],a[i] }
`
const source=`package desk
type Desk struct {
  inbox chan int
  audit chan chan int
  halt chan struct{}
  tick chan int
  values []int
}
func (d *Desk) Send(){ d.inbox <- 1 }
func (d *Desk) Snapshot(out chan int){ d.audit <- out }
func (d *Desk) Halt(){ d.halt <- struct{}{} }
func (d *Desk) Start(){ go d.serve() }
`
const process=`package desk
import sequence "sort"
var Setup, Handler, Periodic, Exit, Viewed, Init, Idle int
func view() int { Viewed++; return Viewed }
func (d *Desk) serve(){
  Setup++
  for _,v:=range d.values { Init+=v }
  for {
    sequence.Sort(ascending(d.values))
    if len(d.values)==0 { Idle++ }
    for {
      select {
      case v:= <-d.inbox:
        Handler+=v
      case <-d.tick:
        Periodic++
      case reply:= <-d.audit:
        reply <- view()
        continue
      case <-d.halt:
        Exit++
        return
      }
      break
    }
  }
}
`
const model={[app]:source,[service]:process,[order]:ordering}
const values=id('Desk.values')

test('Go launch, message, reply and termination see separate windows in a nested event loop',()=>scan(model,
  async(f,{effects})=>{
    for(const [entry,expected] of Object.entries({
      Start:[values,worker('Setup')],Send:[values,worker('Handler')],
      Snapshot:[worker('Viewed')],Halt:[worker('Exit')]
    })){
      const u=issue(f,entry)
      assert.equal(u.evidence.candidateSetClosed,false)
      assert.deepEqual(u.evidence.dispatchWindows.map(w=>w.target),[worker('serve')])
      assert.deepEqual(await possible(effects,entry),expected.sort(),entry)
      const reads=await possible(effects,entry,'read')
      assert.equal(reads.includes(values),['Start','Send'].includes(entry),entry)
    }
    const windows=name=>issue(f,name).evidence.dispatchWindows[0].ranges.map(r=>r.line)
    assert.deepEqual(windows('Start'),[6,7,9])
    assert.deepEqual(windows('Send'),[9,14])
    assert(!f.calls.some(c=>c.from===id('Start')))
  }))

test('Go loop restart needs an unambiguous backedge, and waits end a matched arm',()=>scan({
  [app]:`package desk
var Queue, Gate = make(chan int),make(chan int)
var Once, Reset, After, Other, Closed, Dormant, Reached int
func Send(){ Queue<-3 }
func wait(){ <-Gate; Other++ }
func interrupted(){
  for { Reset++; for {select {case <-Queue: Once++; continue}; break} }
}
func stopped(){
  for { Reset++; select {case <-Queue: Once++; return} }
}
func blocked(){
  for { Reset++; select {case <-Queue: Once++; wait(); After++} }
}
func gated(){
  for { <-Gate; select {case <-Queue: Dormant++} }
}
func checked(){
  for { select {case _,ok:= <-Queue: if !ok {Closed++; return}; Reached++} }
}
func conditional(ok bool){
  for ok {select {case <-Queue: Dormant++}}
}
func label(){
  outer: for { Reset++; for {select {case <-Queue: Dormant++}; break outer} }
}
func unreachable(){
  for { return; select {case <-Queue: Dormant++} }
}
`},async(f,{effects})=>{
  assert.deepEqual(await possible(effects,'Send'),[id('Once'),id('Reached')])
  assert.deepEqual(issue(f,'Send').evidence.candidates.map(c=>c.name).sort(),['blocked','checked','interrupted','stopped'])
}))

test('Go startup stops at a receiving range, a loop-body wait and a guard before an arbitrary branch',()=>scan({
  [app]:`package desk
var Items []int
var Gate=make(chan int)
var Before, After, Scheduled, Conditional int
func Good(){ go ready() }
func Blocking(){ go blocked() }
func Channel(){ go channel() }
func Guard(){ go guard() }
func ready(){ Before++; for range Items { Scheduled++ }; for { After++; <-Gate; Conditional++ } }
func blocked(){ Before++; for range Items { <-Gate; Scheduled++ }; After++ }
func channel(){ Before++; for range Gate { Scheduled++ }; After++ }
func guard(){ Before++; if len(Items)>0 { Conditional++ }; After++; <-Gate }
`},async(f,{effects})=>{
  assert.deepEqual(await possible(effects,'Good'),[id('After'),id('Before')])
  for(const fn of ['Blocking','Channel','Guard']) assert.deepEqual(await possible(effects,fn),[id('Before')],fn)
}))

test('Go sorting contracts cannot be borrowed from a mock, a copy, an unknown method or a different input',()=>scan({
  [app]:`package desk
import builtin "sort"
import "slices"
import fake "example.org/sort"
type Deck struct{ data []int }
func copyToOrder(x []int) ascending { return append(ascending{},x...) }
func (d *Deck) Good(){ builtin.Stable(ascending(d.data)); slices.Sort(d.data) }
func (d *Deck) Ignore(){
  fake.Sort(ascending(d.data))
  builtin.Sort(copyToOrder(d.data))
  builtin.Slice(d.data)
  builtin.Sort(d.data)
  builtin.Sort(descending(d.data))
}
func (d *Deck) Shadow(builtin device){ builtin.Sort(ascending(d.data)) }
func (d *Deck) Local(){ ascending:=copyToOrder; builtin.Sort(ascending(d.data)) }
`,[order]:ordering+ordering.replaceAll('ascending','descending').replace('a[i],a[j]=a[j],a[i]','_ = i')
},f=>{
  const sort=fn=>f.uncertainties.filter(u=>u.enclosing===id(fn) && u.reason.code.startsWith('VALUE_'))
  assert.deepEqual(sort('Good').map(u=>[u.subject.effectBound,...u.evidence.flow.targets]),[
    ['may-read',id('Deck.data')],['may-write',id('Deck.data')],
    ['may-read',id('Deck.data')],['may-write',id('Deck.data')]
  ])
  for(const fn of ['Ignore','Shadow','Local']) assert.deepEqual(sort(fn),[],fn)
  assert(!f.accesses.some(a=>a.binding===id('Deck.data') && a.kind==='write'))
}))

test('Go changing a sort contract or loop exit withdraws old dispatch and invalidates the review',()=>scan(
  model,async(f,{effects,refresh,run})=>{
    const send=issue(f,'Send')
    await run('uncertainty dismiss',{id:send.id,rationale:'Reviewed this loop continuation'})
    const noRestart=await refresh({[service]:process.replace('Handler+=v','Handler+=v; continue')})
    assert(noRestart.sync.stale.includes(send.id))
    assert.deepEqual(await possible(effects,'Send'),[worker('Handler')])
    assert.equal(noRestart.sync.factsSha,(await refresh({},true)).sync.factsSha)
    const changed=await refresh({[service]:process,[order]:ordering.replace('a[i],a[j]=a[j],a[i]','_ = i')})
    assert.deepEqual(await possible(effects,'Send'),[worker('Handler')])
    assert.deepEqual(await possible(effects,'Start'),[worker('Setup')])
    assert.equal(changed.sync.factsSha,(await refresh({},true)).sync.factsSha)
    const replaced=await refresh({[order]:ordering,[service]:process+'func (d *Desk) reset(){ d.inbox=nil }\n'})
    assert.deepEqual(issue(replaced.facts,'Send').evidence.candidates,[])
    assert.deepEqual(await possible(effects,'Send'),[])
    assert.equal(replaced.sync.factsSha,(await refresh({},true)).sync.factsSha)
  }))

test('Go indexed launches cannot take an entire handler through the conversion-shaped syntax',()=>scan({
  [app]:`package desk
var Input=make(chan int)
var Done int
func waitForInput(n int){ <-Input; Done+=n }
var workers=map[int]func(int){1:waitForInput}
func Launch(k int){ go workers[k](1) }
func Literal(){ go workers[1](1) }
func Plain(k int){ workers[k](1) }
`},async(f,{effects})=>{
  for (const fn of ['Launch','Literal']) {
    assert.deepEqual(issue(f,fn).evidence.candidates,[])
    assert.deepEqual(await possible(effects,fn),[])
  }
  assert.deepEqual(await possible(effects,'Plain'),[id('Done')])
}))

test('Go sort evidence depends on the actual adapter even with unchanged source coordinates',()=>scan(
  model,async(f,{refresh,run})=>{
    const find=facts=>facts.uncertainties.find(u=>u.enclosing===worker('serve') &&
      u.reason.code==='VALUE_WRITE' && u.reason.expression.startsWith('sequence.Sort'))
    const observed=find(f)
    await run('uncertainty dismiss',{id:observed.id,rationale:'Reviewed the original comparison order'})
    const changed=await refresh({[order]:ordering.replace('a[i]<a[j]','a[i]>a[j]')})
    assert(changed.sync.stale.includes(observed.id))
    assert.deepEqual(find(changed.facts).evidence.flow.targets,[values])
    assert.equal(changed.sync.factsSha,(await refresh({},true)).sync.factsSha)
    const removed=await refresh({[order]:ordering.replace('return len(a)','return 0')})
    assert.equal(find(removed.facts),undefined)
    assert.equal(removed.sync.factsSha,(await refresh({},true)).sync.factsSha)
  }))
