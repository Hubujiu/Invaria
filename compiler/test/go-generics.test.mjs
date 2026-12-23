import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const app = 'src/tasks/app.go', library = 'src/tasks/impl.go'
const id = name=>app+'#'+name
const lib = name=>library+'#'+name
const inspect = (source,check,extra={})=>fixture({[app]:source,...extra},async(root,put)=>{
  const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  async function refresh(changes={},full=false) {
    put(changes)
    const sync = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {sync,facts}
  }
  const ask = (fn,kind='write',view='possible')=>run('effects',{start:id(fn),view,kind})
  return check((await refresh()).facts,{refresh,ask,run})
})
const labels = r=>r.items.map(row=>row.binding).sort()
const calls = (facts,fn)=>facts.calls.filter(c=>c.from===id(fn)).map(c=>c.to)
const open = r=>{
  assert.equal(r.complete,false)
  assert.equal(r.staticTruth,'unknown')
  assert.equal(r.truth,'unknown')
}

test('Go generic factory calls inside struct literals preserve initialization and open method evidence',()=>inspect(
  `package tasks
type Envelope[T any] struct { worker *Worker[T] }
func Start[T any](seed string) *Envelope[T] {
  return &Envelope[T]{worker:Make[T](seed)}
}
`,async(f,{ask})=>{
    assert.deepEqual(calls(f,'Start'),[lib('Make')])
    assert(!f.accesses.some(a=>[lib('Make'),id('Start')].includes(a.from)))
    const result = await ask('Start','read')
    open(result)
    assert.deepEqual(labels(result),[lib('Worker.ready'),lib('Worker.rows')])
    for (const item of result.items) assert.deepEqual(item.path.map(e=>e.provenance),['static','candidate','static'])
    assert.deepEqual(labels(await ask('Start','read','confirmed')),[])
    assert.deepEqual(labels(await ask('Start')),[])
  },{[library]:`package tasks
type Worker[T any] struct { ready bool; rows []T }
func Make[T any](seed string) *Worker[T] {
  w := new(Worker[T])
  w.ready = seed != ""
  w.rows = make([]T, 1)
  w.inspect()
  return w
}
func (w *Worker[T]) inspect(){ if w.ready { _=len(w.rows) } }
`}))

test('Go instantiation forms require a unique lexical generic function and compatible arity',()=>inspect(
  `package tasks
import remote "data"
import foreign "other.example/pkg"
type Seq[T any] int
func unit[T any](){}
func apply[T any](x T){}
func pair[T any](left, right T){}
func mixed[K,V any](key K, value V){}
func spread[T any](v ...T){}
func ordinary(x int){}
func Run[T any](x T, xs []T){
  unit[T]()
  (apply[T])(x)
  pair[T](x,x)
  mixed[T,T](x,x)
  spread[T](xs...)
  remote.Send[T](x)
}
func Convert(){ _ = Seq[int](1) }
func Shadow(apply map[int]func(int), index int){ apply[index](1) }
func Hidden(){ type apply[T any] int; _ = apply[int](0) }
func External(x int){ foreign.Make[int](x) }
func Bad(idx int){ ordinary[int](1); apply[int](); apply[int,int](2); unit[idx]() }
func Dynamic(remote fake){ remote.Send[int](1) }
`,async(f,{ask})=>{
    assert.deepEqual(calls(f,'Run'),[id('unit'),id('apply'),id('pair'),id('mixed'),id('spread'),'src/data/lib.go#Send'])
    for (const fn of ['Convert','Shadow','Hidden','External','Bad','Dynamic']) assert.deepEqual(calls(f,fn),[],fn)
    for (const fn of ['Convert','Hidden']) assert.equal((await ask(fn)).complete,true)
    for (const fn of ['Shadow','External','Bad','Dynamic']) open(await ask(fn))
  },{'src/data/lib.go':'package data\nfunc Send[T any](x T){}\n'}))

