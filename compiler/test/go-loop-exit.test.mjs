import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const app='src/desk/app.go', worker='src/desk/run.go'
const id=name=>app+'#'+name
const target=name=>worker+'#'+name
const issue=(f,name)=>f.uncertainties.find(u=>u.enclosing===id(name)&&u.kind==='unmodeled-boundary')
const check=(api,service,body)=>fixture({[app]:api,[worker]:service},async(root,put)=>{
  const run=(name,args={})=>bus.dispatch(name,args,{root})
  const refresh=async(changes={},full=false)=>{
    put(changes)
    const sync=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,sync}
  }
  const writes=async(name,expected)=>{
    const query={start:id(name),kind:'write'}
    const possible=await run('effects',{...query,view:'possible'})
    const confirmed=await run('effects',{...query,view:'confirmed'})
    for (const r of [possible,confirmed]){
      assert.equal(r.complete,false,name)
      assert.equal(r.staticTruth,'unknown',name)
    }
    assert.deepEqual(confirmed.items,[],name)
    assert.deepEqual(possible.items.map(i=>i.binding).sort(),expected.map(target).sort(),name)
    assert(possible.items.every(i=>i.path.some(e=>e.provenance==='candidate'&&e.dispatchRanges)))
    return possible
  }
  await body((await refresh()).facts,{run,refresh,writes})
})

const senders=`package desk
type Signal uint8
const (
  ping Signal = iota
  stop
  reset
)
var Inbox = make(chan Signal)
var Side = make(chan Signal)
func Stop(){ Inbox <- stop }
func Ping(){ Inbox <- ping }
func Reset(){ Inbox <- reset }
func Other(){ Side <- stop }
func send(s Signal){ Inbox <- s }
func Forward(){ send(stop) }
func Tick(){ send(ping) }
func Begin(){ go listen() }
`
const handlers=`package desk
var Accepted,Seen,Closed,Later int
func finish(){ Closed++ }
func listen(){
  mainLoop: for s:=range Inbox {
    switch s {
    case ping: Seen++
    case stop: Accepted++; break mainLoop
    }
  }
  /* 🚲 */ finish(); Later++
}
`

test('Go a matching loop break reaches only the immediate successor as an open candidate',()=>
  check(senders,handlers,async(f,{run,writes})=>{
    const dispatch=issue(f,'Stop')
    assert.equal(dispatch.evidence.candidateSetClosed,false)
    assert.deepEqual(dispatch.evidence.candidates.map(c=>c.symbolId),[target('listen')])
    const span=(line,expr)=>{
      const column=handlers.split('\n')[line-1].indexOf(expr)+1
      return {file:worker,line,column,end:line,endColumn:column+expr.length}
    }
    assert.deepEqual(dispatch.evidence.dispatchWindows,[
      {target:target('listen'),ranges:[span(8,'Accepted++'),span(11,'finish()')]}])
    for (const name of ['Stop','Forward']){
      const r=await writes(name,['Accepted','Closed'])
      assert.equal(r.items.find(i=>i.binding===target('Closed')).path.at(-2).to,target('finish'))
    }
    for (const name of ['Ping','Tick']) await writes(name,['Seen'])
    for (const name of ['Begin','Reset','Other']) await writes(name,[])
    await assert.rejects(run('uncertainty resolve',{id:dispatch.id,to:target('listen'),
      rationale:'One proposed delivery cannot establish a call.'}),{code:'INVALID_RESOLUTION'})
  }))

test('Go break targets distinguish a plain range exit, an enclosing select loop and a local switch',()=>
  check(senders,`package desk
var Plain,Chosen,Tagged,Alternate,Wrong int
func listen(){ for range Inbox {break}; Plain++ }
func events(){ root: for { select { case <-Inbox: break root; case <-Side: Alternate++ } }; Chosen++ }
func typed(){ root: for { select { case n:= <-Inbox: switch n { case stop: break root } } }; Tagged++ }
func localSelect(){ for { select { case <-Inbox: break } }; Wrong++ }
func localSwitch(){ for n:=range Inbox { switch n { case stop: break } }; Wrong++ }
func localLoop(){ root: for n:=range Inbox { switch n { case stop: for { break root } } }; Wrong++ }
func shadow(){ root: for n:=range Inbox { switch n { case stop: root: for { break root } } }; Wrong++ }
func badLabel(){ root: for n:=range Inbox { switch n { case stop: break missing } }; Wrong++ }
`,async(f,{writes})=>{
    assert.deepEqual(issue(f,'Stop').evidence.candidates.map(c=>c.name).sort(),['events','listen','typed'])
    await writes('Stop',['Plain','Chosen','Tagged'])
    await writes('Ping',['Plain','Chosen'])
    await writes('Other',['Alternate'])
    await writes('Begin',[])
  }))

