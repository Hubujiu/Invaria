import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const api = 'src/shop/jobs.go', service = 'src/shop/service.go', types = 'src/shop/types.go'
const entry = name => api+'#'+name
const worker = name => service+'#'+name
const scan = (files,check)=>fixture(files,async(root,put)=>{
  const run = (name,args={})=>bus.dispatch(name,args,{root})
  const refresh = async(changes={},full=false)=>{
    put(changes)
    const sync = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {sync,facts}
  }
  const effects = (start,binding,kind='write',view='confirmed')=>run('effects',{start,binding,kind,view})
  return check((await refresh()).facts,{run,refresh,effects})
})
const issues = (f,id)=>f.uncertainties.filter(u=>u.enclosing===id && u.kind==='unmodeled-boundary')
const targets = u=>u.evidence.candidates.map(c=>c.symbolId)
const open = result=>{
  assert.equal(result.complete,false)
  assert.equal(result.staticComplete,false)
  assert.equal(result.staticTruth,'unknown')
  assert.equal(result.truth,'unknown')
}
const model = {
  [types]:`package shop
type Inbox[T any] chan T
type Desk[T any] struct { pending Inbox[T]; retry chan T }
type Totals struct { cells map[int]int }
func (t *Totals) Record() { t.cells[0] = t.cells[1] + 1 }
`,
  [api]:`package shop
func (d *Desk[T]) Submit(x T) { d.pending <- x }
func (d *Desk[T]) Offer(x T) { select {case d.pending <- x: default:} }
func (d *Desk[T]) Retry(x T) { d.retry <- x }
`,
  [service]:`package shop
func (d *Desk[T]) Worker(){
  totals := Totals{cells:make(map[int]int)}
  for range d.pending { totals.Record() }
}
`
}

test('Go send and offer follow only matching receiver declarations through open paths',()=>scan(model,async(f,{effects})=>{
  const cells = types+'#Totals.cells'
  const consumer = worker('Worker')
  const call = f.uncertainties.find(u=>u.enclosing===consumer && u.kind==='dynamic-dispatch')
  assert.deepEqual(call.evidence.flow.targets,[types+'#Record'])
  assert(call.evidence.flow.declared)
  assert.equal(issues(f,consumer).length,1)
  for (const name of ['Submit','Offer']) {
    const start = entry(name)
    const [send] = issues(f,start)
    assert.deepEqual(targets(send),[consumer])
    assert.equal(send.evidence.candidateSetClosed,false)
    assert(!f.calls.some(c=>c.from===start))
    for (const kind of ['read','write']) {
      const confirmed = await effects(start,cells,kind)
      open(confirmed)
      assert.deepEqual(confirmed.items,[])
      const possible = await effects(start,cells,kind,'possible')
      open(possible)
      assert.deepEqual(possible.items[0].path.map(e=>[e.to,e.provenance]),
        [[consumer,'candidate'],[types+'#Record','candidate'],[cells,'static']])
      assert.deepEqual(possible.items[0].hypotheses,[send.id,call.id].sort())
    }
  }
  const retry = await effects(entry('Retry'),cells,'write','possible')
  open(retry)
  assert.deepEqual(retry.items,[])
}))