const relay = `package tasks
var One, Two int
func first(){ One++ }
func second(){ Two++ }
func Left(){ forward[int](first) }
func Right(){ forward[int](second) }
`
const delegate = `package tasks
func forward[T any](cb func()){ invoke[T](0,cb) }
func invoke[T any](offset int, cb func()){ cb() }
`
test('Go generic argument context narrows only the invocation and edits invalidate its review',()=>inspect(
  relay,async(f,{ask,run,refresh})=>{
    const issue = f.uncertainties.find(u=>u.enclosing===lib('invoke') && u.evidence.flow)
    assert.deepEqual(issue.evidence.flow.targets,[id('first'),id('second')])
    assert.deepEqual(issue.evidence.flow.parameter,{owner:lib('invoke'),index:1})
    for (const [fn,expected] of [['Left','One'],['Right','Two']]) {
      const result = await ask(fn)
      open(result)
      assert.deepEqual(labels(result),[id(expected)])
      assert.deepEqual(labels(await ask(fn,'write','confirmed')),[])
    }
    const rationale = 'Verify each input at the generic call and its lifetime after an edit'
    await assert.rejects(run('uncertainty resolve',{id:issue.id,to:id('first'),rationale}),{code:'INVALID_RESOLUTION'})
    const reviewed = ['first','second'].map(name=>({from:lib('invoke'),to:id(name)}))
    await run('uncertainty resolve',{id:issue.id,supplementalFacts:{calls:reviewed},rationale})
    assert.deepEqual(labels(await ask('Left','write','confirmed')),[id('One')])
    assert.deepEqual(labels(await ask('Right','write','confirmed')),[id('Two')])
    const changed = await refresh({[app]:relay.replace('forward[int](first)','forward[int](second)')})
    assert(changed.sync.stale.includes(issue.id))
    assert.deepEqual(labels(await ask('Left','write','confirmed')),[])
    assert.deepEqual(labels(await ask('Left')),[id('Two')])
    assert.equal(changed.sync.factsSha,(await refresh({},true)).sync.factsSha)
    const duplicate = await refresh({'src/tasks/duplicate.go':'package tasks\nfunc forward[T any](x func()){}\n'})
    assert.deepEqual(calls(duplicate.facts,'Right'),[])
    open(await ask('Right'))
    assert.equal(duplicate.sync.factsSha,(await refresh({},true)).sync.factsSha)
    const restored = await refresh({'src/tasks/duplicate.go':null})
    assert.deepEqual(calls(restored.facts,'Right'),[lib('forward')])
    assert.notEqual((await run('uncertainty inspect',{id:issue.id})).uncertainty.status,'resolved')
  },{[library]:delegate}))

test('Go constructor callback stores are inert until observed through a matching field',()=>inspect(
  `package tasks
var Count, Other int
func increment(){ Count++ }
func unrelated(){ Other++ }
type Task[T any] struct { notify func() }
type OtherTask[T any] struct { notify func() }
func construct[T any](f func()) *Task[T] { return &Task[T]{notify:f} }
func assign[T any](f func()) *OtherTask[T] {
  v := new(OtherTask[T])
  v.notify = f
  return v
}
func (t *Task[T]) Fire(){ t.notify() }
func Register(){ _=construct[int](increment); _=assign[int](unrelated) }
func Run(){ t:=construct[int](increment); t.Fire() }
func Another(){ t:=assign[int](unrelated); t.notify() }
func Shadow(){ type Task struct { notify func() }; _=Task{notify:unrelated} }
`,async(f,{ask})=>{
    assert.deepEqual(labels(await ask('Register')),[])
    assert.deepEqual(labels(await ask('Shadow')),[])
    for (const [fn,target] of [['Run','Count'],['Another','Other']]) {
      const result = await ask(fn)
      open(result)
      assert.deepEqual(labels(result),[id(target)])
      assert.deepEqual(labels(await ask(fn,'write','confirmed')),[])
    }
    assert(!f.accesses.some(a=>a.binding.endsWith('.notify')))
    assert(!f.calls.some(c=>[id('increment'),id('unrelated')].includes(c.to)))
  }))

test('Go generic function values, returned closures and scheduled applications keep distinct execution times',()=>inspect(
  `package tasks
var Count int
func update(){ Count++ }
func relay[T any](f func()) func(){ return f }
func schedule[T any](f func()){ f() }
func Save(){ _ = schedule[int]; _=relay[int](update) }
func Nested(){ relay[int](update)() }
func Async(){ go schedule[int](update) }
func Lambda(){ go schedule[string](func(){ Count++ }) }
`,async(f,{ask})=>{
    assert.deepEqual(calls(f,'Save'),[id('relay')])
    assert.deepEqual(labels(await ask('Save')),[])
    assert.deepEqual(calls(f,'Nested'),[id('relay')])
    for (const fn of ['Nested','Async','Lambda']) {
      const result = await ask(fn)
      open(result)
      assert.deepEqual(labels(result),[id('Count')])
      assert.deepEqual(labels(await ask(fn,'write','confirmed')),[])
    }
    assert.deepEqual(calls(f,'Async'),[])
    assert.deepEqual(calls(f,'Lambda'),[])
    assert.equal(f.uncertainties.filter(u=>u.enclosing===id('Async') && u.kind==='unmodeled-boundary').length,1)
  }))

test('Go returning an embedded struct by value reads its own slot without duplicating projected fields',()=>inspect(
  `package tasks
type Metrics struct { hits int }
type Page struct { Metrics }
type Book struct { value *Page }
func (b *Book) Summary() Metrics { return b.value.Metrics }
func (b *Book) Hits() int { return b.value.Metrics.hits }
type A struct { Metrics }
type B struct { Metrics }
type Ambiguous struct { A; B }
func (a *Ambiguous) Missing() Metrics { return a.Metrics }
`,async(f,{ask})=>{
    assert.deepEqual(labels(await ask('Summary','read','confirmed')),[id('Page.Metrics')])
    assert.deepEqual(labels(await ask('Hits','read','confirmed')),[id('Metrics.hits')])
    assert.deepEqual(labels(await ask('Missing','read','confirmed')),[])
    assert.deepEqual(f.symbols.find(s=>s.id===id('Page.Metrics')).slot,{owner:'tasks.Page',member:'Metrics',kind:'value'})
  }))
