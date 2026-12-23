import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const api='src/jobs/api.go', providers='src/jobs/readers.go', aux='src/jobs/other.go'
const id = name=>api+'#'+name
const impl = name=>providers+'#'+name

const readers=`package jobs
import "io"
var Logs, Metrics, Unused int
type Audit struct{}
func (r *Audit) Read(p []byte)(int,error){ Logs++; return 0,io.EOF }
type Counter struct{}
func (r Counter) Read(p []uint8)(n int,err error){ Metrics++; return 0,io.EOF }
type Unrelated struct{}
func (Unrelated) Read(p []byte)(int,error){ Unused++; return 0,io.EOF }
func Read(p []byte)(int,error){ Unused++; return 0,io.EOF }
`
const callbacks = (f,name)=>f.uncertainties.filter(u=>u.enclosing===id(name) && u.kind==='dynamic-dispatch' &&
  u.evidence.candidates.some(c=>c.name==='Read'))
const inspect = (source,check,extra={})=>fixture({[api]:source,[providers]:readers,...extra},async(root,put)=>{
  const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  const refresh = async(changes={},full=false)=>{
    put(changes)
    const sync=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,sync}
  }
  const writes = (name,view='possible')=>run('effects',{start:id(name),kind:'write',view})
  const expect = async(name,labels)=>{
    const confirmed=await writes(name,'confirmed'), possible=await writes(name)
    assert.deepEqual(confirmed.items,[],name)
    assert.deepEqual(possible.items.map(i=>i.binding).sort(),labels.map(impl).sort(),name)
    if (labels.length) {
      assert.equal(confirmed.complete,false)
      assert.equal(confirmed.staticTruth,'unknown')
      assert.equal(possible.complete,false)
      assert(possible.items.every(i=>i.path.some(e=>e.provenance==='candidate')))
    }
    return possible
  }
  return check((await refresh()).facts,{writes,expect,refresh,run})
})

const factory=`package jobs
import "io"
import old "io/ioutil"
type Box struct{}
func makeCounter() io.Reader { return Counter{} }
func (b *Box) open(verbose bool)(io.ReadCloser,error){
  var r io.Reader
  if verbose { r=&Audit{} } else { r=makeCounter() }
  var rc=io.ReadCloser(old.NopCloser(r))
  return rc,nil
}
func (b *Box) prepare(verbose bool)(io.ReadCloser,error){ return b.open(verbose) }
`

test('Go ReadAll follows declared factories and wrappers only on consumption, keeping dispatch open',()=>inspect(
  `package jobs
import stream "io"
import "io/ioutil"
func (b *Box) Start(){
  rc,err:=b.prepare(true)
  if err!=nil { return }
  defer rc.Close()
  stream.ReadAll(rc)
}
func (b *Box) Count(){ rc,_:=b.prepare(false); ioutil.ReadAll(rc) }
func (b *Box) Either(flag bool){ rc,_:=b.prepare(flag); stream.ReadAll(rc) }
func (b *Box) Ignore(){ _,_ = b.prepare(true) }
func (b *Box) Give() (stream.ReadCloser,error){return b.prepare(false)}
func (b *Box) Cancel(){rc,_:=b.prepare(true); rc.Close()}
func Pass(r stream.Reader) stream.Reader{return r}
func Retain(){ Pass(&Audit{}) }
func ReadBack(){ stream.ReadAll(Pass(Counter{})) }
`,async(f,{expect})=>{
    for (const [entry,labels] of Object.entries({Start:['Logs'],Count:['Metrics'],Either:['Logs','Metrics'],
      ReadBack:['Metrics']})) {
      const [issue]=callbacks(f,entry)
      assert.equal(issue.evidence.candidateSetClosed,false)
      assert.equal(issue.subject.effectBound,'may-call')
      assert.equal(issue.layer,'language')
      const query=await expect(entry,labels)
      assert(query.items.every(i=>i.hypotheses.includes(issue.id)))
      assert(!f.calls.some(c=>c.from===id(entry) && c.to.startsWith(impl('Read'))))
    }
    assert.equal(callbacks(f,'Start')[0].site.line,8)
    assert.deepEqual(callbacks(f,'Start')[0].evidence.candidates.map(c=>c.symbolId),[impl('Read@1')])
    for (const entry of ['Ignore','Give','Cancel','Pass','Retain']) {
      assert.deepEqual(callbacks(f,entry),[])
      await expect(entry,[])
    }
    assert(!f.uncertainties.some(u=>u.enclosing.startsWith(aux+'#') && u.evidence.candidates.some(c=>c.name==='Read')))
  },{[aux]:factory}))

