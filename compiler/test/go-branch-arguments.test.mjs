import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const api='src/tasks/jobs.go', impl='src/tasks/impl.go'
const id = name=>api+'#'+name
const hash = value=>createHash('sha256').update(value).digest('hex')
const inspect = (source,check,extra={})=>fixture({[api]:source,...extra},async(root,put)=>{
  const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  const refresh = async(changes={},full=false)=>{
    put(changes)
    const sync=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,sync}
  }
  const writes = (name,view='confirmed')=>run('effects',{start:id(name),kind:'write',view})
  return check((await refresh()).facts,{writes,refresh,run})
})
const names = result=>result.items.map(row=>row.binding.split('#')[1]).sort()
const open = result=>{
  assert.equal(result.complete,false)
  assert.equal(result.staticTruth,'unknown')
}
const incoming = (f,entry)=>f.branches.actuals.filter(a=>a.from===id(entry))
const send = (f,entry)=>f.uncertainties.find(u=>u.enclosing===id(entry) && u.kind==='unmodeled-boundary')

test('Go normalized strings and bools narrow only the matching invocation through unchanged parameter slots',()=>{
  const source=`package tasks
var A,B,C,D int
func choose(k string, valid bool) {
  /* 🦦 */ if "secret-🦦" != k { A++ } else { B++ }
  if !valid { C++; return }
  D++
}
func relay(valid bool, k string) { choose((k),valid) }
func First() { relay(false,"secret-\\U0001F9A6") }
func Second() { relay(true,\`public\`) }
func Unknown(valid bool) { relay(valid,"\\163ecret-\\xf0\\x9f\\xa6\\xa6") }
func Both() { First(); Second() }
func Raw() { choose("\\xff",false) }
`
  return inspect(source,async(f,{writes})=>{
    assert.deepEqual(names(await writes('First')),['B','C'])
    assert.deepEqual(names(await writes('Second')),['A','D'])
    assert.deepEqual(names(await writes('Unknown')),['B','C','D'])
    assert.deepEqual(names(await writes('Raw')),['A','B','C'])
    assert.deepEqual(names(await writes('Both')),['A','B','C','D'])
    assert.deepEqual(incoming(f,'First').map(a=>a.literal),[hash('b:false'),hash('s:secret-🦦')])
    assert.deepEqual(incoming(f,'relay').map(a=>[a.index,a.sourceIndex]),[[0,1],[1,0]])
    assert.equal(incoming(f,'Raw').length,1)
    assert(!JSON.stringify(f.branches).includes('secret'))
    const line=source.split('\n')[3]
    const [first,second]=f.branches.guards.filter(g=>g.line===4)
    assert.deepEqual([first.column,first.endColumn,first.when],[line.indexOf('{')+1,line.indexOf('}')+2,false])
    assert.equal(second.column,line.lastIndexOf('{')+1)
    assert.equal(second.endColumn,line.length+1)
  })
})

test('Go methods preserve open dispatch and ignore the receiver in the branch argument index',()=>inspect(
  `package tasks
type Audit struct{}
var A,B,C,D int
func(v *Audit) modify(k string,ok bool){ if "hot"==k { A++ } else { B++ }; if ok { C++ } else { D++ } }
func(v *Audit) Run(){v.modify("hot",true)}
func(v *Audit) Stop(){v.modify("cold",false)}
`,async(f,{writes})=>{
    assert(!f.calls.some(c=>c.from===id('Run')))
    const inputs=incoming(f,'Run')
    assert.deepEqual(inputs.map(a=>a.index),[0,1])
    assert(inputs.every(a=>a.to===id('modify') && a.uncertaintyId))
    for (const [name,expected] of [['Run',['A','C']],['Stop',['B','D']]]) {
      const confirmed=await writes(name), possible=await writes(name,'possible')
      open(confirmed)
      open(possible)
      assert.deepEqual(names(confirmed),[])
      assert.deepEqual(names(possible),expected)
      assert(possible.items.every(i=>i.hypotheses.includes(incoming(f,name)[0].uncertaintyId)))
    }
  }))

test('Go typed switch constants follow unique generic calls and retain unknown cases',()=>inspect(
  `package tasks
import op "ops"
func Known(){ op.Filter[int](-0x2) }
func Other(){ op.Filter[int](0o10) }
func Default(){ op.Filter[int](1_2) }
func Shadow(){ Filter:=func(n int){}; Filter(-2) }
func Truncated(){ op.Filter[int](256) }
func Local(){ n:=8; op.Filter[int](n) }
func Converted(){ op.Filter[int](int8(8)) }
`,async(f,{writes})=>{
    assert.deepEqual(names(await writes('Known')),['A'])
    assert.deepEqual(names(await writes('Other')),['B'])
    assert.deepEqual(names(await writes('Default')),['C'])
    assert.equal(incoming(f,'Known')[0].literal,hash('i:-2'))
    assert.equal(incoming(f,'Other')[0].literal,hash('i:8'))
    assert.equal(incoming(f,'Default')[0].literal,hash('i:12'))
    assert.deepEqual(incoming(f,'Shadow'),[])
    for (const name of ['Truncated','Local','Converted']) {
      assert.deepEqual(incoming(f,name),[])
      assert.deepEqual(names(await writes(name)),['A','B','C'])
    }
  },{'src/ops/functions.go':`package ops
type Small = int8
const Low Small = -2
var A,B,C int
func Filter[T any](n Small){ switch n { case Low: A++; case 8: B++; default: C++ } }
`}))

