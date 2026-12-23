import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const inspect = (files,check)=>fixture(files,async(root,put)=>{
  const read = async (changes={},options={})=>{
    put(changes)
    await bus.dispatch('sync',options,{root})
    const {facts} = await bus.dispatch('facts',{}, {root})
    assert.deepEqual(facts.parseErrors,[])
    return facts
  }
  return check(await read(),read)
})
const access = (facts,from)=>facts.accesses.filter(a=>a.from===from).map(a=>[a.binding,a.kind,a.method])
const reviews = (facts,from)=>facts.uncertainties.filter(u=>u.enclosing===from && u.reason.code.startsWith('VALUE_'))

test('Go receiver fields bind across files by package, directory and type',()=>inspect({
  'src/a/types.go':`package model
type Rack[K comparable] struct {
  Size, Limit int
  Rows map[K]int
  _ int
  Embedded
}
type Other struct { Size int }
`,
  'src/b/types.go':'package model\ntype Rack struct { Size int }\n',
  'src/a/methods.go':`package model
func (r *Rack[K]) Change(key K) int {
  r.Size = r.Limit
  r.Rows[key]++
  delete(r.Rows, key)
  if r := other(); r.OK { r.Size++ }
  for _, r := range others { r.Size++ }
  {r := other(); r.Size++}
  f := func(){r.Size++}
  r.promoted = 3
  return r.Rows[key]
}
func (r Rack[K]) Copy(key K) {
  r.Size++
  r.Rows[key] = 4
  r.Rows = nil
  r.Rows[key] = 5
}
func (r *Other) Reset() { r.Size = 0 }
func unrelated(r any){ r.Size++ }
`
},facts=>{
  const rack = 'src/a/types.go#Rack.', use = 'src/a/methods.go#'
  const fields = facts.symbols.filter(s=>s.id.startsWith(rack))
  assert.deepEqual(fields.map(s=>s.slot),[
    {owner:'model.Rack',member:'Size',kind:'value'},
    {owner:'model.Rack',member:'Limit',kind:'value'},
    {owner:'model.Rack',member:'Rows',kind:'collection'}
  ])
  for (const s of fields) {
    assert.equal(s.kind,'state')
    assert.equal(s.name,s.id.split('#')[1])
    assert.match(s.astDigest,/^[a-f0-9]{64}$/)
    assert(!Object.values(facts.exports).includes(s.id))
  }
  assert.deepEqual(access(facts,use+'Change'),[
    [rack+'Size','write','='],[rack+'Limit','read','.'],[rack+'Rows','write','[]++'],
    [rack+'Rows','write','delete'],[rack+'Rows','read','[]']
  ])
  assert.deepEqual(access(facts,use+'Copy'),[[rack+'Rows','write','[]=']])
  assert.deepEqual(access(facts,use+'Reset'),[['src/a/types.go#Other.Size','write','=']])
  assert.deepEqual(access(facts,use+'unrelated'),[])
  assert(!facts.uncertainties.some(u=>u.reason.summary.includes('delete')))
}))

