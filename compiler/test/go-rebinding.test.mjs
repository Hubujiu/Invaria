import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const source = 'src/app/entry.go', state = 'src/app/data.go', foreign = 'src/store/data.go'
const entry = name=>source+'#'+name
const shared = state+'#Shared', other = state+'#Other', count = state+'#Count'
const declarations = 'package app\nvar Shared, Other = map[int]int{}, map[int]int{}\nvar Count int\nvar Payload []byte\n'
const scenario = (program,check,files={},pkg='app')=>fixture({
  [source]:'package '+pkg+'\n'+program,[state]:declarations.replace('package app','package '+pkg),...files
},async(root,put)=>{
  const run = (name,args={})=>bus.dispatch(name,args,{root})
  const scan = async (changes={},full=false)=>{
    put(changes)
    const sync = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,sync}
  }
  return check((await scan()).facts,{run,scan})
})
const accesses = (f,fn)=>f.accesses.filter(a=>a.from===entry(fn)).map(a=>[a.binding,a.kind,a.method])
const candidates = (f,fn)=>f.uncertainties.filter(u=>u.enclosing===entry(fn) && u.reason.code.startsWith('VALUE_'))
  .map(u=>[u.reason.expression,u.subject.effectBound,...u.evidence.flow.targets])

test('Go assignment, compound update, range and receive identify their package slot in the declaring directory',()=>
  scenario(`import db "store"
func Change() {
  Shared, Count, Payload = Other, Count+1, []byte{1}
  (Count)++
  Count--
  Count += 2
  db.Count++
}
func Select(xs []int, ch chan int) {
  for Count = range xs { Count++ }
  for Count := range xs { Count++ }
  select {
    case Count = <-ch: Count--
    case Count := <-ch: Count--
  }
}
func Read() int { return Count }
func Copy() int { Count:=Count; Count++; return Count }
`,async(f,{run})=>{
    assert.deepEqual(accesses(f,'Change'),[
      [shared,'write','='],[count,'write','='],[state+'#Payload','write','='],
      [other,'read','.'],[count,'read','.'],[count,'write','++'],[count,'write','--'],
      [count,'write','+='],[foreign+'#Count','write','++']
    ])
    assert.deepEqual(accesses(f,'Select'),[
      [count,'write','='],[count,'write','++'],[count,'write','='],[count,'write','--']
    ])
    assert.deepEqual(accesses(f,'Read'),[[count,'read','.']])
    assert.deepEqual(accesses(f,'Copy'),[[count,'read','.']])
    const result = await run('effects',{start:entry('Change'),binding:shared,kind:'write'})
    assert.equal(result.staticTruth,'true')
    assert.equal(result.items[0].path[0].method,'=')
  },{[foreign]:'package store\nvar Count int','src/other/data.go':declarations}))

test('Go short declarations and inner blocks cannot transfer a package write to a shadow or its old name',()=>
  scenario(`func Shadow(Count int) {
  Count++
  if Shared := map[int]int{}; Shared != nil { Shared = nil }
  { var Count int; Count-- }
}
func Result() (Count int) { Count++; return }
func Lexical() {
  items := Shared
  { items := map[int]int{}; items = nil }
  { Shared := map[int]int{}; Shared = nil }
  items[0]++
}
func Reuse() {
  items := Shared
  items, key := Other, 2
  items[key]++
}
func Local() { Shared := Shared; Shared[1]++ }
`,f=>{
    for (const fn of ['Shadow','Result','Reuse']) assert.deepEqual(accesses(f,fn),[])
    assert.deepEqual(candidates(f,'Reuse'),[['items[key]++','may-write',other]])
    for (const fn of ['Lexical','Local']) assert.deepEqual(accesses(f,fn),[[shared,'write','[]++']])
  }))

