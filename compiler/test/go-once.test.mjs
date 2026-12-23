import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file='src/main.go', state='src/state.go', worker='src/worker.go'
const id=name=>file+'#'+name
const scan=(src,more,check)=>fixture({[file]:src,...more},async(root,put)=>{
  const run=(name,args={},actor='human')=>bus.dispatch(name,args,{root,actor})
  const refresh=async(changes={},full=false)=>{
    put(changes)
    const sync=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {sync,facts}
  }
  const effects=(name,view='possible')=>run('effects',{start:id(name),kind:'write',view})
  const possible=async(name,expected)=>{
    const result=await effects(name)
    assert.equal(result.staticTruth,'unknown',name)
    assert.equal(result.complete,false,name)
    assert.deepEqual(result.items.map(row=>row.binding).sort(),expected,name)
    assert.equal((await effects(name,'confirmed')).total,0,name)
    return result.items
  }
  const status=async u=>(await run('uncertainty inspect',{id:u.id})).uncertainty.status
  return check({run,refresh,effects,possible,status,...await refresh()})
})
const once=(facts,name)=>facts.uncertainties.filter(u=>u.enclosing===id(name)&&
  u.kind==='dynamic-dispatch'&&u.evidence.flow?.callback?.protocol==='sync.Once')
const targets=u=>u.evidence.flow.targets

const basic=`package begin
import lock "sync"
var gate lock.Once
var Count,Other int
func mark(){Count++}
func other(){Other++}
`

test('Go sync.Once.Do supplies a conditional invocation with a unique no-argument callback',()=>scan(basic+`
type Env struct{g lock.Once}
func(e *Env) update(){Count++}
func(e *Env) Method(){e.g.Do(e.update)}
func Pointer(g *lock.Once){g.Do(mark)}
func Local(){var g lock.Once;g.Do(mark)}
func New(){g:=new(lock.Once);g.Do(mark)}
func Value(){g:=lock.Once{};g.Do(func(){Count++})}
func Address(){g:=&lock.Once{};g.Do(mark)}
func Named(){gate.Do(mark)}
func Alias(){callback:=mark;gate.Do(callback)}
func Inline(){gate.Do(func(){mark()})}
func Argument(e *Env){e.g.Do(mark)}
func Shadow(){mark:=func(){Other++};gate.Do(mark)}
func Twice(){gate.Do(mark);gate.Do(other)}
`,{},async({facts,possible})=>{
  for (const name of ['Named','Inline','Alias','Method','Pointer','New','Value','Address','Local','Argument','Shadow','Twice']) {
    const [u,second]=once(facts,name)
    assert(u,name)
    assert.equal(u.evidence.flow.callback.method,'Do')
    assert.equal(u.evidence.flow.callback.index,0)
    assert.equal(u.evidence.candidateSetClosed,false)
    assert.equal(targets(u).length,1)
    assert(!facts.calls.some(c=>c.from===id(name)),name)
    const [item]=await possible(name,[id(name==='Shadow'?'Other':'Count')])
    assert.equal(item.path[0].provenance,'candidate')
    assert.equal(item.path[0].to,targets(u)[0])
    if (name==='Twice') assert.deepEqual(targets(second),[])
  }
}))

test('Go sync.Once registration, unknown or changed callback, recursion and asynchronous Do stay separate',()=>
  scan(basic+`
func Save(){_ = gate.Do}
func Store(){_ = func(){gate.Do(mark)}}
func Changed(){cb:=mark;cb=other;gate.Do(cb)}
func Escaped(){cb:=mark;_ = &cb;gate.Do(cb)}
func Nil(){var ptr *lock.Once=nil;ptr.Do(mark)}
func Rebound(){ptr:=new(lock.Once);ptr=nil;ptr.Do(mark)}
type Holder struct{gate *lock.Once}
func Empty(){h:=Holder{};h.gate.Do(mark)}
func Assigned(h *Holder){h.gate=nil;h.gate.Do(mark)}
func Allocated(){h:=Holder{gate:&lock.Once{}};h.gate.Do(mark)}
func Recurse(){gate.Do(Recurse)}
func Inner(){gate.Do(func(){gate.Do(mark)})}
func BadResult(){gate.Do(func()int{Count++;return 1})}
func BadParameters(){gate.Do(func(x int){Count++})}
func Variadic(){gate.Do(func(...int){Count++})}
func Unknown(fn func()){gate.Do(fn)}
func Later(){defer gate.Do(mark)}
func Async(){go gate.Do(mark)}
`,{},async({facts,effects,possible})=>{
    for (const name of ['Save','Store']) {
      assert.deepEqual(once(facts,name),[])
      assert.deepEqual((await effects(name)).items,[])
    }
    for (const name of ['Changed','Escaped','Nil','Rebound','Empty','Assigned','Recurse','Inner','BadResult','BadParameters',
                        'Variadic','Unknown','Later','Async']) {
      assert.deepEqual(once(facts,name).flatMap(targets),[],name)
      await possible(name,[])
    }
    await possible('Allocated',[id('Count')])
  }))

