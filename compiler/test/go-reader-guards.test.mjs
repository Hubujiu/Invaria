import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const app='src/stream/public.go', types='src/stream/types.go', factory='src/stream/factory.go'
const owner = name=>app+'#'+name
const methods = [1,2,3].map(i=>types+'#Read@'+i)
const digest = raw=>createHash('sha256').update(raw).digest('hex')
const constructors=`package stream
import "io"
var A,B,C int
type Red struct{}
type Green struct{}
type Gray struct{}
func (Red) Read(p []byte)(int,error){A++;return 0,io.EOF}
func (*Green) Read(p []byte)(int,error){B++;return 0,io.EOF}
func (Gray) Read(p []byte)(int,error){C++;return 0,io.EOF}
`
const choose=`package stream
import "io"
func pick(x bool) io.Reader {if x{return Red{}};return &Green{}}
`
const guards = (f,name)=>f.branches.guards.filter(g=>g.from===owner(name)&&g.target)
const calls = (f,name)=>f.uncertainties.filter(u=>u.enclosing===owner(name)&&
  u.evidence.candidates.some(c=>methods.includes(c.symbolId)))
const sample = (source,check,producer=choose)=>fixture({[app]:source,[types]:constructors,[factory]:producer},
  async(root,put)=>{
    const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
    const refresh = async(changes={},full=false)=>{
      put(changes)
      const sync=await run('sync',{full})
      const {facts}=await run('facts')
      assert.deepEqual(facts.parseErrors,[])
      return {facts,sync}
    }
    const expect=async(name,expected)=>{
      const start=owner(name)
      const possible=await run('effects',{start,kind:'write',view:'possible'})
      const confirmed=await run('effects',{start,kind:'write',view:'confirmed'})
      assert.equal(confirmed.complete,false,name)
      assert.equal(possible.complete,false,name)
      assert.deepEqual(confirmed.items,[],name)
      assert.deepEqual(possible.items.map(i=>i.binding.split('#')[1]).sort(),expected,name)
      assert(possible.items.every(i=>i.path.some(e=>e.provenance==='candidate')))
      return possible
    }
    return check((await refresh()).facts,{expect,run,refresh})
  })

test('Go reader choice follows unchanged parameter positions through method dispatch and forwarded results',()=>{
  const source=`package stream
import "io"
type Service struct{}
func (s *Service) open(key,unused bool)(error,io.Reader) { return nil,pick(key) }
func (s *Service) relay(a,b bool)(error,io.Reader) { return s.open(b,a) }
func (s *Service) drain(a,b bool){
   _,r:=s.relay(a,b)
   /* 🦉 */ io.ReadAll(
      r,
   )
}
func (s *Service) One(){s.drain(false,true)}
func (s *Service) Two(){s.drain(true,false)}
func (s *Service) Both(){s.One();s.Two()}
`
  return sample(source,async(f,{expect})=>{
    const [issue]=calls(f,'drain')
    const conditions=guards(f,'drain')
    assert.equal(issue.evidence.candidateSetClosed,false)
    assert.deepEqual(conditions.map(g=>[g.target,g.index,g.when]),[[methods[0],1,true],[methods[1],1,false]])
    for (const g of conditions) {
      assert.equal(g.literal,digest('b:true'))
      assert.equal(g.uncertaintyId,issue.id)
      assert.deepEqual([g.line,g.column,g.end,g.endColumn],[8,source.split('\n')[7].indexOf('io.ReadAll')+1,10,5])
    }
    await expect('One',['A'])
    await expect('Two',['B'])
    await expect('Both',['A','B'])
    await expect('drain',['A','B'])
  })
})

test('Go reader requirements intersect alternative sources of the same target',()=>sample(
  `package stream
import "io"
func same(x,y bool)io.Reader{
 if x {
  if y {return Red{}}
  return Red{}
 }
 return &Green{}
}
func overlap(x,y bool)io.Reader{
 if x {return Red{}}
 if y {return Red{}}
 return &Green{}
}
func First(x,y bool){io.ReadAll(same(x,y))}
func Second(x,y bool){io.ReadAll(overlap(x,y))}
func FirstA(){First(true,false)}
func FirstB(){First(false,true)}
func SecondA(){Second(false,true)}
func Neither(){Second(false,false)}
`,async(f,{expect})=>{
    assert.deepEqual(guards(f,'First').map(g=>[g.target,g.index,g.when]),[[methods[0],0,true],[methods[1],0,false]])
    assert.deepEqual(guards(f,'Second').map(g=>[g.target,g.index,g.when]),[[methods[1],0,false],[methods[1],1,false]])
    await expect('FirstA',['A'])
    await expect('FirstB',['B'])
    await expect('SecondA',['A'])
    // An OR of guards on disjoint paths to Red is deliberately left open.
    await expect('Neither',['A','B'])
  }))