test('Go sends keep unmatched, directional and escaped channels open without inventing consumption',()=>scan({
  [api]:`package shop
type Wire chan int
type Sink chan<- int
type Feed <-chan int
var Input = make(Wire, 4)
var Out Sink
var In Feed
var Count int
func Send() { Input <- 1 }
func Take() { n, ok := <-Input; if ok { Count += n } }
func ViaParameter(Input chan int) { Input <- 1 }
func ViaLocal() { Input := make(chan int); Input <- 2 }
func ViaAlias() { q := Input; q <- 3 }
func OneWay() { Out <- 1 }
func Receiver() { for range In {} }
func ParamReceiver(x <-chan int) { for range x {} }
func CopyReceiver() { q:=Input; for range q {} }
func Escape() chan int { return Input }
func ThroughResult() { for range Escape(){} }
func Stop() { close(Input) }
func ShadowClose(close func(chan int)) { close(Input) }
func Ordinary(xs []int){ for range xs{} }
`,
  'src/other/jobs.go':`package shop
var Input = make(chan int)
func Other() { <-Input }
`
},async(f,{effects})=>{
  assert.deepEqual(targets(issues(f,entry('Send'))[0]),[entry('Take')])
  for (const name of ['ViaParameter','ViaLocal','ViaAlias','OneWay','Receiver','ParamReceiver',
    'CopyReceiver','ThroughResult','Stop']) {
    const [u] = issues(f,entry(name))
    assert(u,name)
    assert.deepEqual(targets(u),[])
    const result = await effects(entry(name),entry('Count'),'write','possible')
    open(result)
    assert.deepEqual(result.items,[])
  }
  const escape = f.uncertainties.find(u=>u.enclosing===entry('Escape'))
  assert.equal(escape.subject.effectBound,'may-escape')
  assert.equal(escape.subject.targetSymbol,entry('Input'))
  assert.deepEqual((await effects(entry('Escape'),entry('Count'),'write','possible')).items,[])
  assert.deepEqual(issues(f,entry('ShadowClose')),[])
  assert.deepEqual(issues(f,entry('Ordinary')),[])
  assert.equal((await effects(entry('Ordinary'),entry('Count'))).complete,true)
}))

test('Go whole-function candidates cannot borrow writes from preceding statements or competing select arms',()=>scan({
  [api]:`package shop
var Sink = make(chan int)
var Other = make(chan int)
var N int
func Publish() { Sink <- 1 }
func Earlier() { N++; <-Sink }
func Branch() { select {case <-Sink: case <-Other: N++} }
func Conditional(ok bool) { if ok { <-Sink } else { N++ } }
func Delayed() { _ = func() { <-Sink; N++ } }
`
},async(f,{effects})=>{
  const sender = entry('Publish')
  const [u] = issues(f,sender)
  assert(u)
  assert.deepEqual(targets(u),[])
  for (const name of ['Earlier','Branch','Conditional']) assert(issues(f,entry(name)).length)
  assert.deepEqual(issues(f,entry('Delayed')),[])
  open(await effects(sender,entry('N')))
  assert.deepEqual((await effects(sender,entry('N'),'write','possible')).items,[])
}))

test('Go scheduling leaves the task open, evaluates its arguments now and cannot confirm asynchronous built-ins',()=>scan({
  [api]:`package shop
var Opaque int
var Count int
var Table = map[string]int{}
func next() int { Opaque++; return Opaque }
func apply(i int) { Count+=i }
func Launch(){ go apply(next()) }
func Immediate(){ apply(next()) }
func Inline(){ go func(){ Count++ }() }
func Save(){ _ = func(){ Count++ } }
func Purge(){ go clear(Table) }
func change(rows map[string]int){ delete(rows, "job") }
func Forward(){ go change(Table) }
`
},async(f,{effects})=>{
  assert.deepEqual(f.calls.filter(c=>c.from===entry('Launch')).map(c=>c.to),[entry('next')])
  assert.equal((await effects(entry('Launch'),entry('Opaque'))).staticTruth,'true')
  assert.equal((await effects(entry('Immediate'),entry('Count'))).staticTruth,'true')
  for (const name of ['Launch','Inline','Purge','Forward']) {
    const target = entry(['Purge','Forward'].includes(name)?'Table':'Count')
    open(await effects(entry(name),target))
    const possible = await effects(entry(name),target,'write','possible')
    open(possible)
    assert.equal(possible.items.length,1,name)
    assert.equal(possible.items[0].path[0].provenance,'candidate')
  }
  assert.equal((await effects(entry('Save'),entry('Count'))).complete,true)
  assert.deepEqual((await effects(entry('Save'),entry('Count'),'write','possible')).items,[])
}))