const fake='package other\ntype Once struct{}\nfunc(x Once) Do(fn func()){}\n'
test('Go a Do method, a distinct type, an import collision and a shadow do not establish sync.Once',()=>
  scan(basic+`
type Distinct lock.Once
func(x *Distinct) Do(fn func()){}
type Fake struct{}
func(f Fake) Do(fn func()){}
func Local(){gate:=Fake{};gate.Do(mark)}
func SameName(){var g Distinct;g.Do(mark)}
func Conditional(){if gate:=(Fake{});true{gate.Do(mark)}}
func Type[lock any](){var g lock.Once;g.Do(mark)}
func(e *Env) Field(){e.g.Do(mark)}
`,{[state]:'package begin\nimport lock "other"\ntype Env struct{g lock.Once}\n','src/other/once.go':fake},
  async({facts,effects,refresh})=>{
    for (const name of ['Local','SameName','Conditional','Type','Field']) {
      assert.deepEqual(once(facts,name),[])
      assert.deepEqual((await effects(name)).items,[],name)
    }
    const changed=await refresh({[state]:'package begin\nimport lock "other"\nimport lock "sync"\ntype Env struct{g lock.Once}\n'})
    assert.deepEqual(once(changed.facts,'Field'),[])
    assert.deepEqual((await effects('Field')).items,[])
  }))

const body=`package begin
var Ready,Work,Done int
var q=make(chan int)
func loop(){Ready++;for range q {Work++};Done++}
`
const startup=basic+`
func Direct(){gate.Do(loop)}
func Launch(){gate.Do(func(){go loop()})}
func Send(){q<-1}
`

test('Go the synchronous Once callback and a nested goroutine retain distinct startup and delivery windows',()=>
  scan(startup,{[worker]:body},async({facts,possible,run})=>{
    const [direct]=once(facts,'Direct'), [launch]=once(facts,'Launch')
    assert.deepEqual(targets(direct),[worker+'#loop'])
    assert.deepEqual(direct.evidence.dispatchWindows.map(w=>w.target),[worker+'#loop'])
    assert.equal(launch.evidence.dispatchWindows,undefined)
    assert.deepEqual(targets(launch),[id('Launch.<lambda>@1')])
    for (const name of ['Direct','Launch','Send']) {
      const [item]=await possible(name,[worker+'#'+(name==='Send'?'Work':'Ready')])
      const steps=item.path.filter(p=>p.provenance==='candidate')
      assert.equal(steps.length,name==='Launch'?2:1)
      assert(steps.at(-1).dispatchRanges.length)
    }
    await assert.rejects(run('uncertainty resolve',{id:direct.id,to:worker+'#loop',rationale:'Entire loop.'}),
      {code:'INVALID_RESOLUTION'})
  }))

test('Go a receiving closure with no startup write can be consumed only on its active queue',()=>scan(basic+`
var q=make(chan int)
var idle=make(chan int)
func Register(){_ = func(){gate.Do(func(){for range idle {Other++}})}}
func Begin(){gate.Do(func(){for range q {Count++};Other++})}
func Send(){q<-1}
func Idle(){idle<-1}
`,{},async({possible})=>{
  await possible('Begin',[])
  await possible('Idle',[])
  await possible('Send',[id('Count')])
}))

test('Go changing the declaring import or callback body invalidates the review across rebuild and rollback',async()=>{
  const decl='package begin\nimport sync "sync"\ntype Env struct{g sync.Once}\n'
  const src='package begin\nfunc(e *Env) Start(){e.g.Do(step)}\n'
  const work='package begin\nvar X,Y int\nfunc step(){X++}\n'
  for (const edited of [{[worker]:work.replace('X++','Y++')},{[state]:decl.replace('"sync"','"other"')}]) {
    await scan(src,{[state]:decl,[worker]:work,'src/other/once.go':fake},async({sync,facts,run,status,refresh,possible})=>{
      const [issue]=once(facts,'Start')
      assert.deepEqual(targets(issue),[worker+'#step'])
      await run('uncertainty resolve',{id:issue.id,to:worker+'#step',rationale:'Reviewed the callback.'})
      assert.equal(await status(issue),'resolved')
      const change=await refresh(edited)
      // A changed body keeps the callback operation. Losing the standard
      // protocol removes that operation, leaving only the generic Do call.
      if (edited[state]) {
        assert(change.sync.archived.includes(issue.id))
        assert.deepEqual(once(change.facts,'Start'),[])
        await assert.rejects(status(issue),{code:'NO_UNCERTAINTY'})
      } else {
        assert(change.sync.stale.includes(issue.id))
        assert.equal(await status(issue),'stale')
      }
      assert.equal((await refresh({},true)).sync.factsSha,change.sync.factsSha)
      await possible('Start',edited[state]?[]:[worker+'#Y'])
      assert.equal((await refresh({[worker]:work,[state]:decl})).sync.factsSha,sync.factsSha)
      assert.equal(await status(issue),edited[state]?'pending':'stale')
      await possible('Start',[worker+'#X'])
    })
  }
})