test('Java distinguishes constructor initialization, shadowing and virtual collection operations',()=>inspect({
  'src/Bin.java':`package space;
import java.util.Map;
class Bin {
  int count;
  int seeded = 1;
  int rows[];
  Map<String,Integer> prices;
  Custom custom;
  Bin(int count) { this.count = count; this.rows = new int[count]; this.count = 2; this.seeded = 4; }
  int change(int count) {
    count++;
    this.count += count;
    rows[0] = this.count;
    this.prices.put("a", count);
    var m = prices;
    m.get("b");
    m = null;
    m.clear();
    custom.put("x", 1);
    other.count++;
    run(()->this.count++);
    return this.rows[0];
  }
  int current() {
    { int count = 1; count++; }
    for (int count : rows) count++;
    return count;
  }
  class Inner { int count; void bump(){this.count++;} }
}`
},facts=>{
  const file = 'src/Bin.java#', count = file+'Bin.count', rows = file+'Bin.rows', prices = file+'Bin.prices'
  assert.deepEqual(access(facts,file+'Bin.<init>'),[[count,'write','='],[file+'Bin.seeded','write','=']])
  assert.deepEqual(access(facts,file+'change'),[
    [count,'write','+='],[rows,'write','[]='],[count,'read','.'],[rows,'read','[]']
  ])
  assert.deepEqual(access(facts,file+'current'),[[rows,'read','.'],[count,'read','.']])
  assert.deepEqual(access(facts,file+'bump'),[[file+'Bin.Inner.count','write','++']])
  assert.equal(facts.symbols.find(s=>s.id===file+'Bin.Inner.count').slot.owner,'space.Bin.Inner')
  const uncertain = reviews(facts,file+'change')
  assert.deepEqual(uncertain.map(u=>[u.reason.expression,u.subject.effectBound,u.evidence.flow.targets]),[
    ['this.prices.put("a", count)','may-write',[prices]],['m.get("b")','may-read',[prices]]
  ])
  for (const u of uncertain) {
    assert.equal(u.evidence.candidateSetClosed,false)
    assert.equal(u.evidence.flow.role,'receiver')
    assert.equal(u.evidence.flow.open,true)
    assert.equal(u.evidence.flow.declared,true)
  }
}))

for (const [language,file,source,expressions] of [
  ['Go','src/use.go',`package main
type Buffer struct { entries map[int]int }
func (b *Buffer) start() { pass(b.entries) }
func pass(rows map[int]int) { touch(1,rows) }
func touch(i int, rows map[int]int) int { rows[i] = 7; return rows[i] }
func fresh() { local(map[int]int{}) }
func local(rows map[int]int) { rows[0]++ }
`,['rows[i] = 7','rows[i]']],
  ['Java','src/Buffer.java',`class Buffer {
  int[] entries;
  void start() { pass(this.entries); }
  static void pass(int[] rows) { touch(1, rows); }
  static int touch(int i, int[] rows) { rows[i] += 7; return rows[i]; }
  static void fresh() { local(new int[2]); }
  static void local(int[] rows) { rows[0]++; }
}`,['rows[i] += 7','rows[i]']]
]) test(language+' indexed parameters stay open with or without a supplied state',()=>inspect({[file]:source},facts=>{
  const changes = reviews(facts,file+'#touch')
  assert.deepEqual(changes.map(u=>u.reason.code),['VALUE_WRITE','VALUE_READ'])
  assert.deepEqual(changes.map(u=>u.reason.expression),expressions)
  for (const u of changes) {
    assert.equal(u.subject.parameter,true)
    assert.deepEqual(u.evidence.flow.targets,[file+'#Buffer.entries'])
    assert.deepEqual(u.evidence.flow.steps.map(step=>step.index),[1,0])
  }
  assert.deepEqual(facts.accesses,[])
  const unbound = reviews(facts,file+'#local')
  assert.equal(unbound.length,1)
  assert.equal(unbound[0].subject.parameter,true)
  assert.equal(unbound[0].subject.effectBound,'may-write')
  assert.equal(unbound[0].evidence.candidateSetClosed,false)
  assert.equal(unbound[0].evidence.flow.open,true)
  assert.deepEqual(unbound[0].evidence.flow.targets,[])
}))