test('Go incremental edits invalidate a reviewed receiver and remove obsolete channel links',()=>scan(model,
  async(f,{run,refresh,effects})=>{
    const start = entry('Submit'), cells = types+'#Totals.cells'
    const [u] = issues(f,start)
    const status = async()=>(await run('uncertainty inspect',{id:u.id})).uncertainty.status
    await run('uncertainty resolve',{id:u.id,to:worker('Worker'),rationale:'Reviewed one possible delivery.'})
    assert.equal(await status(),'resolved')
    const edit = await refresh({[service]:model[service].replace('totals.Record()', 'totals.Record(); totals.Record()')})
    assert.deepEqual(edit.sync.stale,[u.id])
    assert.equal(await status(),'stale')
    const moved = await refresh({[service]:model[service].replace('d.pending','d.retry')})
    assert.deepEqual(targets(issues(moved.facts,start)[0]),[])
    assert.deepEqual(targets(issues(moved.facts,entry('Retry'))[0]),[worker('Worker')])
    assert.deepEqual((await effects(start,cells,'write','possible')).items,[])
    assert.equal(moved.sync.factsSha,(await refresh({},true)).sync.factsSha)
    const gone = await refresh({[service]:null})
    assert.deepEqual(targets(issues(gone.facts,entry('Retry'))[0]),[])
    assert.equal(gone.sync.factsSha,(await refresh({},true)).sync.factsSha)
    const restored = await refresh({[service]:model[service]})
    assert.deepEqual(targets(issues(restored.facts,start)[0]),[worker('Worker')])
    assert.notEqual(await status(),'resolved')
    assert.equal(restored.sync.factsSha,(await refresh({},true)).sync.factsSha)
  }))

test('Go channel ranges preserve uncertainty after rebinding or projection without matching an arbitrary instance',()=>scan({
  [api]:`package shop
type Counter struct { incoming chan int }
var Out = make(chan int)
var Scores = map[int]int{}
func (c *Counter) Submit(){ c.incoming <- 42 }
func ByParameter(c *Counter) { for n:=range c.incoming { Scores[n]++ } }
func Projected(in []chan int) { for n:=range in[0] { Scores[n]++ } }
func Converted() { for n:=range (<-chan int)(Out) { Scores[n]++ } }
func Replaced(in chan int) { in=make(chan int); for range in {} }
func Made() { for range make(chan int) {} }
func Unrelated(in []int) { for range in {} }
func Paused(in chan int) { old:=Scores; <-in; old[0]++ }
func Flush(in chan int) { old:=Scores; in<-1; old[0]++ }
`
},async(f,{effects})=>{
  const [send] = issues(f,entry('Submit'))
  assert.deepEqual(targets(send),[])
  for (const name of ['ByParameter','Projected','Converted','Replaced','Made']) {
    assert.equal(issues(f,entry(name)).length,1,name)
  }
  assert.deepEqual(issues(f,entry('Unrelated')),[])
  for (const name of ['Paused','Flush']) {
    const result = await effects(entry(name),entry('Scores'),'write','possible')
    open(result)
    assert.equal(result.items[0].path[0].provenance,'candidate')
  }
}))

test('Go channel type edits invalidate reviews even if both endpoint bodies remain unchanged',()=>scan({
  [types]:'package shop\ntype Wire chan int\nvar Messages = make(Wire, 2)\n',
  [api]:'package shop\nfunc Put(){ Messages <- 1 }\n',
  [service]:'package shop\nfunc Consume(){ <-Messages }\n'
},async(f,{run,refresh})=>{
  const [send] = issues(f,entry('Put'))
  assert.deepEqual(targets(send),[worker('Consume')])
  await run('uncertainty resolve',{id:send.id,to:worker('Consume'),rationale:'Reviewed the current wire format.'})
  const edit = await refresh({[types]:'package shop\ntype Wire chan uint64\nvar Messages = make(Wire, 2)\n'})
  assert.deepEqual(edit.sync.stale,[send.id])
  assert.notEqual(issues(edit.facts,entry('Put'))[0].dependencyDigest,send.dependencyDigest)
  assert.equal(edit.sync.factsSha,(await refresh({},true)).sync.factsSha)
}))