test('Go grouped, named and forwarded return positions follow the consumed value without combining readers',()=>inspect(
  `package jobs
import "io"
type Source = io.Reader
func pair() (io.Reader,io.Reader) { return Counter{},&Audit{} }
func passBoth() (io.Reader,io.Reader) { return pair() }
func invert() (a,b Source){ b,a=pair();return }
func swap() (Source,Source){a,b:=passBoth();return b,a}
func First(){r,_:=pair();io.ReadAll(r)}
func Second(){_,r:=passBoth();q:=r;io.ReadAll(q)}
func Named(){r,_:=invert();io.ReadAll(r)}
func Swapped(){_,r:=swap();io.ReadAll(r)}
func special()(error,Source){return nil,&Audit{}}
func Good(){_,r:=special();io.ReadAll(r)}
func Wrong(){err,_:=special();io.ReadAll(err)}
func unbound() io.Reader {return foreign()}
func Unknown(){io.ReadAll(unbound())}
`,async(f,{expect})=>{
    for (const [entry,labels] of Object.entries({First:['Metrics'],Second:['Logs'],Named:['Logs'],Swapped:['Metrics'],
      Good:['Logs'],Wrong:[],Unknown:[]})) await expect(entry,labels)
    assert.deepEqual(callbacks(f,'Wrong'),[])
  }))

test('Go Reader method sets require the actual named type, pointer form and exact signature',()=>inspect(
  `package jobs
import "io"
type Inbox struct { typed *Audit; arbitrary io.Reader }
func (v *Inbox) Typed(){ io.ReadAll(v.typed) }
func (v *Inbox) Interface(){ io.ReadAll(v.arbitrary) }
func (v *Audit) Self(){ io.ReadAll(v) }
func Parameter(x *Audit){ io.ReadAll(x) }
func Dynamic(x io.Reader){ io.ReadAll(x) }
func Value(){ var r Counter; io.ReadAll(r) }
func Address(){ r:=Audit{}; io.ReadAll(&r) }
func Heap(){ io.ReadAll(new(Audit)) }
func PointerOnly(){ io.ReadAll(Audit{}) }
func LocalType(){ type Audit struct{}; io.ReadAll(&Audit{}) }
func Alias(){ typeA:=&Audit{}; other:=typeA; io.ReadAll(other) }
type Almost struct{}
func (Almost) Read(v []byte) error { Unused++;return nil }
type WrongByte struct{}
func (WrongByte) Read(v []int) (int,error) { Unused++;return 0,nil }
func Bad(){io.ReadAll(Almost{});io.ReadAll(WrongByte{})}
`,async(f,{expect})=>{
    for (const entry of ['Typed','Self','Parameter','Address','Heap','Alias']) await expect(entry,['Logs'])
    await expect('Value',['Metrics'])
    for (const entry of ['Interface','Dynamic','PointerOnly','LocalType','Bad']) {
      assert.deepEqual(callbacks(f,entry),[],entry)
      await expect(entry,[])
    }
  }))

test('Go reaching definitions respect arms, replacement, capture, address escape and local shadows',()=>inspect(
  `package jobs
import "io"
func get() io.Reader{return &Audit{}}
func choose(b bool) io.Reader {var r io.Reader=Counter{};if b{r=get()}; return r}
func True(){io.ReadAll(choose(true))}
func False(){io.ReadAll(choose(false))}
func Either(b bool){io.ReadAll(choose(b))}
func Replace(){var r io.Reader=Counter{};r=get();io.ReadAll(r)}
func Old(){var r io.Reader=Counter{};q:=r;r=get();io.ReadAll(q)}
func Outer(){r:=get();{r:=Counter{};_=r};io.ReadAll(r)}
func Inner(){r:=get();{r:=Counter{};io.ReadAll(r)};_=r}
func Early(b bool){var r io.Reader=&Audit{};if b{r=Counter{};return};io.ReadAll(r)}
func Clear(){var r io.Reader=Counter{};r=nil;io.ReadAll(r)}
func Escaped(){var r io.Reader=Counter{};p:=&r;*p=get();io.ReadAll(r)}
func Capture(){var r io.Reader=Counter{};replace:=func(){r=get()};replace();io.ReadAll(r)}
func ShadowCapture(){r:=get();_=func(){r:=Counter{};_=r};io.ReadAll(r)}
func Parens(){var r io.Reader=Counter{};(r)=foreign();io.ReadAll(r)}
func Unknown(){var r io.Reader=Counter{};r=foreign();io.ReadAll(r)}
func Loop(){var r io.Reader=Counter{};for check(){io.ReadAll(r);r=get()}}
`,async(f,{expect})=>{
    for (const name of ['True','Replace','Outer','Early','ShadowCapture']) await expect(name,['Logs'])
    for (const name of ['False','Old','Inner']) await expect(name,['Metrics'])
    await expect('Either',['Logs','Metrics'])
    for (const name of ['Clear','Escaped','Capture','Parens','Unknown','Loop']) {
      assert.deepEqual(callbacks(f,name),[],name)
      await expect(name,[])
    }
  }))