test('Ambiguity suppresses instance evidence and declaration syntax invalidates an open use',()=>inspect({
  'src/shared.go':'package worker\ntype Buffer struct { rows []int }\n',
  'src/ops.go':'package worker\nfunc (b *Buffer) edit(){ local:=b.rows; local[1]++ }\n',
  'src/One.java':'package same; class State { int count; void one() { this.count++; } }',
  'src/Two.java':'package same; class State { int count; void two() { this.count++; } }'
},async (facts,read)=>{
  assert(!facts.symbols.some(s=>s.slot?.owner==='same.State'))
  const digest = f=>reviews(f,'src/ops.go#edit')[0].evidence.flow.digest
  const before = digest(facts)
  const whitespace = await read({'src/shared.go':'package worker\ntype Buffer struct { rows  []int /* note */ }\n'})
  assert.equal(digest(whitespace),before)
  const resized = await read({'src/shared.go':'package worker\ntype Buffer struct { rows []int64 }\n'})
  assert.notEqual(digest(resized),before)
  assert.equal(digest(await read({}, {full:true})),digest(resized))
  const duplicate = await read({'src/more.go':'package worker\ntype Buffer struct { rows []int }\n'})
  assert.deepEqual(reviews(duplicate,'src/ops.go#edit'),[])
  assert.deepEqual(duplicate.accesses,[])
}))

test('File effects require a standard-library binding and a declared handle or path',()=>inspect({
  'src/drive.go':`package stash
import disk "os"
import elsewhere "example.test/mock"
type Device struct { fd *disk.File; mock *elsewhere.File }
func (d *Device) Act() {
  d.fd.WriteString("a")
  d.mock.WriteString("b")
  c := d.fd
  c.Read(nil)
  feed(d.fd)
}
func feed(f *disk.File) { f.Truncate(0) }
`,
  'src/Drive.java':`package space;
import java.nio.file.Files;
import java.nio.file.Path;
class Drive {
  Path entry;
  void act() throws Exception {
    Files.readString(this.entry);
    java.nio.file.Files.delete(entry);
    save(entry);
  }
  static void save(Path p) throws Exception { Files.writeString(p, "value"); }
  void shadow(Mock Files) { Files.delete(entry); }
  class Mask<Path> { Path entry; void test() { Files.readString(entry); } }
}`
},facts=>{
  const go = 'src/drive.go#', java = 'src/Drive.java#'
  const handles = facts.symbols.filter(s=>s.slot?.kind==='file').map(s=>s.id).sort()
  assert.deepEqual(handles,[java+'Drive.entry',go+'Device.fd'])
  assert.deepEqual(facts.accesses,[])
  for (const [file,main,helper,target,kinds] of [
    [go,'Act','feed','Device.fd',['VALUE_WRITE','VALUE_READ']],
    [java,'act','save','Drive.entry',['VALUE_READ','VALUE_WRITE']]
  ]) {
    const direct = reviews(facts,file+main), forwarded = reviews(facts,file+helper)
    assert.deepEqual(direct.map(u=>u.reason.code),kinds)
    assert.deepEqual(forwarded.map(u=>u.reason.code),['VALUE_WRITE'])
    assert.equal(forwarded[0].subject.parameter,true)
    for (const u of [...direct,...forwarded]) assert.deepEqual(u.evidence.flow.targets,[file+target])
  }
  assert.deepEqual(reviews(facts,java+'shadow'),[])
  assert.deepEqual(reviews(facts,java+'test'),[])
}))

test('Reassigned receivers, shadowed builtins and pattern variables are not field evidence',()=>inspect({
  'src/rebind.go':`package rebind
type Index struct { data map[int]int; count int }
func delete(m map[int]int, k int) {}
func (r *Index) swap(next *Index, k int) {
  delete(r.data, k)
  r, k = next, 0
  r.count++
}
`,
  'src/Mask.java':`class Mask {
  int count;
  String value;
  void select(Object o) {
    switch (o) { case String value -> use(value); default -> {} }
    if (o instanceof Point(int count, int y)) { use(count); }
    this.count++;
  }
}`
},facts=>{
  assert.deepEqual(access(facts,'src/rebind.go#swap'),[])
  assert(facts.calls.some(c=>c.to==='src/rebind.go#delete'))
  assert.deepEqual(access(facts,'src/Mask.java#select'),[['src/Mask.java#Mask.count','write','++']])
}))