test('Go competing consumers stay open beyond the candidate preview and bounded matching budget',()=>{
  const consumers = n=>'package shop\n' + Array.from({length:n},(_,i)=>
    'func Consumer'+i+'(){ <-Messages; N++ }').join('\n')
  return scan({
    [api]:'package shop\nvar Messages = make(chan int)\nvar N int\nfunc Send(){ Messages <- 1 }\n',
    [service]:consumers(17)
  },async(f,{refresh,effects})=>{
    const [send] = issues(f,entry('Send'))
    assert.equal(send.evidence.candidates.length,16)
    assert.equal(send.evidence.candidateCount,17)
    assert.equal(send.evidence.candidateSetClosed,false)
    const over = await refresh({[service]:consumers(65)})
    const [unmatched] = issues(over.facts,entry('Send'))
    assert.equal(unmatched.evidence.candidateSetClosed,false)
    assert.match(unmatched.reason.summary,/limit/)
    assert.deepEqual(targets(unmatched),[])
    const result = await effects(entry('Send'),entry('N'),'write','possible')
    open(result)
    assert.deepEqual(result.items,[])
    assert.equal(over.sync.factsSha,(await refresh({},true)).sync.factsSha)
  })
})

const guarded = {
  [api]:`package shop
var Jobs=make(chan int)
var Work, Closing, Stopped, OnIdle, Fallback int
func Submit(){ Jobs <- 1 }
func Drain(){ for value:=range Jobs { Work+=value }; Closing++ }
func Finish(){ _,ok:=<-Jobs; if !ok { Stopped++ } }
func Handle(){ value,ok:=<-Jobs; if ok { Work+=value } else { OnIdle++ } }
func Multi(){ value:=<-Jobs; switch value {case 1: Work++; default: Fallback++} }
func Start(){ go Drain() }
func Inline(){ go func(){ <-Jobs; Work++ }() }
`
}
test('Go scheduling and ordinary sends cannot claim shutdown effects or unselected message handlers',()=>
  scan(guarded,async(f,{effects})=>{
    for (const [caller,forbidden] of [
      ['Submit',['Closing','Stopped','OnIdle','Fallback']],
      ['Start',['Closing','Work']],
      ['Inline',['Work']]
    ]) {
      const start = entry(caller)
      assert(issues(f,start).length)
      for (const name of forbidden) {
        const result = await effects(start,entry(name),'write','possible')
        open(result)
        assert.deepEqual(result.items,[],caller+' / '+name)
      }
    }
    // The worker's own facts and a direct analysis of its body stay intact.
    assert.equal((await effects(entry('Drain'),entry('Closing'))).staticTruth,'true')
    assert.equal((await effects(entry('Finish'),entry('Stopped'))).staticTruth,'true')
  }))

test('Go a waiting receiver withdraws an earlier launch hypothesis after a source edit',()=>
  scan({[api]:guarded[api].replace('go Drain()','go active()')+'func active(){ Work++ }\n'},
    async(f,{effects,refresh,run})=>{
      const start = entry('Start')
      const [launch] = issues(f,start)
      const query = ()=>effects(start,entry('Work'),'write','possible')
      assert.equal((await query()).total,1)
      await run('uncertainty resolve',{id:launch.id,to:entry('active'),rationale:'Reviewed task in this version.'})
      const changed = await refresh({[api]:guarded[api].replace('go Drain()','go active()')+
        'func active(){ <-Jobs; Work++ }\n'})
      assert(changed.sync.stale.includes(launch.id))
      open(await query())
      assert.equal((await query()).total,0)
      assert.equal(changed.sync.factsSha,(await refresh({},true)).sync.factsSha)
    }))

