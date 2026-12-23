import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const api='src/queue/batch.go', declarations='src/queue/decl.go', worker='src/queue/worker.go'
const entry=name=>api+'#'+name
const digest=n=>createHash('sha256').update('i:'+n).digest('hex')
const issue=(f,name)=>f.uncertainties.find(u=>u.enclosing===entry(name)&&u.kind==='unmodeled-boundary')
const inputs=(f,name)=>f.branches?.actuals.filter(a=>a.from===entry(name))??[]
const inspect=(files,check)=>fixture(files,async(root,put)=>{
  const run=(cmd,args={})=>bus.dispatch(cmd,args,{root})
  const refresh=async(changes={},full=false)=>{
    put(changes)
    const sync=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {sync,facts}
  }
  const expect=async(name,writes)=>{
    const start=entry(name)
    const confirmed=await run('effects',{start,view:'confirmed',kind:'write'})
    const possible=await run('effects',{start,view:'possible',kind:'write'})
    assert.equal(confirmed.complete,false,name)
    assert.equal(possible.complete,false,name)
    assert.equal(confirmed.staticTruth,'unknown')
    assert.deepEqual(confirmed.items,[])
    assert.deepEqual(possible.items.map(i=>i.binding.split('#')[1]).sort(),writes,name)
    return possible
  }
  return check((await refresh()).facts,{run,refresh,expect})
})

const types=`package queue
type Code uint8
const (
  _ Code = iota
  Append
  Flush
  Idle
)
type Parcel[L,R any] struct { Kind Code; Values []L; Default R }
type Box[A,B any] struct { pipe chan Parcel[B,A] }
`
const sender=`package queue
func (b *Box[X,Y]) enqueue(code Code,x X,items ...Y) {
  b.pipe <- Parcel[Y,X]{Kind:code, Values:items, Default:x}
}
func (b *Box[X,Y]) route(values []Y, kind Code, x X){ b.enqueue(kind,x,values...) }
func (b *Box[M,N]) Batch(x M,items ...N){ b.route(items,Append,x) }
func (b *Box[M,N]) Burst(x M,y N){ b.enqueue(Flush,x,y,y) }
func (b *Box[M,N]) Empty(x M){ b.enqueue(Idle,x) }
func (b *Box[M,N]) Unknown(x M,k Code){ b.enqueue(k,x) }
func (b *Box[M,N]) Direct(x M){ b.pipe <- Parcel[N,M]{Kind:Append,Default:x} }
`
const receiver=`package queue
var A,B,C int
func (b *Box[First,Second]) Pump(){
  for p:=range b.pipe {
    switch p.Kind {
      case Append: A++
      case Flush: B++
      case Idle: C++
    }
  }
}
`
const files={[api]:sender,[declarations]:types,[worker]:receiver}

test('Go generic channel transfers match receiver slots under renaming and ignore variadic payloads',()=>inspect(
  {...files,'src/other/worker.go':types+receiver.replace('package queue','')},async(f,{expect})=>{
    const send=issue(f,'enqueue')
    assert.equal(send.evidence.candidateSetClosed,false)
    assert.deepEqual(send.evidence.candidates.map(c=>c.symbolId),[worker+'#Pump'])
    assert.equal(send.evidence.dispatchWindows[0].ranges.length,3)
    const [message]=inputs(f,'enqueue')
    assert.match(message.index,/^message:[0-9a-f]{64}$/)
    assert.equal(message.sourceIndex,0)
    assert.equal(message.uncertaintyId,send.id)
    assert.deepEqual(inputs(f,'route').map(a=>[a.sourceIndex,a.index]),[[1,0]])
    assert.deepEqual(inputs(f,'Batch').map(a=>[a.index,a.literal]),[[1,digest(1)]])
    assert.deepEqual(inputs(f,'Burst').map(a=>[a.index,a.literal]),[[0,digest(2)]])
    assert.deepEqual(inputs(f,'Empty').map(a=>[a.index,a.literal]),[[0,digest(3)]])
    for (const [name,labels] of Object.entries({Batch:['A'],Burst:['B'],Empty:['C'],Unknown:['A','B','C'],Direct:['A']})) {
      const result=await expect(name,labels)
      assert(result.items.every(i=>i.binding.startsWith(worker+'#')))
      if (name!=='Direct') assert(result.items.every(i=>i.hypotheses.includes(send.id)))
    }
  }))