test('Go a blocked, conditional or ambiguous transfer cannot borrow post-loop operations',()=>
  check(senders,handlers,async(f,{writes,refresh})=>{
    await writes('Stop',['Accepted','Closed'])
    for (const [from,to] of [
      ...['return','continue mainLoop','break','if cond {break mainLoop}','break nowhere',
        'if cond {return}; break mainLoop','<-Side; break mainLoop','Side<-stop; break mainLoop',
        'go finish(); break mainLoop','defer finish(); break mainLoop','wait(); break mainLoop',
        'break mainLoop; Seen++','fallthrough; default:break mainLoop'].map(t=>['break mainLoop',t]),
      ['switch s','if cond {continue}; switch s'],
      ['switch s','s=stop; switch s'],
      ['case ping','case dynamic'],
      ['case stop','default'],
      ['finish(); Later++','for range Side { finish() }; Later++'],
      ['finish(); Later++','for cond { finish() }; Later++'],
      ['finish(); Later++','if cond { finish() }; Later++'],
      ['finish(); Later++','go finish(); Later++'],
      ['finish(); Later++','defer finish(); Later++'],
      ['finish(); Later++','wait(); Later++'],
      ['finish(); Later++','mainLoop: for {break}; finish()']
    ]){
      const code=handlers.replace(from,to)+'var cond bool\nvar dynamic Signal\nfunc wait(){ <-Side }\n'
      const {facts}=await refresh({[worker]:code})
      assert.deepEqual(issue(facts,'Stop').evidence.candidates,[],to)
      await writes('Stop',[])
    }
  }))

const generic=`package desk
type Event[T any] struct { Kind string; Values []T }
type Desk[T any] struct { pipe chan Event[T] }
func (d *Desk[E]) Omitted(){ d.pipe <- Event[E]{Kind:"stop"} }
func (d *Desk[E]) Explicit(){ d.pipe <- Event[E]{Kind:"stop",Values:nil} }
func (d *Desk[E]) Empty(){ d.pipe <- Event[E]{Kind:"stop",Values:[]E{}} }
func (d *Desk[E]) Supplied(v []E){ d.pipe <- Event[E]{Kind:"stop",Values:v} }
func (d *Desk[E]) Hidden(){ nil:=[]E{}; d.pipe <- Event[E]{Kind:"stop",Values:nil} }
func (d *Desk[E]) Relay(k string){ d.pipe <- Event[E]{Kind:k} }
func (d *Desk[E]) Exit(){ d.Relay("stop") }
func (d *Desk[E]) Visit(){ d.Relay("visit") }
`
const genericHandler=`package desk
type Table[T any] struct { rows []map[string]T }
var Cleaned,Visited,Later int
func reset[T any](value T){ Cleaned++ }
func (d *Desk[V]) Listen(){
  table:=Table[V]{rows:make([]map[string]V,3)}
  serving: for evt:=range d.pipe {
    if evt.Values == nil {
      switch evt.Kind {
      case "stop": break serving
      case "visit": Visited++
      }
      continue serving
    }
  }
  for _,row:=range table.rows {
    for _,v:=range row { reset[V](v) }
  }
  Later++
}
`

test('Go exit conditions use proven zero-valued fields and finite iteration shapes',()=>
  check(generic,genericHandler,async(f,{writes,refresh})=>{
    for(const name of ['Omitted','Explicit','Exit']) await writes(name,['Cleaned'])
    for(const name of ['Empty','Supplied','Hidden']) await writes(name,[])
    await writes('Visit',['Visited'])
    const [window]=issue(f,'Omitted').evidence.dispatchWindows
    assert.equal(window.target,target('Listen'))
    assert.deepEqual(window.ranges.map(r=>[r.line,r.end]),[[16,18]])
    for(const after of ['nil == evt.Values','evt.Values != nil {continue} else']){
      await refresh({[worker]:genericHandler.replace('evt.Values == nil',after)})
      await writes('Omitted',['Cleaned'])
      await writes('Empty',[])
    }
    for (const [from,to] of [
      ['evt.Values == nil','evt.Values != nil'],['evt.Values == nil','len(evt.Values) == 0'],
      ['if evt.Values','nil:=[]V{}; if evt.Values'],['if evt.Values','evt.Values=[]V{}; if evt.Values'],
      ['if evt.Values','_=&evt.Values; if evt.Values'],['for _,v:=range row','for v:=range d.pipe'],
      ['reset[V](v)','<-d.pipe; reset[V](v)'],['reset[V](v)','if len(row)>0{reset[V](v)}']
    ]){
      const {facts}=await refresh({[worker]:genericHandler.replace(from,to)})
      assert.deepEqual(issue(facts,'Omitted').evidence.candidates,[],to)
      await writes('Omitted',[])
    }
    for(const [from,to] of [
      ['Values []T','Values [1]T'],['Values []T','Values []T; Values []T'],
      ['Kind string','Kind T'],['Event[E]{Kind:"stop"','Event[int]{Kind:"stop"']
    ]){
      const {facts}=await refresh({[app]:generic.replace(from,to),[worker]:genericHandler})
      assert.deepEqual(issue(facts,'Omitted').evidence.candidates,[],to)
      await writes('Omitted',[])
    }
  }))