const slot = {
  [types]:'package shop\nvar Queue,Unrelated chan int = make(chan int,1),nil\nvar N int\nfunc init(){}\n',
  [api]:'package shop\nfunc Send(){ Queue <- 3 }\n',
  [service]:'package shop\nfunc Take(){ n:= <-Queue; N+=n }\n'
}
for (const [label,file,edit] of [
  ['nil in init',types,slot[types].replace('init(){}','init(){ Queue=nil }')],
  ['nil before a send',api,slot[api].replace('Queue <-','Queue=nil; Queue <-')],
  ['nil at declaration',types,slot[types].replace(' = make(chan int,1),nil','')],
  ['parallel replacement',types,slot[types]+'func replace(){ Unrelated,Queue=Queue,make(chan int) }\n'],
  ['escaped address',service,slot[service]+'func address() *chan int { return &(Queue) }\n']
]) test('Go channel identity and review expire on '+label,()=>scan(slot,async(f,{effects,run,refresh})=>{
  const start=entry('Send'),consumer=worker('Take'),binding=types+'#N'
  const [send] = issues(f,start)
  assert.deepEqual(targets(send),[consumer])
  await run('uncertainty resolve',{id:send.id,to:consumer,rationale:'Temporary channel assumption.'})
  assert.equal((await effects(start,binding)).truth,'true')
  const changed=await refresh({[file]:edit})
  assert(changed.sync.stale.includes(send.id))
  assert.deepEqual(targets(issues(changed.facts,start)[0]),[])
  open(await effects(start,binding))
  const possible=await effects(start,binding,'write','possible')
  open(possible)
  assert.deepEqual(possible.items,[])
  assert.equal(changed.sync.factsSha,(await refresh({},true)).sync.factsSha)
  const restored=await refresh({[file]:slot[file]})
  assert.deepEqual(targets(issues(restored.facts,start)[0]),[consumer])
  assert.equal((await run('uncertainty inspect',{id:send.id})).uncertainty.status,'stale')
}))

test('Go assignments to a different channel and a shadow do not invalidate delivery',()=>
  scan(slot,async(f,{run,refresh,effects})=>{
    const [send]=issues(f,entry('Send'))
    await run('uncertainty resolve',{id:send.id,to:worker('Take'),rationale:'Reviewed package queue.'})
    const changed=await refresh({[types]:slot[types].replace('init(){}',
      'init(){ Unrelated=make(chan int); Queue:=make(chan int); Queue=nil; _=Queue }')})
    assert.deepEqual(changed.sync.stale,[])
    assert.deepEqual(targets(issues(changed.facts,entry('Send'))[0]),[worker('Take')])
    assert.equal((await effects(entry('Send'),types+'#N')).truth,'true')
  }))

const delivery={
  [api]:`package shop
var Jobs=make(chan int)
var Other=make(chan int)
func Send(){ Jobs <- 1 }
func Alternate(){ Other <- 2 }
func Both(){ Send(); Alternate() }
`,
  [service]:`package shop
var Work,Selected,Positive,Survived,Closed,Idle,Elsewhere,Done int
func Drain(){ for v:=range Jobs { Work+=v }; Closed++ }
func Choose(){ /* 🚲 */ select { case <-Jobs: Selected++; case <-Other: Elsewhere++; default: Idle++ }; Done++ }
func Handle(){ _,ok:=<-Jobs; if ok { Positive++ } else { Closed++ }; Done++ }
func Leave(){ _,ok:=<-Jobs; if !ok { Closed++; return }; Survived++ }
func ClosedOnly(){ _,ok:=<-Jobs; if !ok { Closed++ } }
`
}