test('Go reader argument selection, conditional replacement and adjacent calls retain their own conditions',()=>sample(
  `package stream
import "io"
func byArgument(x bool,left,right io.Reader)io.Reader{if x{return left};return right}
func tuple(x bool)(io.Reader,io.Reader){if x{return Red{},&Green{}};return &Green{},Red{}}
func Send(x bool){io.ReadAll(byArgument(x,Red{},&Green{}))}
func Update(x bool){var r io.Reader=&Green{};if x{r=Red{}};io.ReadAll(r)}
func Pair(x bool){a,b:=tuple(x);io.ReadAll(a);io.ReadAll(b)}
func Repeated(x bool){io.ReadAll(pick(x));io.ReadAll(Red{})}
func CaseA(){Send(true);Update(true)}
func CaseB(){Send(false);Update(false)}
func Together(){Pair(true)}
func Unconditional(){Repeated(false)}
`,async(f,{expect})=>{
    for (const name of ['Send','Update']) {
      assert.deepEqual(guards(f,name).map(g=>[g.target,g.index,g.when]),[[methods[0],0,true],[methods[1],0,false]])
    }
    const pair=calls(f,'Pair').sort((a,b)=>a.site.column-b.site.column)
    assert.equal(pair.length,2)
    for (const [i,u] of pair.entries()) {
      const choices=guards(f,'Pair').filter(g=>g.uncertaintyId===u.id)
      assert.deepEqual(choices.map(g=>[g.target,g.when]),[[methods[0],!i],[methods[1],!!i]])
    }
    assert.equal(calls(f,'Repeated').length,2)
    assert.equal(new Set(guards(f,'Repeated').map(g=>g.uncertaintyId)).size,1)
    await expect('CaseA',['A'])
    await expect('CaseB',['B'])
    await expect('Together',['A','B'])
    await expect('Unconditional',['A','B'])
  }))

test('Go uncertain reader sources, unstable transfers and unrelated scalar slots cannot exclude targets',()=>sample(
  `package stream
import "io"
func opaque(flag bool)io.Reader{ if flag {return Red{}};return foreign() }
func Mixed(x bool){io.ReadAll(opaque(x))}
func Changed(x bool){if choose(){x=false};io.ReadAll(pick(x))}
func Aliased(x bool){v:=x;io.ReadAll(pick(v))}
func Address(x bool){p:=&x;_=p;io.ReadAll(pick(x))}
func Rebound(x bool){ {x:=choose();io.ReadAll(pick(x))} }
func Capture(x bool){fn:=func(){x=false};fn();io.ReadAll(pick(x))}
func Other(x bool){io.ReadAll(pick(choose()))}
func Wrapped(){Mixed(false)}
func Test(){Changed(true);Aliased(true);Address(true);Rebound(true);Capture(true);Other(true)}
`,async(f,{expect})=>{
    for (const name of ['Mixed','Changed','Aliased','Address','Rebound','Capture','Other']) {
      assert.deepEqual(guards(f,name),[],name)
      assert.equal(calls(f,name).length,1,name)
    }
    await expect('Wrapped',['A'])
    await expect('Test',['A','B'])
  }))

test('Go target conditions retain switch defaults and expire a review when the unchanged candidates swap guards',()=>
  sample(`package stream
import "io"
func Route(key string){io.ReadAll(lookup(key))}
func A1(){Route("start")}
func A2(){Route("stop")}
func A3(){Route("unknown")}
`,async(f,{run,refresh,expect})=>{
    const [u]=calls(f,'Route')
    const defaults=guards(f,'Route').filter(g=>g.target===methods[2])
    assert(defaults.every(g=>!g.when))
    assert.deepEqual(defaults.map(g=>g.literal).sort(),['s:start','s:stop'].map(digest).sort())
    await expect('A1',['A'])
    await expect('A2',['B'])
    await expect('A3',['C'])
    await run('uncertainty dismiss',{id:u.id,rationale:'Reviewed the prior selection of readers.'})
    const edited=await refresh({[factory]:lookup.replace('"start"','"hold"').replace('"stop"','"start"').replace('"hold"','"stop"')})
    assert(edited.sync.stale.includes(u.id))
    const [after]=calls(edited.facts,'Route')
    assert.deepEqual(after.evidence.candidates,u.evidence.candidates)
    await expect('A1',['B'])
    await expect('A2',['A'])
    await expect('A3',['C'])
    assert.equal(edited.sync.factsSha,(await refresh({},true)).sync.factsSha)
  },lookup))

const lookup=`package stream
import "io"
func lookup(key string)io.Reader{
  switch key {
    case "start": return Red{}
    case "stop": return &Green{}
    default: return Gray{}
  }
}
`

test('Go reader guard overflow cannot publish a partial candidate restriction',()=>{
  const flags=Array.from({length:17},(_,i)=>'key'+i)
  const args=flags.join(','), params=flags.map(k=>k+' bool').join(',')
  return sample(`package stream
import "io"
func many(${params})io.Reader{
  ${flags.map(k=>'if '+k+' {return Red{}}').join('\n  ')}
  return &Green{}
}
func Drain(${params}){io.ReadAll(many(${args}))}
func Main(){Drain(${flags.map(()=>'true').join(',')})}
`,async(f,{expect})=>{
    assert.equal(calls(f,'Drain')[0].evidence.candidates.length,2)
    assert.deepEqual(guards(f,'Drain'),[])
    await expect('Main',['A','B'])
  })
})