test('Go disjunctive exits share no conflicting message guard at a common successor',()=>
  check(senders,handlers.replace('case stop: Accepted++;','case stop,reset:'),async(f,{writes,refresh})=>{
    for (const distinct of [false,true]){
      if (distinct) await refresh({[worker]:handlers.replace('case stop: Accepted++;',
        'case stop: break mainLoop; case reset:')})
      await writes('Stop',['Closed'])
      await writes('Reset',['Closed'])
      await writes('Ping',['Seen'])
      await writes('Tick',['Seen'])
      await writes('Forward',[])
    }
    const arms=`package desk
var Closed int
func listen(){ main: for { select {
  case a:= <-Inbox: switch a{ case stop:break main }
  case b:= <-Inbox: switch b{ case reset:break main }
} }; Closed++ }
`
    await refresh({[worker]:arms})
    await writes('Reset',['Closed'])
    await writes('Stop',['Closed'])
    await writes('Forward',[])
    await writes('Tick',[])
  }))

test('Go editing a break target, successor or nil proof invalidates the earlier delivery review',()=>
  check(generic,genericHandler,async(f,{run,writes,refresh})=>{
    for (const changes of [
      {[worker]:genericHandler.replace('break serving','continue serving')},
      {[worker]:genericHandler.replace('reset[V](v)','Later++')},
      {[app]:generic.replace('Kind:"stop"}','Kind:"stop",Values:[]E{}}')}
    ]){
      const u=issue(f,'Omitted')
      await run('uncertainty dismiss',{id:u.id,rationale:'Reviewed the previous loop and arguments.'})
      const edit=await refresh(changes)
      assert(edit.sync.stale.includes(u.id))
      await writes('Omitted',changes[worker]?.includes('row { Later++')?['Later']:[])
      assert.equal(edit.sync.factsSha,(await refresh({},true)).sync.factsSha)
      const restored=await refresh({[worker]:genericHandler,[app]:generic})
      f=restored.facts
      await writes('Omitted',['Cleaned'])
      assert.equal(restored.sync.factsSha,(await refresh({},true)).sync.factsSha)
    }
  }))

test('Go immediate equality breaks match declared constants at a range, select or direct receive',()=>
  check(senders,`package desk
var First,Chosen,Direct,Closed,Wrong int
func listen(){ for s:=range Inbox{ if stop==(s){ break } }; First++ }
func selectArm(){ root: for { select { case s:= <-Inbox: if s==stop { break root } } }; Chosen++ }
func immediate(){ for { v:= <-Inbox; if v==stop {break} }; Direct++ }
func plain(){ for { <-Inbox; break }; Closed++ }
func notFirst(){ for { <-Side; v:= <-Inbox; if v==stop {break} }; Wrong++ }
func incomplete(){ for { v,ok:= <-Inbox; if !ok { break }; if v==stop {break} }; Wrong++ }
func hidden(){ for s:=range Inbox { if stop:=reset; s==stop {break} }; Wrong++ }
func mutated(){ for s:=range Inbox { s=stop; if s==stop {break} }; Wrong++ }
func compound(){ for s:=range Inbox { if s==stop||s==reset {break} }; Wrong++ }
func inverse(){ for s:=range Inbox { if s!=stop {break} }; Wrong++ }
func local(){ for { select { case s:= <-Inbox: if s==stop { break } } }; Wrong++ }
func notAnExit(){ for { <-Inbox; Wrong++ }; Wrong++ }
`,async(f,{writes})=>{
    assert.deepEqual(issue(f,'Stop').evidence.candidates.map(c=>c.name).sort(),['immediate','listen','plain','selectArm'])
    for(const name of ['Stop','Forward']) await writes(name,['First','Chosen','Direct','Closed'])
    for(const name of ['Ping','Tick','Reset']) await writes(name,['Closed'])
    await writes('Begin',[])
  }))

test('Go a projected selector can control a loop exit only through a proven message field',()=>
  check(generic,`package desk
var Cleaned,Wrong int
func (d *Desk[V]) Listen(){
  for event:=range d.pipe { if event.Kind=="stop" { break } }
  Cleaned++
}
func (d *Desk[V]) Unknown(){
  for event:=range d.pipe { if event.Kind==choice() { break } }
  Wrong++
}
`,async(f,{writes,refresh})=>{
    await writes('Exit',['Cleaned'])
    await writes('Empty',['Cleaned'])
    await writes('Visit',[])
    await refresh({[app]:generic.replace('Kind string','Kind T')})
    await writes('Omitted',[])
    await writes('Exit',[])
  }))