test('Go delivery ranges include the active arm and exclude closure, competing select arms and cleanup',()=>
  scan(delivery,async(f,{run,effects})=>{
    const sender=entry('Send'), other=entry('Alternate'), choose=worker('Choose')
    const [send]=issues(f,sender)
    assert.deepEqual(targets(send),['Choose','Drain','Handle','Leave'].map(worker))
    assert.equal(send.evidence.dispatchWindows.length,4)
    const exact=send.evidence.dispatchWindows.find(w=>w.target===choose).ranges
    const line=delivery[service].split('\n')[3]
    const column=line.indexOf('Selected++')+1
    assert.deepEqual(exact,[{file:service,line:4,column,end:4,endColumn:column+'Selected++'.length}])
    for (const [start,names] of [[sender,['Work','Selected','Positive','Survived']],
      [other,['Elsewhere']],[entry('Both'),['Work','Selected','Positive','Survived','Elsewhere']]]) {
      const found=await effects(start,undefined,'write','possible')
      open(found)
      assert.deepEqual(found.items.map(item=>item.binding).sort(),names.map(worker).sort())
      for (const hit of found.items) assert(hit.path.some(edge=>edge.dispatchRanges))
      assert.equal((await effects(start,undefined)).total,0)
    }
    assert.equal((await effects(choose,worker('Idle'))).staticTruth,'true')
    await assert.rejects(run('uncertainty resolve',{id:send.id,to:choose,rationale:'A single arm cannot confirm a whole call.'}),
      {code:'INVALID_RESOLUTION'})
  }))

const packets={
  [types]:`package shop
type Action int
const(
    enable Action=iota
    pause
    erase
)
type Packet struct { key Action; id int }
var Jobs=make(chan Packet,8)
`,
  [api]:`package shop
func Enable(){ Jobs <- Packet{key:enable,id:1} }
func Pause(){ Jobs <- Packet{id:2,key:pause} }
func Unknown(k Action){ Jobs <- Packet{key:k} }
func Shadow(){ enable:=pause; Jobs <- Packet{key:enable} }
func Omitted(){ Jobs <- Packet{id:7} }
`,
  [service]:`package shop
var Writes,Pauses,Removals,Idle,Exit int
func record(){ Writes++ }
func Worker(){
  for msg:=range Jobs {
    switch msg.key {
    case enable: record()
    case pause: Pauses++
    case erase: Removals++
    default: Idle++
    }
  }
  Exit++
}
`
}

test('Go explicit message tags choose matching handler statements without confirming delivery',()=>
  scan(packets,async(f,{run,refresh,effects})=>{
    const send=entry('Enable'),[issue]=issues(f,send)
    assert.deepEqual(targets(issue),[worker('Worker')])
    const candidates=start=>effects(start,undefined,'write','possible')
    const active=await candidates(send)
    open(active)
    assert.deepEqual(active.items.map(i=>i.binding),[worker('Writes')])
    assert.deepEqual(active.items[0].path.map(e=>e.to),['Worker','record','Writes'].map(worker))
    assert.equal(active.items[0].path[0].dispatchRanges[0].line,7)
    assert.equal(active.items[0].path[1].dispatchRanges,undefined)
    assert.deepEqual((await candidates(entry('Pause'))).items.map(i=>i.binding),[worker('Pauses')])
    for (const name of ['Unknown','Shadow','Omitted']) {
      assert.deepEqual(targets(issues(f,entry(name))[0]),[])
      open(await candidates(entry(name)))
      assert.equal((await candidates(entry(name))).total,0)
    }
    await run('uncertainty dismiss',{id:issue.id,rationale:'Reviewed a prior handler only.'})
    const changed=await refresh({[service]:packets[service].replace('record()\n    case','Pauses++\n    case')})
    assert(changed.sync.stale.includes(issue.id))
    assert.deepEqual((await candidates(send)).items.map(i=>i.binding),[worker('Pauses')])
    assert.equal(changed.sync.factsSha,(await refresh({},true)).sync.factsSha)
    for (const action of ['msg.key=pause','p:=&msg; p.key=pause','enable:=pause; _=enable']) {
      const edit=await refresh({[service]:packets[service].replace('switch msg.key',action+'; switch msg.key')})
      assert.deepEqual(targets(issues(edit.facts,send)[0]),[],action)
      assert.equal((await candidates(send)).total,0)
    }
  }))

