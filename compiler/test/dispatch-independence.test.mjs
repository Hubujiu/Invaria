import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const main='src/events.go', helper='src/actions.go'
const code=`package events
type Kind int
const ( quick Kind = iota; active; quiet )
var inbox=make(chan Kind)
var out=make(chan int,1)
var ack=make(chan int)
var Store=map[int]int{}
var Quick,Quiet,Before,After,Sent,Skipped,Done,Closed int
func Set(v int){Store[0]=v}
func enqueue(k Kind){inbox<-k}
func QuickEntry(){enqueue(quick)}
func QuietEntry(){enqueue(quiet)}
func ActiveEntry(){enqueue(active)}
func DirectQuick(){inbox<-quick}
func DirectActive(){inbox<-active}
func Launch(){go run()}
func LaunchAction(){go action()}
func run(){
  for k:=range inbox {
    switch k {
    case quick: Quick++
    case active: action()
    case quiet: Quiet++
    }
    switch k { case active: Done++ }
  }
  Closed++
}`

function scenario(body,check) {
  const action=text=>'package events\nfunc action(){'+text+'}\n'
  return ()=>fixture({[main]:code,[helper]:action(body)},async(root,put)=>{
    const ask=(name,args={})=>bus.dispatch(name,args,{root})
    async function sync(edit) {
      if (edit) put({[helper]:action(edit)})
      const change=await ask('sync')
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      if (edit) {
        const incremental=await writes('ActiveEntry')
        assert.equal(change.factsSha,(await ask('sync',{full:true})).factsSha)
        assert.deepEqual(await writes('ActiveEntry'),incremental)
      }
      return {facts,sha:change.factsSha}
    }
    async function possibleEffects(name,kind) {
      const args={start:main+'#'+name,kind}
      const possible=await ask('effects',{...args,view:'possible'})
      assert.equal(possible.truth,'unknown',name)
      assert.equal(possible.complete,false,name)
      assert.deepEqual((await ask('effects',{...args,view:'confirmed'})).items,[],name)
      return possible.items.map(e=>e.binding.split('#')[1]).sort()
    }
    const writes=name=>possibleEffects(name,'write')
    const siblings=async()=>{
      assert.deepEqual(await writes('QuickEntry'),['Quick'])
      assert.deepEqual(await writes('QuietEntry'),['Quiet'])
      assert.deepEqual(await writes('DirectQuick'),['Quick'])
      assert.deepEqual(await writes('Launch'),[])
    }
    await check({sync,writes,siblings,possibleEffects,ask,...await sync()})
  })
}

test('Go independent message guards survive a different arm waiting for an input',
  scenario('<-ack; After++',async({facts,writes,siblings})=>{
    await siblings()
    assert.deepEqual(await writes('ActiveEntry'),[])
    assert.deepEqual(await writes('DirectActive'),[])
    assert.deepEqual(await writes('LaunchAction'),[])
    const send=facts.uncertainties.find(u=>u.enclosing===main+'#enqueue' && u.kind==='unmodeled-boundary')
    const [window]=send.evidence.dispatchWindows
    assert.equal(window.target,main+'#run')
    assert.deepEqual(window.ranges.map(r=>code.split('\n')[r.line-1].slice(r.column-1,r.endColumn-1)),
      ['Quick++','Quiet++'])
  }))

for (const [name,operation,branches] of [
  ['send','out<-Store[0]',[]],
  ['send with fallback','select { case out<-Store[0]: Sent++; default: Skipped++ }',['Sent','Skipped']]
]) test('Go delivery may continue through a helper performing a '+name+' while launch stops at the output',
  scenario('Before++; '+operation+'; After++',async({writes,siblings,possibleEffects,ask})=>{
    const local=await ask('effects',{start:helper+'#action',binding:main+'#Store',view:'confirmed',kind:'read'})
    assert.equal(local.staticTruth,'true')
    const expected=['After','Before','Done',...branches].sort()
    for (const entry of ['DirectActive','ActiveEntry']) {
      assert.deepEqual(await writes(entry),expected,entry)
      const reads=await possibleEffects(entry,'read')
      for (const input of ['Before','Store','After','Done']) assert(reads.includes(input),entry+' '+input)
    }
    await siblings()
    assert.deepEqual(await writes('LaunchAction'),['Before'])
    assert.deepEqual(await possibleEffects('LaunchAction','read'),['Before','Store'])
  }))

test('Go adding an input after a send withdraws only that continuation across rebuild and restoration',
  scenario('Before++; out<-Store[0]; After++',async({sha,sync,writes,siblings,possibleEffects})=>{
    const expected=['After','Before','Done']
    assert.deepEqual(await writes('ActiveEntry'),expected)
    const changed=await sync('Before++; out<-Store[0]; <-ack; After++')
    assert.notEqual(changed.sha,sha)
    for (const name of ['DirectActive','ActiveEntry']) {
      const actual=await writes(name)
      assert(actual.every(x=>x==='Before'),name)
      const reads=await possibleEffects(name,'read')
      assert(!reads.includes('After') && !reads.includes('Done'),name)
    }
    await siblings()
    assert.deepEqual(await writes('LaunchAction'),['Before'])
    const restored=await sync('Before++; out<-Store[0]; After++')
    assert.equal(restored.sha,sha)
    assert.deepEqual(await writes('ActiveEntry'),expected)
    await siblings()
  }))