test('Named collections use the unique declaration and a reassigned alias loses the old origin',()=>inspect({
  'src/types.go':'package names\ntype Table map[string]int\ntype List[T any] []T\n',
  'src/buffer.go':`package names
type Buffer struct { rows Table; items List[int]; fixed *[4]int; snapshot [4]int }
func (b *Buffer) change() {
  b.rows["a"]++
  var alias Table
  alias = b.rows
  alias["a"]++
  alias = make(Table)
  alias["b"]++
  b.items[0] = 1
  pass(b.fixed, b.snapshot)
}
func pass(v *[4]int, snapshot [4]int) int { v[0]--; snapshot[0]++; return snapshot[1] }
`,
  'src/Bucket.java':`import java.util.Map;
class Bucket {
  Map<Integer,Integer> items;
  void clear() {
    Map<Integer,Integer> tmp;
    tmp = this.items;
    tmp.clear();
    tmp = new java.util.HashMap<>();
    tmp.clear();
  }
}`
},async (facts,read)=>{
  const go = 'src/buffer.go#', fn = go+'change'
  assert.deepEqual(access(facts,fn),[
    [go+'Buffer.rows','write','[]++'],[go+'Buffer.items','write','[]=']
  ])
  assert.deepEqual(reviews(facts,fn).map(u=>u.reason.expression),['alias["a"]++'])
  assert.deepEqual(reviews(facts,go+'pass').map(u=>[u.reason.code,u.evidence.flow.targets]),[
    ['VALUE_WRITE',[go+'Buffer.fixed']],['VALUE_READ',[go+'Buffer.snapshot']]
  ])
  assert.deepEqual(reviews(facts,'src/Bucket.java#clear').map(u=>u.evidence.flow.targets),[['src/Bucket.java#Bucket.items']])
  const next = await read({'src/types.go':'package names\ntype Table map[string]int64\ntype List[T any] []T\n'})
  assert.notEqual(reviews(facts,fn)[0].evidence.flow.digest,reviews(next,fn)[0].evidence.flow.digest)
}))

test('Go named results shadow package functions and carry a closure through a bare return',()=>inspect({
  'src/result.go':`package results
func work(){}
func choose() (work func()) {
  work = func(){}
  work()
  return
}
func start(){ f := choose(); f() }
`
},facts=>{
  const file = 'src/result.go#'
  assert.deepEqual(facts.calls.map(c=>[c.from,c.to]),[[file+'start',file+'choose']])
  for (const name of ['choose','start']) {
    const u = facts.uncertainties.find(u=>u.enclosing===file+name && u.kind==='dynamic-dispatch')
    assert.deepEqual(u.evidence.flow.targets,[file+'choose.<lambda>@1'])
    assert.equal(u.evidence.candidateSetClosed,false)
  }
}))

for (const [file,source] of [
  ['src/later.go',`package later
type Queue struct{ pending int }
func live(){}
func (q *Queue) build() func(){ return func(){ q.pending++; live() } }
func pass(cb func()) func() { return func(){ cb() } }
func caller() { pass(live) }
`],
  ['src/Queue.java',`class Queue {
  int pending;
  static void live(){}
  Runnable build(){ return ()->{ pending++; live(); }; }
  static Runnable pass(Runnable cb) { return ()->cb.run(); }
  static void caller() { pass(Queue::live); }
}`]
]) test(file+' a closure has its own calls, state and captured callback inputs',()=>inspect({[file]:source},facts=>{
  const factory = file+'#build', closure = factory+'.<lambda>@1', target = file+'#live'
  assert.deepEqual(facts.calls.filter(c=>c.to===target).map(c=>c.from),[closure])
  assert(!facts.calls.some(c=>c.from===factory || c.to===closure))
  assert.deepEqual(access(facts,factory),[])
  assert.deepEqual(access(facts,closure),[[file+'#Queue.pending','write','++']])
  assert.match(facts.symbols.find(s=>s.id===closure).astDigest,/^[a-f0-9]{64}$/)
  assert(!Object.values(facts.exports).includes(closure))
  const u = facts.uncertainties.find(u=>u.enclosing===file+'#pass.<lambda>@1')
  assert.deepEqual(u.evidence.flow.targets,[target])
  assert.equal(u.evidence.flow.steps[0].to,file+'#pass')
}))