test('Go dispatch overflow leaves an open frontier and never publishes partial ranges',()=>{
  const receiver=(count,ranges=1)=>'package shop\nvar N,Closed int\n'+Array.from({length:count},(_,i)=>
    'func Dispatch'+i+'(){for value:=range Jobs{'+('switch value {case 1:N++};').repeat(ranges)+'};Closed++}').join('\n')
  return scan({...delivery,[service]:receiver(1,16)},async(f,{effects,refresh})=>{
    const sender=entry('Send')
    assert.equal(issues(f,sender)[0].evidence.dispatchWindows[0].ranges.length,16)
    for(const source of [receiver(1,17),receiver(17)]) {
      const {facts}=await refresh({[service]:source})
      assert.deepEqual(targets(issues(facts,sender)[0]),[])
      const result=await effects(sender,worker('N'),'write','possible')
      open(result)
      assert.equal(result.total,0)
    }
  })
})

test('Go nested tag switches cannot borrow unrelated events or contradictory guards',()=>scan({
  [types]:packets[types].replace('id int','id int; batches []int')+'var Other=make(chan int)\n',
  [api]:packets[api],
  [service]:`package shop
var Good,Blocked,Identical,Wrong int
func Serve(){ for msg:=range Jobs {
  for _,i:=range msg.batches { switch msg.key {case enable:Good+=i} }
} }
func Paused(){ for msg:=range Jobs {
  for range Other { switch msg.key {case enable:Blocked++} }
} }
func Double(){ for msg:=range Jobs {
  if msg.key==pause { switch msg.key {case enable:Identical++} }
} }
func Never(){ for msg:=range Jobs {
  if false { switch msg.key {case enable:Wrong++} }
} }`
},async(f,{effects})=>{
  const start=entry('Enable')
  assert.deepEqual(targets(issues(f,start)[0]),[worker('Serve')])
  const result=await effects(start,undefined,'write','possible')
  open(result)
  assert.deepEqual(result.items.map(row=>row.binding),[worker('Good')])
}))

test('Go a custom make function is not an allocation even with an explicit channel result',()=>scan({
  [types]:`package shop
var count int
var Queue chan int = make(count)
var N int`,
  [api]:slot[api],
  [service]:slot[service]+'func make(x int) chan int { return nil }\n'
},async(f,{effects})=>{
  assert.deepEqual(targets(issues(f,entry('Send'))[0]),[])
  const query=await effects(entry('Send'),types+'#N','write','possible')
  open(query)
  assert.equal(query.total,0)
}))

test('Go channel member replacement invalidates its declaration without affecting a distinct type',()=>
  scan(model,async(f,{refresh,effects})=>{
    const start=entry('Submit')
    assert.deepEqual(targets(issues(f,start)[0]),[worker('Worker')])
    for (const change of [
      'func reset[T any](x *Desk[T]){x.pending=nil}',
      'func (x *Desk[T]) replace(){ *x=Desk[T]{} }',
      'func (x *Desk[T]) leak() *Inbox[T] {return &x.pending}'
    ]) {
      const {facts}=await refresh({[service]:model[service]+change+'\n'})
      assert.deepEqual(targets(issues(facts,start)[0]),[],change)
      const result=await effects(start,types+'#Totals.cells','write','possible')
      open(result)
      assert.equal(result.total,0)
    }
    const {facts}=await refresh({[service]:model[service]+
      'type Other struct{pending chan int}\nfunc (x *Other) reset(){ x.pending=nil }\n'})
    assert.deepEqual(targets(issues(facts,start)[0]),[worker('Worker')])
  }))