test('Go only accepts actual io imports and unchanged API aliases, including across patch sites',()=>inspect(
  `package jobs
import "io"
import ext "example.org/io"
type Lookalike struct{}
func (Lookalike) ReadAll(r io.Reader)([]byte,error){return nil,nil}
func nop(r io.Reader)([]byte,error){return nil,nil}
var drain=io.ReadAll
var Public=io.ReadAll
func Real(){read:=io.ReadAll;read(&Audit{})}
func ViaGlobal(){drain(&Audit{})}
func Export(){Public(&Audit{})}
func Patched(){read:=io.ReadAll;read=nop;read(&Audit{})}
func Captured(){read:=io.ReadAll;change:=func(){read=nop};change();read(&Audit{})}
func Shadow(){io:=Lookalike{};io.ReadAll(&Audit{})}
func ShadowAlias(){io:=Lookalike{};read:=io.ReadAll;read(&Audit{})}
func Remote(){ext.ReadAll(&Audit{})}
func Argument(ReadAll func(io.Reader)([]byte,error)){ReadAll(&Audit{})}
func OnlyPass(){ _=io.ReadAll; _=io.NopCloser(&Audit{}) }
`,async(f,{expect,refresh,run})=>{
    await expect('Real',['Logs'])
    await expect('ViaGlobal',['Logs'])
    for (const name of ['Export','Patched','Captured','Shadow','ShadowAlias','Remote','Argument','OnlyPass']) {
      assert.deepEqual(callbacks(f,name),[],name)
      await expect(name,[])
    }
    const [issue]=callbacks(f,'ViaGlobal')
    await run('uncertainty dismiss',{id:issue.id,rationale:'Reviewed the previous unmodified package variable.'})
    const changed=await refresh({[aux]:'package jobs\nfunc Patch(){drain=nop}\n'})
    assert(changed.sync.archived.includes(issue.id))
    assert.deepEqual(callbacks(changed.facts,'ViaGlobal'),[])
    await expect('ViaGlobal',[])
    await expect('Real',['Logs'])
    assert.equal(changed.sync.factsSha,(await refresh({},true)).sync.factsSha)
  }))

test('Go bounded consumers require a positive read and an adequate known buffer',()=>inspect(
  `package jobs
import "io"
func Tee(){io.ReadAll(io.TeeReader(&Audit{},io.Discard))}
func Limit(){io.ReadAll(io.LimitReader(&Audit{},8))}
func Full(){io.ReadFull(&Audit{},make([]byte,1))}
func Least(){io.ReadAtLeast(&Audit{},[]byte{0,0},2)}
func Empty(){io.ReadFull(&Audit{},make([]byte,0))}
func TooBig(){io.ReadAtLeast(&Audit{},[]byte{0},2)}
func Enough(){io.ReadAtLeast(&Audit{},[]byte{0},0)}
func NoBytes(){io.ReadAll(io.LimitReader(&Audit{},0))}
func Unknown(p []byte){io.ReadFull(&Audit{},p)}
func Copy(){io.Copy(io.Discard,&Audit{})}
func EmptyCall(){io.ReadAll()}
func NoWrap(){io.ReadAll(opaque(&Audit{}))}
`,async(f,{expect})=>{
    for (const entry of ['Tee','Limit','Full','Least']) await expect(entry,['Logs'])
    for (const entry of ['Empty','TooBig','Enough','NoBytes','Unknown','Copy','EmptyCall','NoWrap']) {
      assert.deepEqual(callbacks(f,entry),[],entry)
      await expect(entry,[])
    }
  }))

test('Go edits to a forwarded return, method body or ambiguous factory invalidate the former read witness',()=>{
  const caller=`package jobs
import "io"
func Run(){ r,_:=provide(); io.ReadAll(r) }
`
  const offer=`package jobs
import "io"
func source()io.Reader{return &Audit{}}
func provide()(io.Reader,error){return source(),nil}
`
  return inspect(caller,async(f,{run,expect,refresh})=>{
    await expect('Run',['Logs'])
    for (const [files,labels] of [
      [{[aux]:offer.replace('return &Audit{}','return io.NopCloser(&Audit{})')},['Logs']],
      [{[aux]:offer.replace('&Audit{}','Counter{}')},['Metrics']],
      [{[providers]:readers.replace('Metrics++','Logs++')},['Logs']],
      [{'src/jobs/duplicate.go':offer.split('func provide')[0]},[]]
    ]) {
      const [before]=callbacks(f,'Run')
      await run('uncertainty dismiss',{id:before.id,rationale:'Reviewed the original source and reader implementation.'})
      const changed=await refresh(files)
      assert((labels.length ? changed.sync.stale : changed.sync.archived).includes(before.id),JSON.stringify(files))
      const actual=await expect('Run',labels)
      const full=await refresh({},true)
      assert.equal(changed.sync.factsSha,full.sync.factsSha)
      assert.deepEqual((await expect('Run',labels)).items,actual.items)
      f=changed.facts
    }
    assert.deepEqual(callbacks(f,'Run'),[])
  },{[aux]:offer})
})