test('Go range and receive lvalues write fields, while receiver aliases and conditional copies remain open',()=>inspect({
  'src/fields.go':`package cases
type Pair struct { n int; values []int; index map[string]int }
func (p *Pair) collect(xs []int, ch chan int) {
  for p.n = range xs {}
  for _, p.values[0] = range xs {}
  select { case p.index["end"] = <-ch: default: }
  (*p).n++
  local := p
  local.n++
  local.index["a"]++
  local = new(Pair)
  local.n++
}
func (p Pair) maybe(flag bool) {
  if flag { p.index = map[string]int{}; p.index["new"]++ }
  p.index["final"]++
}
`
},facts=>{
  const file = 'src/fields.go#', key = file+'Pair.'
  assert.deepEqual(access(facts,file+'collect'),[
    [key+'n','write','='],[key+'values','write','[]='],[key+'index','write','[]='],[key+'n','write','++']
  ])
  assert.deepEqual(reviews(facts,file+'collect').map(u=>u.evidence.flow.targets),[[key+'n'],[key+'index']])
  assert.deepEqual(access(facts,file+'maybe'),[])
  assert.deepEqual(reviews(facts,file+'maybe').map(u=>u.reason.expression),['p.index["final"]++'])
}))

test('Only an unshadowed Java class supplies a static method or a method reference',()=>inspect({
  'src/Handler.java':'class Handler { static void fire(){} }',
  'src/Dynamic.java':'class Dynamic { void fire(){} }',
  'src/Router.java':`class Router {
  int count;
  static void dispatch(Runnable r){ r.run(); }
  void test() {
    Dynamic Handler = new Dynamic();
    Handler.fire();
    dispatch(Handler::fire);
    Router local = this;
    local.count++;
    local = new Router();
    local.count++;
  }
  static void exact(){ Handler.fire(); dispatch(Handler::fire); }
}`
},facts=>{
  const file = 'src/Router.java#', target = 'src/Handler.java#fire'
  assert.deepEqual(facts.calls.filter(c=>c.to===target).map(c=>c.from),[file+'exact'])
  assert.deepEqual(facts.functionInputs.filter(i=>i.target===target).map(i=>i.from),[file+'exact'])
  assert(facts.uncertainties.some(u=>u.enclosing===file+'test' && u.kind==='dynamic-dispatch'))
  assert.deepEqual(access(facts,file+'test'),[])
  assert.deepEqual(reviews(facts,file+'test').map(u=>u.evidence.flow.targets),[[file+'Router.count']])
}))

test('Static collection contracts require a declared standard type, a matching operation and arity',()=>inspect({
  'src/Book.java':`import java.util.Map;
class Book {
  static Fake receiver;
  static Map<String,Integer> table;
  static void run(){
    receiver.put("x",1);
    receiver.clear();
    table.put("x",1);
    table.clear();
    table.put("x");
    var alias = table;
    alias.clear();
  }
}`,
  'src/data.go':`package data
type Fake struct{}
func (r *Fake) clear() {}
var receiver Fake
func run() { receiver.clear() }
`
},facts=>{
  const java = 'src/Book.java#', go = 'src/data.go#'
  assert.deepEqual(access(facts,java+'run'),[[java+'table','write','put'],[java+'table','write','clear']])
  assert.deepEqual(reviews(facts,java+'run').map(u=>u.evidence.flow.targets),[[java+'table']])
  assert.deepEqual(access(facts,go+'run'),[])
  for (const file of [java,go]) assert(facts.uncertainties.some(u=>u.enclosing===file+'run' &&
    u.subject.targetSymbol===file+'receiver' && u.evidence.candidateSetClosed===false))
}))