test('Go a startup change invalidates the independent launch inside a Once callback',()=>
  scan(startup,{[worker]:body},async({sync,facts,run,status,refresh,possible})=>{
    const [issue]=once(facts,'Launch')
    const launch=facts.uncertainties.find(u=>u.enclosing===targets(issue)[0]&&u.kind==='unmodeled-boundary')
    await run('uncertainty dismiss',{id:launch.id,rationale:'Original startup reviewed.'})
    const change=await refresh({[worker]:body.replace('Ready++;','')})
    assert(change.sync.stale.includes(launch.id))
    await possible('Launch',[])
    assert.equal((await refresh({},true)).sync.factsSha,change.sync.factsSha)
    assert.equal((await refresh({[worker]:body})).sync.factsSha,sync.factsSha)
    assert.equal(await status(launch),'stale')
    await possible('Launch',[worker+'#Ready'])
  }))

test('Go callback approval is limited to the observed argument and cannot cross a wait',()=>
  scan(basic+`
var q=make(chan int)
func worker(){for range q{Count++};Other++}
func Named(){gate.Do(mark)}
func Waiting(){gate.Do(worker)}
func Missing(fn func()){gate.Do(fn)}
`,{},async({facts,run,possible,effects})=>{
    for (const [name,to] of [['Named','mark'],['Waiting','worker'],['Missing','mark']]) {
      const [u]=once(facts,name)
      assert.deepEqual(targets(u),name==='Named'?[id('mark')]:[])
      const input={id:u.id,rationale:'Verify the supplied callback.'}
      for (const target of [to,'other']) {
        await assert.rejects(run('uncertainty resolve',{...input,to:id(target)},'ai'),{code:'HUMAN_REQUIRED'})
        if (name!=='Named'||target!=='mark')
          await assert.rejects(run('uncertainty resolve',{...input,to:id(target)}),{code:'INVALID_RESOLUTION'})
      }
      await assert.rejects(run('uncertainty dismiss',input,'ai'),{code:'HUMAN_REQUIRED'})
      await possible(name,name==='Named'?[id('Count')]:[])
    }
    const [named]=once(facts,'Named')
    await run('uncertainty resolve',{id:named.id,to:id('mark'),rationale:'Confirmed the named function.'})
    const confirmed=await effects('Named','confirmed')
    assert.deepEqual(confirmed.items.map(row=>row.binding),[id('Count')])
    assert.equal(confirmed.staticTruth,'unknown')
  }))

test('Go waiting launches and sends exclude suspended targets even with another eligible body',()=>
  scan(basic+`
var q=make(chan int)
var deferred=make(chan int)
var shared=make(chan int)
func quiet(){for range q{Count++};Other++}
func wait(){quiet()}
func receiver(){for range deferred{wait()};Other++}
func blocked(){for range shared{quiet()};Count++}
func allowed(){for range shared{Other++}}
func Direct(){go quiet()}
func Indirect(){go wait()}
func Send(){deferred<-1}
func Mixed(flag bool){fn:=other;if flag{fn=quiet};go fn()}
func Deliver(){shared<-1}
`,{},async({facts,run,possible})=>{
    for (const [name,excluded,allowed] of [['Direct','quiet'],['Indirect','wait'],['Send','receiver'],
      ['Mixed','quiet','other'],['Deliver','blocked','allowed']]) {
      const u=facts.uncertainties.find(u=>u.enclosing===id(name)&&u.kind==='unmodeled-boundary')
      assert(u,name)
      if (allowed) {
        assert.deepEqual(u.evidence.dispatchWindows.map(w=>w.target),[id(allowed)],name)
        assert.deepEqual(u.evidence.candidates.map(c=>c.symbolId),[id(allowed)],name)
      } else {
        assert.equal(u.evidence.dispatchBlocked,true,name)
        assert.deepEqual(u.evidence.candidates,[],name)
      }
      const input={id:u.id,rationale:'Verify a waiting dispatch.'}
      await assert.rejects(run('uncertainty dismiss',input,'ai'),{code:'HUMAN_REQUIRED'})
      for (const to of [excluded,allowed].filter(Boolean)) {
        await assert.rejects(run('uncertainty resolve',{...input,to:id(to)},'ai'),{code:'HUMAN_REQUIRED'})
        await assert.rejects(run('uncertainty resolve',{...input,to:id(to)}),{code:'INVALID_RESOLUTION'})
      }
      await possible(name,allowed?[id('Other')]:[])
    }
  }))