test('Go queued labels require a fixed selector, matching type arguments and an unambiguous declaration',()=>
  inspect(files,async(f,{expect,refresh})=>{
    assert.equal(issue(f,'enqueue').evidence.candidates.length,1)
    const changes=[
      [sender.replace('Parcel[Y,X]','Parcel[X,Y]'),types],
      [sender.replace('Parcel[Y,X]','Parcel[Y,Missing]'),types],
      [sender.replace('b.pipe <- Parcel[Y,X]','type Parcel struct{}; b.pipe <- Parcel[Y,X]'),types],
      [sender.replace('b.pipe <- Parcel[Y,X]','{ type Y int; b.pipe <- Parcel[Y,X]').replace('Default:x}\n','Default:x} }\n'),types],
      [sender.replace('Kind:code','Kind:Code(code)'),types],
      [sender.replace('b.pipe <- Parcel[Y,X]','code=Flush; b.pipe <- Parcel[Y,X]'),types],
      [sender.replace('b.pipe <- Parcel[Y,X]','_=&code; b.pipe <- Parcel[Y,X]'),types],
      [sender,types.replace('Parcel[L,R any]','Parcel[Code,R any]').replace('Values []L','Values []Code')],
      [sender,types.replace('Kind Code','Kind byte')],
      [sender,types+'var Parcel int\n'],
      [sender,types+'var Code int\n'],
      [sender,types+'type Parcel[P,Q any] struct{Kind Code}\n'],
      [sender,types.replace('Kind Code','Kind Code; Kind Code')]
    ]
    for (const [code,decl] of changes) {
      const edit=await refresh({[api]:code,[declarations]:decl})
      assert.deepEqual(issue(edit.facts,'enqueue').evidence.candidates,[],code+decl)
      assert.deepEqual(inputs(edit.facts,'enqueue'),[])
      await expect('Batch',[])
    }
  }))

test('Go scalar labels keep the variadic prefix distinct from concrete generic channel payloads',()=>{
  const code=`package queue
type Op uint8
const Known Op=0x02
type Token[T any] struct{Tag Op; Payload []T}
var Pipe=make(chan Token[string])
var Hit int
func push(k Op,data ...string){ Pipe<-Token[string]{Tag:k,Payload:data} }
func Entry(){push(Known,"value")}
func Receive(){for msg:=range Pipe{switch msg.Tag{case Known:Hit++}}}
`
  return inspect({[api]:code},async(f,{refresh,expect})=>{
    assert.equal(issue(f,'push').evidence.candidates.length,1)
    await expect('Entry',['Hit'])
    for (const replacement of [
      'push(256)', 'k:=Known;push(k)', 'Known:=Op(1);push(Known)', 'push(Op(2))',
      'push(unknown())', 'push(Known,"x",more...)', 'push(all...)'
    ]) {
      const next=code.replace('push(Known,"value")',replacement)
      const edit=await refresh({[api]:next})
      assert.deepEqual(inputs(edit.facts,'Entry'),[],replacement)
      assert.deepEqual(issue(edit.facts,'push').evidence.candidates,[],replacement)
      await expect('Entry',[])
    }
    const concrete=code.replaceAll('Token[string]','Token[Payload]')
    const found=await refresh({[api]:concrete+'type Payload = string\n'})
    assert.equal(issue(found.facts,'push').evidence.candidates.length,1)
    const changed=await refresh({[api]:concrete+'type Payload = Missing\n'})
    assert.deepEqual(issue(changed.facts,'push').evidence.candidates,[])
    assert.equal(changed.sync.factsSha,(await refresh({},true)).sync.factsSha)
  })
})

test('Go generic channel reviews expire on handler edits and incremental rebuilds follow tag and type changes',()=>
  inspect(files,async(f,{expect,refresh,run})=>{
    const u=issue(f,'enqueue')
    await run('uncertainty dismiss',{id:u.id,rationale:'Review refers only to the previous receiver.'})
    const edit=await refresh({[worker]:receiver.replace('case Append: A++','case Append: C++')})
    assert(edit.sync.stale.includes(u.id))
    await expect('Batch',['C'])
    assert.equal(edit.sync.factsSha,(await refresh({},true)).sync.factsSha)
    const change=await refresh({[worker]:receiver,[api]:sender.replace('items,Append,x','items,Flush,x')})
    await expect('Batch',['B'])
    assert.equal(change.sync.factsSha,(await refresh({},true)).sync.factsSha)
    const lost=await refresh({[declarations]:types.replace('Parcel[B,A]','Parcel[A,B]')})
    assert.deepEqual(issue(lost.facts,'enqueue').evidence.candidates,[])
    await expect('Batch',[])
    assert.equal(lost.sync.factsSha,(await refresh({},true)).sync.factsSha)
    const reset=await refresh(files)
    await expect('Batch',['A'])
    assert.equal(reset.sync.factsSha,(await refresh({},true)).sync.factsSha)
  }))