test('Go reassignment, address escape, capture, lexical shadowing and jumps cannot prune another arm',()=>inspect(
  `package tasks
var A,B int
func decide(mode bool){ if mode { A++ } else { B++ } }
func pointer(mode bool){ p:=&mode; *p=false; decide(mode) }
func mutated(mode bool,v bool){ if v {mode=false}; decide(mode) }
func capture(mode bool){ change:=func(){ mode=false }; change(); decide(mode) }
func short(mode bool){ mode,v:=false,1; _=v; decide(mode) }
func shadow(mode bool){ {mode:=false; decide(mode)} }
func escape(mode bool){ if mode { A++ } else { B++ }; _=&mode }
func alias(mode bool){ temp:=mode; decide(temp) }
func jump(mode bool){ if mode {goto out}; A++; out: B++ }
func fall(mode bool){ switch mode {case true: A++; fallthrough; case false: B++} }
func Outer(){ pointer(true); mutated(true,false); capture(true); short(true); shadow(true); escape(true); alias(true); jump(true); fall(true) }
func Genuine(){ decide(true) }
func Bool(true bool){ decide(true) }
func Range(){ for _,true:=range []bool{false} { decide(true) } }
func Receive(q chan bool){ select { case true:= <-q: decide(true) } }
func Constant(){ const true=false; decide(true) }
`,async(f,{writes})=>{
    assert.deepEqual(names(await writes('Genuine')),['A'])
    assert.deepEqual(names(await writes('Outer')),['A','B'])
    for (const name of ['pointer','mutated','capture','short','shadow','alias','Bool','Range','Receive','Constant']) {
      assert.deepEqual(incoming(f,name),[],name)
      assert.deepEqual(names(await writes(name)),['A','B'],name)
    }
    assert(!f.branches.guards.some(g=>['jump','fall','escape'].map(id).includes(g.from)))
  }))

const senders=`package tasks
type Code int
const (
  Idle Code = iota
  Take
  Drop
)
type Frame struct { Mode,Stage Code }
var Queue = make(chan Frame)
func send(k,l Code) { Queue <- Frame{Mode:k,Stage:l} }
func relay(l,k Code) { send(k,l) }
func Unit() { relay(Take,Drop) }
func Other() { relay(Drop,Take) }
func Many(k Code){ send(k,Take) }
func Any(k,l Code){ send(k,l) }
func Unseeded(k Code){ Queue <- Frame{Mode:k} }
func Direct(){ Queue <- Frame{Mode:Take,Stage:Drop} }
`
const consumer=`package tasks
var A,B,C,D int
func Dispatch(){
  for p:=range Queue {
    switch p.Mode {
      case Take: A++
      case Drop: B++
    }
    switch p.Stage {
      case Take: C++
      case Drop: D++
    }
  }
}
`

test('Go channel forwarding uses independent selectors and the actual parameters of each call chain',()=>
  inspect(senders,async(f,{writes})=>{
    const delivery=send(f,'send'), rows=incoming(f,'send')
    assert.equal(delivery.evidence.candidateSetClosed,false)
    assert.equal(delivery.evidence.dispatchWindows[0].ranges.length,4)
    assert.equal(rows.length,2)
    assert.equal(new Set(rows.map(a=>a.index)).size,2)
    assert.deepEqual(rows.map(a=>a.sourceIndex).sort(),[0,1])
    for (const row of rows) {
      assert.match(row.index,/^message:[0-9a-f]{64}$/)
      assert.equal(row.to,impl+'#Dispatch')
      assert.equal(row.uncertaintyId,delivery.id)
      assert.equal(row.column,senders.split('\n')[row.line-1].indexOf('<-')+1)
      const guards=f.branches.guards.filter(g=>g.index===row.index)
      assert.deepEqual(guards.map(g=>g.literal),[hash('i:1'),hash('i:2')])
      assert(guards.every(g=>g.from===row.to && g.when))
    }
    for (const [name,expected] of Object.entries({Unit:['B','C'],Other:['A','D'],Many:['A','B','C'],
        Any:['A','B','C','D'],Unseeded:[],Direct:['A','D']})) {
      const confirmed=await writes(name), possible=await writes(name,'possible')
      open(confirmed)
      open(possible)
      assert.deepEqual(names(confirmed),[])
      assert.deepEqual(names(possible),expected,name)
      assert(possible.items.every(i=>i.path.some(e=>e.provenance==='candidate')))
    }
    assert.deepEqual(send(f,'Unseeded').evidence.candidates,[])
  },{[impl]:consumer}))