test('Go imports with the same package clause select the exported directory and never fall back to local names',()=>
  scenario(`import db "store"
func Reset() { Count++ }
func Use() { old:=db.Shared; db.Reset(); db.Count++; db.Shared[0]++; old[1]++ }
func Local() { old:=Shared; db.Reset(); Count++; old[1]++ }
func Shadow(){ db:=struct{ Count int }{}; db.Count++ }
`,async(f,{scan})=>{
    const remote = foreign+'#Shared'
    assert.deepEqual(f.calls.map(c=>c.to),[foreign+'#Reset',foreign+'#Reset'])
    assert.deepEqual(accesses(f,'Use'),[[foreign+'#Count','write','++'],[remote,'write','[]']])
    assert.deepEqual(candidates(f,'Use'),[['old[1]++','may-write',remote]])
    assert.deepEqual(accesses(f,'Local'),[[count,'write','++'],[shared,'write','[]++']])
    assert.deepEqual(accesses(f,'Shadow'),[])
    const ambiguous = await scan({'src/extra/store/clone.go':'package store\nfunc Reset(){}'})
    assert.deepEqual(ambiguous.facts.calls,[])
    assert.deepEqual(accesses(ambiguous.facts,'Use'),[])
    assert(!candidates(ambiguous.facts,'Use').some(row=>row.includes(shared)))
  },{[foreign]:'package store\nvar Count int\nvar Shared=map[int]int{}\nfunc Reset(){Shared=nil}'},'store'))

test('Go only confirms the map header still held by the slot, including across parallel assignments and loop backedges',()=>
  scenario(`func Swap() {
  a,b := Shared,Other
  Shared,Other = Other,Shared
  a[1]++
  b[2]++
}
func Branch(reset bool) { old:=Shared; if reset { Shared=nil }; old[1]++ }
func Loop(xs []int) { old:=Shared; for range xs { old[1]++; Shared=nil } }
func Pointer() { p:=&Shared; old:=Shared; *p=nil; old[1]++ }
func Current() { Shared=map[int]int{}; fresh:=Shared; fresh[1]++; Shared=nil }
func Read() int { old:=Shared; Shared=nil; return old[1] }
`,f=>{
    assert.deepEqual(accesses(f,'Swap'),[
      [shared,'write','='],[other,'write','='],[other,'read','.'],[shared,'read','.']
    ])
    assert.deepEqual(candidates(f,'Swap'),[['a[1]++','may-write',shared],['b[2]++','may-write',other]])
    for (const fn of ['Branch','Loop','Pointer']) {
      assert.deepEqual(candidates(f,fn),[['old[1]++','may-write',shared]])
      assert(!accesses(f,fn).some(a=>a[2]==='[]++'))
    }
    assert.deepEqual(accesses(f,'Current'),[[shared,'write','='],[shared,'write','[]++'],[shared,'write','=']])
    assert.deepEqual(candidates(f,'Read'),[['old[1]','may-read',shared]])
  }))

test('Go branch exits, escaped addresses and deferred calls preserve the right lifetime for an alias',()=>
  scenario(`func Slot() *map[int]int { return &Shared }
func Pointer() { p:=Slot(); old:=Shared; *p=nil; old[1]++ }
func Reused() { old:=map[int]int{}; p:=&old; old,k:=Shared,1; *p=nil; old[k]++ }
func Receive(ch chan map[int]int) { old:=Shared; select{case old=<-ch:default:}; old[1]++ }
func Range(xs []map[int]int) { old:=Shared; for _,old=range xs {}; old[1]++ }
func Reset() { Shared=nil }
func Later() { old:=Shared; defer Reset(); old[1]++ }
func Immediate() { old:=Shared; Later(); old[1]++ }
`,f=>{
    for (const fn of ['Pointer','Reused','Receive','Range','Immediate']) {
      assert.deepEqual(accesses(f,fn),[])
      assert(candidates(f,fn).some(([,kind,target])=>kind==='may-write' && target===shared))
    }
    assert.deepEqual(accesses(f,'Later'),[[shared,'write','[]++']])
  }))