test('Go import aliases, package identity and method ambiguity cannot merge same-named implementations',()=>
  inspect(`package jobs
import "io"
import foreign "thirdparty"
func Local(){ io.ReadAll(&Audit{}) }
func Imported(){io.ReadAll(foreign.Build())}
func Unknown(){io.ReadAll(foreign.Opaque())}
func Invalid(){io.ReadAll(foreign.Bogus{})}
`,async(f,{expect,refresh})=>{
    await expect('Local',['Logs'])
    const extra='src/thirdparty/foreign.go'
    const candidates=callbacks(f,'Imported')[0].evidence.candidates
    assert.deepEqual(candidates.map(c=>c.file),[extra])
    assert.deepEqual(callbacks(f,'Unknown'),[])
    assert.deepEqual(callbacks(f,'Invalid'),[])
    const edit=await refresh({[aux]:'package jobs\nfunc (*Audit) Read(p []byte)(int,error){Unused++;return 0,nil}\n'})
    assert.deepEqual(callbacks(edit.facts,'Local'),[])
    assert.deepEqual(callbacks(edit.facts,'Imported')[0].evidence.candidates,candidates)
    assert.equal(edit.sync.factsSha,(await refresh({},true)).sync.factsSha)
  },{'src/thirdparty/foreign.go':`package thirdparty
import "io"
var Foreign int
type Audit struct{}
func (*Audit) Read(p []byte)(int,error){ Foreign++;return 0,nil }
func Build()io.Reader{return &Audit{}}
func Opaque()io.Reader{return external()}
type Bogus struct{}
func (Bogus) Read(p []byte)(int,bool){return 0,false}
`}))

test('Go consumption honors local branch constraints and does not confuse type conversion with a factory',()=>
  inspect(`package jobs
import "io"
func pick(x bool) io.Reader {if x{return &Audit{}};return Counter{}}
func Inline(x bool){if x{ io.ReadAll(pick(x)) }}
func Reverse(x bool){if !x{io.ReadAll(pick(x))}}
func Shadow(){type pick bool;io.ReadAll(pick(true))}
func Choose(x bool){r:=pick(x);if x{io.ReadAll(r)}}
func Armed(x bool){var r io.Reader=Counter{};if x{r=&Audit{}};if x{io.ReadAll(r)}}
func Others(x bool){if x{return};io.ReadAll(pick(x))}
func Ambiguous(x bool){ io.ReadAll(pick(x)) }
`,async(f,{expect})=>{
    for (const name of ['Inline','Choose','Armed']) await expect(name,['Logs'])
    for (const name of ['Reverse','Others']) await expect(name,['Metrics'])
    await expect('Ambiguous',['Logs','Metrics'])
    assert.deepEqual(callbacks(f,'Shadow'),[])
    await expect('Shadow',[])
  }))

test('Go reader recursion and candidate overflow preserve the open external boundary without a partial preview',()=>{
  const declarations=Array.from({length:17},(_,i)=>`type R${i} struct{}
func (R${i}) Read(p []byte)(int,error){ Unused++;return 0,io.EOF }`).join('\n')
  const code=count=>`package jobs
import "io"
${declarations}
func choose(i int) io.Reader {
  switch i { ${Array.from({length:count},(_,i)=>'case '+i+': return R'+i+'{}').join('; ')} }
  return nil
}
func cycle() io.Reader{return cycle()}
func Many(i int){io.ReadAll(choose(i))}
func Recurse(){io.ReadAll(cycle())}
`
  return inspect(code(16),async(f,{writes,refresh})=>{
    assert.equal(callbacks(f,'Many')[0].evidence.candidates.length,16)
    const changed=await refresh({[api]:code(17)})
    for (const name of ['Many','Recurse']) {
      assert.deepEqual(callbacks(changed.facts,name),[])
      const result=await writes(name)
      assert.equal(result.complete,false)
      assert.deepEqual(result.items,[])
    }
    assert.equal(changed.sync.factsSha,(await refresh({},true)).sync.factsSha)
  })
})