const startup = {
  [api]:`package shop
func Launch(){ go worker() }
func Send(){ go send() }
func Choose(){ go choose() }
func Early(){ go quit() }
func Loop(){ go loop() }
func Inline(){ go func(){ prepare(); <-ready(); After++ }() }
func Chain(){ go chain() }
func Relay(){ go relay() }
func Arguments(){ go passed(input()) }
`,
  [service]:`package shop
var Jobs=make(chan int)
var Other=make(chan int)
var Prep,Input,Selector,After,Later,Arm,Done,Setup int
func prepare(){ Prep++ }
func input() int { Input++; return 1 }
func ready() chan int { Selector++; return Jobs }
func finish(n int){ Later+=n }
func worker(){ Setup++; defer finish(input()); prepare(); <-Jobs; After++ }
func send(){ prepare(); Jobs <- input(); After++ }
func choose(){ prepare(); select { case <-ready(): Arm++; case Other <- input(): Done++; default: Later++ }; After++ }
func quit(){ prepare(); return; <-Jobs; After++ }
func loop(){ prepare(); for range Jobs { break }; After++ }
func chain(){ prepare(); worker(); <-Jobs; After++ }
func relay(){ worker() }
func passed(n int){ prepare(); <-Jobs; After+=n }
`
}
test('Go launch windows admit immediate evaluation and stop before channel delivery or a deferred call',()=>
  scan(startup,async(f,{effects})=>{
    for (const [name,expected] of Object.entries({
      Launch:['Prep','Input','Setup'],Send:['Prep','Input'],Choose:['Prep','Selector','Input'],
      Early:['Prep'],Loop:['Prep'],Inline:['Prep','Selector'],Chain:['Prep'],Relay:[]
    })) {
      const start=entry(name)
      const [launch]=issues(f,start)
      assert.equal(launch.evidence.candidateSetClosed,false)
      const query=await effects(start,undefined,'write','possible')
      open(query)
      assert.deepEqual(query.items.map(row=>row.binding).sort(),expected.map(worker).sort(),name)
      for (const row of query.items) {
        assert.equal(row.path[0].provenance,'candidate')
        assert.deepEqual(row.path[0].dispatchRanges,launch.evidence.dispatchWindows[0].ranges)
      }
      assert.equal((await effects(start,undefined)).total,0)
    }
    const start=entry('Arguments')
    assert.equal((await effects(start,worker('Input'))).staticTruth,'true')
    assert.equal((await effects(start,worker('Prep'),'write','possible')).total,1)
    assert.equal((await effects(start,worker('After'),'write','possible')).total,0)
    assert.equal((await effects(worker('worker'),worker('After'))).staticTruth,'true')
  }))

test('Go moving an operation across a receive changes its launch evidence, including after a rebuild',()=>
  scan(startup,async(f,{run,refresh,effects})=>{
    const start=entry('Launch')
    const [launch]=issues(f,start)
    await run('uncertainty dismiss',{id:launch.id,rationale:'Reviewed the original startup sequence.'})
    const edited=await refresh({[service]:startup[service].replace('prepare(); <-Jobs; After++',
      'After++; <-Jobs; prepare()')})
    assert(edited.sync.stale.includes(launch.id))
    const query=()=>effects(start,undefined,'write','possible')
    const changed=await query()
    assert.deepEqual(changed.items.map(i=>i.binding).sort(),['After','Input','Setup'].map(worker))
    const full=await refresh({},true)
    assert.equal(edited.sync.factsSha,full.sync.factsSha)
    assert.deepEqual((await query()).items,changed.items)
  }))

test('Go launch and delivery reach disjoint effects within the same worker',()=>scan({
  [api]:`package shop
func Start(){go task()}
func Submit(){Jobs <- 1}
func Both(){Start(); Submit()}`,
  [service]:`package shop
var Jobs=make(chan int)
var Setup,Input,Done,After int
func setup(){Setup++}
func input()int{Input++;return 2}
func cleanup(x int){Done+=x}
func task(){setup(); defer cleanup(input()); <-Jobs; After++}
func later(){for v:= range Jobs {defer cleanup(v)}}`
},async(f,{effects})=>{
  for (const [name,expected] of [['Start',['Setup','Input']],['Submit',['After']],['Both',['Setup','Input','After']]]) {
    const query=await effects(entry(name),undefined,'write','possible')
    open(query)
    assert.deepEqual(query.items.map(i=>i.binding).sort(),expected.map(worker).sort())
  }
  const [launch]=issues(f,entry('Start')), [send]=issues(f,entry('Submit'))
  assert.deepEqual(targets(launch),[worker('task')])
  assert.deepEqual(targets(send),[worker('task')])
  assert.notDeepEqual(launch.evidence.dispatchWindows,send.evidence.dispatchWindows)
}))