test('Go closure and unknown invocation keep old map writes open, while storing a closure cannot run it',()=>
  scenario(`func Saved() { old:=Shared; f:=func(){Shared=nil}; _=f; old[1]++ }
func Invoked() { old:=Shared; f:=func(){Shared=nil}; f(); old[1]++ }
func Capture() { old:=Shared; f:=func(){old=nil}; f(); old[1]++ }
func Unknown(f func()) { old:=Shared; f(); old[1]++ }
func Concurrent() { go func(){Shared=nil}(); old:=Shared; old[1]++ }
var table = map[int]func(int){1:Reset}
func Reset(int) { Shared=nil }
func Indexed(k int) { old:=Shared; table[k](2); old[1]++ }
func ViaAlias(k int) { old:=Shared; funcs:=table; funcs[k](2); old[1]++ }
`,async(f,{run})=>{
    assert.deepEqual(accesses(f,'Saved'),[[shared,'write','[]++']])
    assert.deepEqual(accesses(f,'Saved.<lambda>@1'),[[shared,'write','=']])
    for (const fn of ['Invoked','Capture','Unknown','Concurrent','Indexed','ViaAlias']) {
      assert.deepEqual(accesses(f,fn),[])
      assert.deepEqual(candidates(f,fn),[['old[1]++','may-write',shared]])
      const args = {start:entry(fn),kind:'write',binding:shared}
      assert.equal((await run('effects',args)).staticTruth,'unknown')
      const result = await run('effects',{...args,view:'possible'})
      assert.equal(result.items[0].truth,'unknown')
      assert.equal(result.items[0].path[0].provenance,'candidate')
    }
  }))

test('Go exact cross-package call dependencies invalidate old aliases without affecting same-named or unrelated roots',()=>
  scenario(`import db "store"
func Call() { old:=db.Shared; db.Rotate(); old[1]++ }
func Distinct() { old:=Shared; db.Rotate(); old[1]++ }
func Unrelated() { old:=db.Shared; db.Touch(); old[1]++ }
func Qualified() { old:=db.Shared; db.Shared=nil; old[1]++ }
func Nested() { old:=db.Shared; old[db.Reset()]++ }
`,async(f,{run})=>{
    const remote = foreign+'#Shared'
    for (const fn of ['Call','Qualified'])
      assert.deepEqual(candidates(f,fn),[['old[1]++','may-write',remote]])
    assert.deepEqual(candidates(f,'Nested'),[['old[db.Reset()]++','may-write',remote]])
    assert.deepEqual(accesses(f,'Call'),[])
    assert.deepEqual(accesses(f,'Qualified'),[[remote,'write','=']])
    assert.deepEqual(accesses(f,'Distinct'),[[shared,'write','[]++']])
    assert.deepEqual(accesses(f,'Unrelated'),[[remote,'write','[]++']])
    const result = await run('effects',{start:entry('Call'),binding:remote,kind:'write'})
    assert.equal(result.staticTruth,'true')
    assert.equal(result.items[0].path.at(-1).from,foreign+'#Reset')
    assert.equal(result.items[0].path.at(-1).method,'=')
  },{[foreign]:`package store
var Shared, Other = map[int]int{}, map[int]int{}
func Rotate() { Relay() }
func Relay() { if len(Other)>0 { Rotate() }; Reset() }
func Reset() int { Shared=make(map[int]int); return 0 }
func Touch() { Other=make(map[int]int) }`}))

test('Go incremental analysis withdraws an alias verdict on helper edits and never silently restores it',()=>
  scenario(`func Call() { old:=Shared; Change(); old[1]++ }`,async(f,{run,scan})=>{
    const file = 'src/app/change.go', first = 'package app\nfunc Change(){Shared=nil}'
    const u = f.uncertainties.find(u=>u.reason.expression==='old[1]++')
    assert.deepEqual(u.evidence.flow.targets,[shared])
    await run('uncertainty resolve',{id:u.id,binding:shared,kind:'write',rationale:'Reviewed the old map instance.'})
    const status = async()=>(await run('uncertainty inspect',{id:u.id})).uncertainty.status
    assert.equal(await status(),'resolved')
    const edit = await scan({[file]:first.replace('nil','map[int]int{}')})
    assert.deepEqual(edit.sync.stale,[u.id])
    assert.equal(await status(),'stale')
    await scan({[file]:first})
    assert.equal(await status(),'stale')
    const changed = await scan({[file]:first.replace('Shared','Other')})
    assert.deepEqual(accesses(changed.facts,'Call'),[[shared,'write','[]++']])
    assert.deepEqual(candidates(changed.facts,'Call'),[])
    assert.equal(changed.sync.factsSha,(await scan({},true)).sync.factsSha)
    const restored = await scan({[file]:first})
    assert.deepEqual(accesses(restored.facts,'Call'),[])
    assert.notEqual(await status(),'resolved')
    assert.equal(restored.sync.factsSha,(await scan({},true)).sync.factsSha)
  },{'src/app/change.go':'package app\nfunc Change(){Shared=nil}'}))