test('Only an alias of an exact final Java collection allocation retains the direct contract',()=>inspect({
  'src/store/Types.java':`package store;
import java.util.*;
class Types {
  static final List<Integer> fixed = new ArrayList<>();
  static final List<Integer> indirect = acquire();
  static final List<Integer> derived = new ArrayList<>() { public void clear(){} };
  static List<Integer> mutable = new ArrayList<>();
  static List<Integer> acquire(){ return new ArrayList<>(); }
}`,
  'src/store/Use.java':`package store;
class Use {
  void edit() {
    var a = Types.fixed;
    a.add(3);
    a = Types.mutable;
    a.clear();
    var b = Types.indirect;
    var c = Types.derived;
    b.clear();
    c.clear();
  }
}`,
  'src/other/Map.java':'package other; class Map { void clear(){} }',
  'src/other/User.java':'package other; import java.util.*; class User { static Map m; void run(){m.clear();} }'
},facts=>{
  const field = 'src/store/Types.java#', fn = 'src/store/Use.java#edit'
  assert.deepEqual(access(facts,fn),[[field+'fixed','write','add']])
  assert.deepEqual(reviews(facts,fn).map(u=>u.evidence.flow.targets),[
    [field+'mutable'],[field+'indirect'],[field+'derived']
  ])
  assert.deepEqual(access(facts,'src/other/User.java#run'),[])
}))

test('Java expression lambdas own their reads and returned functions are open invocation candidates',()=>inspect({
  'src/Returned.java':`import java.util.function.Supplier;
class Returned {
  int total;
  static void act(){}
  Supplier<Integer> view(){ return () -> total; }
  static Runnable make(){ return () -> act(); }
  static void launch(){ Runnable r = make(); r.run(); }
}`
},facts=>{
  const file = 'src/Returned.java#'
  assert.deepEqual(access(facts,file+'view'),[])
  assert.deepEqual(access(facts,file+'view.<lambda>@1'),[[file+'Returned.total','read','.']])
  assert.deepEqual(facts.calls.map(c=>[c.from,c.to]),[
    [file+'make.<lambda>@1',file+'act'],[file+'launch',file+'make']
  ])
  const u = facts.uncertainties.find(u=>u.enclosing===file+'launch')
  assert.equal(u.evidence.flow.role,'invoke')
  assert.deepEqual(u.evidence.flow.targets,[file+'make.<lambda>@1'])
  assert.deepEqual(u.evidence.flow.steps.map(s=>s.kind),['result'])
}))

for (const [file,source] of [
  ['src/setup.go',`package hooks
func first(){}
func next(){}
var hook = func(){ first() }
var unset func()
func replace(){ hook = func(){ next() }; unset = next }
func fire(){ hook() }
func other(){ unset() }
`],
  ['src/Setup.java',`class Setup {
  static void first(){}
  static void next(){}
  static Runnable hook = () -> first();
  static Runnable unset;
  static void replace(){ hook = () -> next(); unset = Setup::next; }
  static void fire(){ hook.run(); }
  static void other(){ unset.run(); }
}`]
]) test(file+' callback initialization and replacement supply candidates without executing either body',()=>
  inspect({[file]:source},facts=>{
    const initial = file+'#hook.<lambda>@1', updated = file+'#replace.<lambda>@1'
    assert.deepEqual(facts.calls.map(c=>[c.from,c.to]),[[initial,file+'#first'],[updated,file+'#next']])
    const targets = name=>facts.uncertainties.find(u=>u.enclosing===file+'#'+name).evidence.flow.targets
    assert.deepEqual(targets('fire'),[initial,updated])
    assert.deepEqual(targets('other'),[file+'#next'])
  }))