test('Go channel argument evidence follows edits to the sender, labels and receiver, including loss of identity',()=>
  inspect(senders,async(f,{writes,refresh,run})=>{
    const issue=send(f,'send')
    await run('uncertainty dismiss',{id:issue.id,rationale:'The reviewed delivery only used the former handlers.'})
    const changed=await refresh({[impl]:consumer.replace('case Take: A++','case Take: B++')})
    assert(changed.sync.stale.includes(issue.id))
    assert.equal(changed.sync.factsSha,(await refresh({},true)).sync.factsSha)
    assert.deepEqual(names(await writes('Other','possible')),['B','D'])
    const moved=senders.replace('relay(Take,Drop)','relay(Drop,Take)')
    const edit=await refresh({[api]:moved,[impl]:consumer})
    assert.equal(edit.sync.factsSha,(await refresh({},true)).sync.factsSha)
    assert.deepEqual(names(await writes('Unit','possible')),['A','D'])
    for (const [source,worker] of [
      [senders+'func Reset(){ Queue=nil }\n',consumer],
      [senders.replace('Queue <- Frame{Mode:k,Stage:l}','k,l=Take,Drop; Queue <- Frame{Mode:k,Stage:l}'),consumer],
      [senders,consumer.replace('switch p.Mode','p.Mode=Drop; switch p.Mode')],
      [senders,consumer.replace('switch p.Mode','ptr:=&p; ptr.Mode=Drop; switch p.Mode')],
      [senders.replace('Mode,Stage Code','Mode,Stage any'),consumer]
    ]) {
      const lost=await refresh({[api]:source,[impl]:worker})
      assert.equal(lost.sync.factsSha,(await refresh({},true)).sync.factsSha)
      assert.deepEqual(send(lost.facts,'send').evidence.candidates,[])
      assert(!lost.facts.branches?.actuals.some(r=>typeof r.index==='string'))
      const possible=await writes('Unit','possible')
      open(possible)
      assert.deepEqual(names(possible),[])
    }
  },{[impl]:consumer}))

test('Go scalar deliveries exclude aliases, ambiguous labels and unseeded or truncated forwarding',()=>{
  const source=`package tasks
var Q = make(chan string)
var A,B,C int
var dynamic string
func send(label string){ Q <- label }
func Pump(){ for v:=range Q { switch v { case "on": A++; case "off": B++; case "two",dynamic: C++ } } }
func On(){send("on")}
func Off(){send("off")}
func Choose(label string){send(label)}
func Raw(){Q <- "two"}
func Unseeded(v string){Q <- v}
func Alias(v string){a:=v; Q <- a}
func CallAlias(){Alias("on")}
func Changed(v string){ if dynamic!="" { v=dynamic }; Q <- v }
func MayChange(){ Changed("on") }
`
  return inspect(source,async(f,{writes,refresh})=>{
    for (const [name,expected] of Object.entries({On:['A'],Off:['B'],Choose:['A','B'],Raw:['C'],
        Unseeded:[],CallAlias:[],MayChange:[]})) {
      const r=await writes(name,'possible')
      open(r)
      assert.deepEqual(names(r),expected,name)
    }
    for (const name of ['Alias','Changed','Unseeded']) assert.deepEqual(send(f,name).evidence.candidates,[])
    const labels=Array.from({length:17},(_,i)=>'case "key'+i+'": C++').join('; ')
    const huge=await refresh({[api]:source.replace('case "two",dynamic: C++',labels)})
    assert.deepEqual(send(huge.facts,'send').evidence.candidates,[])
    assert(!huge.facts.branches?.actuals.some(r=>typeof r.index==='string'))
    assert.equal(huge.sync.factsSha,(await refresh({},true)).sync.factsSha)
  })
})

test('Go ambiguous package functions, local types and same-position nested expressions do not supply a branch input',()=>
  inspect(`package tasks
var A,B int
func ambiguous(k bool){ if k { A++ } }
func pick(k bool) func(bool){ if k {A++}; return func(ok bool){if ok {B++}} }
func Other(){ ambiguous(true) }
func Nested(){ pick(true)(false) }
func Run(){ pick(true) }
func Overlap(){ type pick bool; _=pick(true) }
`,async(f)=>{
    for (const name of ['Other','Nested','Overlap']) assert.deepEqual(incoming(f,name),[],name)
    assert.equal(incoming(f,'Run')[0].literal,hash('b:true'))
  },{[impl]:'package tasks\nfunc ambiguous(k bool){ if !k { B++ } }\n'}))
