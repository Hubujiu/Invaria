import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const inspect = (files,check)=>fixture(files, async (root,put)=>{
  const run = (op,args={})=>bus.dispatch(op,args,{root})
  const read = async (changes={},options={})=>{
    put(changes)
    const sync = await run('sync',options)
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,sync}
  }
  return check((await read()).facts,read,run)
})
const access = (f,id)=>f.accesses.filter(a=>a.from===id).map(a=>[a.binding,a.kind,a.method])
const open = (f,id)=>f.uncertainties.filter(u=>u.enclosing===id && u.reason.code.startsWith('VALUE_'))
const flow = (f,id)=>f.uncertainties.filter(u=>u.enclosing===id && u.evidence.flow?.role==='invoke')
const ops = (f,id)=>open(f,id).map(u=>[u.reason.expression,u.subject.effectBound,u.evidence.flow.targets])

test('C# member slots distinguish owners, first assignments, lexical shadows and other instances',()=>inspect({
  'src/Cell.cs':`namespace Space;
class Cell {
  int size, level = 1;
  private int[] items;
  int View => size;
  Cell(int size) { this.size = size; items = new int[size]; this.size = 3; level = 2; }
  void Change(int size, Cell other) {
    size++; ++this.size; this.items[0] += size;
    other.size++;
    var self = this; self.size++;
    object unknown = null; unknown.size++;
    string token = nameof(this.size);
    var report = () => this.size++;
  }
  int Read() {
    { int size = 0; size++; }
    foreach (int size in items) Use(size);
    return size;
  }
  class Inner { private int size; void Change() { this.size--; } }
}`
},f=>{
  const file = 'src/Cell.cs#', size = file+'Cell.size', change = file+'Cell.Change'
  assert.deepEqual(f.symbols.filter(s=>s.slot).map(s=>s.slot),[
    {owner:'Space.Cell',member:'size',kind:'value'},
    {owner:'Space.Cell',member:'level',kind:'value'},
    {owner:'Space.Cell',member:'items',kind:'collection'},
    {owner:'Space.Cell.Inner',member:'size',kind:'value'}
  ])
  for (const s of f.symbols.filter(s=>s.slot)) {
    assert(!Object.values(f.exports).includes(s.id))
    assert.match(s.astDigest,/^[a-f0-9]{64}$/)
  }
  assert.deepEqual(access(f,file+'Cell.<init>'),[[size,'write','='],[file+'Cell.level','write','=']])
  assert.deepEqual(access(f,change),[[size,'write','++'],[file+'Cell.items','write','[]+=']])
  assert.deepEqual(ops(f,change),[['other.size++','may-write',[size]],['self.size++','may-write',[size]]])
  assert.deepEqual(access(f,change+'.<lambda>@1'),[[size,'write','++']])
  assert.deepEqual(access(f,file+'Read'),[[file+'Cell.items','read','.'],[size,'read','.']])
  assert.deepEqual(access(f,file+'Cell.get_View'),[[size,'read','.']])
  assert.deepEqual(access(f,file+'Cell.Inner.Change'),[[file+'Cell.Inner.size','write','--']])
}))

test('C# collection effects require a declared standard type, a supported member and the right arity',()=>inspect({
  'src/Basket.cs':`using System.Collections.Generic;
using Rows = System.Collections.Generic.Dictionary<string, int>;
namespace Catalog {
  class Basket {
    Rows rows = new();
    readonly List<int> values = new();
    IReadOnlyList<int> snapshot;
    Fake mock;
    void Update() {
      rows.Add("x", 1);
      rows.Add("x");
      rows["x"]++;
      var count = values.Count;
      var copy = values;
      copy.Clear();
      copy = new();
      copy.Add(1);
      int first = snapshot[0];
      snapshot.Clear();
      mock.Add(1); mock.Clear();
      mock[0] = 3;
    }
    void Mask(object arg) {
      if (arg is Fake rows) rows.Clear();
      foreach (var values in new Fake[2]) values.Clear();
      this.rows.Clear();
    }
  }
}
namespace Other {
  class List<T> { public void Add(T value) {} }
  class FakeBag {
    List<int> values;
    void FakeAdd(){ values.Add(1); }
  }
}`
},f=>{
  const file = 'src/Basket.cs#', rows = file+'Basket.rows', values = file+'Basket.values'
  assert.deepEqual(f.accesses,[])
  assert.deepEqual(ops(f,file+'Update'),[
    ['rows.Add("x", 1)','may-write',[rows]],['rows["x"]++','may-write',[rows]],
    ['values.Count','may-read',[values]],['copy.Clear()','may-write',[values]],
    ['snapshot[0]','may-read',[file+'Basket.snapshot']]
  ])
  assert.deepEqual(ops(f,file+'Mask'),[['this.rows.Clear()','may-write',[rows]]])
  assert.deepEqual(open(f,file+'FakeAdd'),[])
  assert.equal(f.symbols.find(s=>s.id===file+'FakeBag.values').slot.kind,'value')
  for (const u of open(f,file+'Update')) {
    assert.equal(u.evidence.candidateSetClosed,false)
    assert.equal(u.evidence.flow.declared,true)
    assert.equal(u.evidence.flow.open,true)
  }
}))

test('C# declared instance methods, parameter order and method results stay open across files',()=>inspect({
  'src/Engine.cs':`using System;
using System.Collections.Generic;
namespace App;
public class Engine {
  public virtual List<int> Forward(List<int> data, Action run) {
    run.Invoke();
    return data;
  }
  public static void Reset(List<int> data) { data.Clear(); }
}`,
  'src/Client.cs':`using System.Collections.Generic;
using Worker = App.Engine;
namespace App;
public class Client {
  List<int> queue = new();
  void Visit() { queue.Add(1); }
  void Call(Worker engine) {
    var next = engine.Forward(run: this.Visit, data: queue);
    Worker.Reset(next);
  }
  void Skip(dynamic engine) { engine.Forward(queue, Visit); }
  void Fake(object engine) { engine.Forward(queue, Visit); }
}`
},f=>{
  const call = 'src/Client.cs#Call', visit = 'src/Client.cs#Visit', data = 'src/Client.cs#Client.queue'
  const forward = 'src/Engine.cs#Forward', reset = 'src/Engine.cs#Reset'
  assert.deepEqual(f.calls.map(c=>[c.from,c.to]),[[call,reset]])
  const [candidate] = flow(f,call)
  assert.deepEqual(candidate.evidence.flow.targets,[forward])
  assert.equal(candidate.evidence.flow.declared,true)
  assert.deepEqual(flow(f,forward)[0].evidence.flow.targets,[visit])
  assert.deepEqual(f.functionInputs.filter(i=>i.from===call).map(i=>[i.index,i.target,i.declared]),[[1,visit,true]])
  const [u] = open(f,reset)
  assert.deepEqual(u.evidence.flow.targets,[data])
  assert.equal(u.subject.parameter,true)
  assert.deepEqual(u.evidence.flow.steps.map(s=>[s.kind,s.index]),[['argument',0],['result',undefined],['argument',0]])
  assert.equal(u.evidence.flow.steps.at(-1).declared,true)
  assert.deepEqual(f.accesses,[])
  for (const fn of ['Skip','Fake']) assert.deepEqual(flow(f,'src/Client.cs#'+fn),[])
}))

test('C# delegate stores and keyed callbacks explain an invocation without running the stored body',()=>inspect({
  'src/Hooks.cs':`using System;
using System.Collections.Generic;
class Hooks {
  delegate void Handler();
  static void Start() {}
  void Finish() {}
  Handler hook;
  Action delayed = () => Start();
  Dictionary<string, Action> routes = new();
  Action Make() => () => this.Finish();
  void Set(){
    this.hook = Finish;
    routes["go"] = Start;
    routes["stop"] = Finish;
  }
  void Fire() {
    hook?.Invoke();
    routes["go"]();
    delayed();
    var action = Make();
    action();
    action.Equals(null);
  }
  void Run(Action callback) {
    void Local() { callback(); }
    Local();
  }
  void Dispatch() { Run(Start); }
}`
},f=>{
  const file = 'src/Hooks.cs#', start = file+'Start', finish = file+'Finish'
  const literal = file+'Make.<lambda>@1', delayed = file+'Hooks.delayed.<lambda>@1'
  assert.deepEqual(f.calls.map(c=>[c.from,c.to]),[[delayed,start],[file+'Run',file+'Run.<local>.Local@1']])
  assert.deepEqual(flow(f,file+'Fire').map(u=>u.evidence.flow.targets),[
    [finish],[start],[delayed],[file+'Make'],[literal]
  ])
  assert.deepEqual(flow(f,file+'Fire')[1].evidence.flow.steps.map(s=>[s.kind,s.selected]),[['store',true]])
  assert.equal(flow(f,file+'Fire').at(-1).evidence.flow.steps[0].kind,'result')
  assert.deepEqual(flow(f,literal)[0].evidence.flow.targets,[finish])
  assert.deepEqual(flow(f,file+'Run.<local>.Local@1')[0].evidence.flow.targets,[start])
  assert(!f.calls.some(c=>c.to===literal || c.to===delayed || c.to===finish))
}))

test('C# System.IO preserves file and directory identities, argument roles and anonymous literals',()=>inspect({
  'src/Store.cs':`using System.IO;
using Disk = System.IO.File;
namespace Demo;
class Store {
  string root, source, target;
  FileStream stream;
  string Child() => Path.Combine(root, "next");
  static void Save(string path) { Disk.WriteAllText(path, "data"); }
  void Write() {
    Save(Child());
    Disk.Copy(destFileName: target, sourceFileName: source);
    global::System.IO.File.Delete(source);
    Directory.CreateDirectory(root);
    stream.WriteByte(1);
    var fd = File.OpenRead(source);
    fd.ReadByte();
    File.Delete("literal");
  }
  void Pretend(Mock File, Mock Disk) {
    File.Delete(source);
    Disk.WriteAllText(source, "no");
    System.IO.File.Delete(source, target);
  }
}
class Hidden<File> {
  string path;
  void Mask() { File.Delete(path); }
}`
},f=>{
  const file = 'src/Store.cs#', root = file+'Store.root::directory', source = file+'Store.source::file'
  const target = file+'Store.target::file', stream = file+'Store.stream'
  assert.deepEqual(f.resources.map(r=>r.id).sort(),[root,source,target])
  assert.equal(f.symbols.find(s=>s.id===stream).slot.kind,'file')
  assert.deepEqual(ops(f,file+'Save'),[['Disk.WriteAllText(path, "data")','may-write',[root]]])
  const uses = open(f,file+'Write')
  assert.deepEqual(uses.map(u=>[u.subject.effectBound,u.evidence.flow.targets]),[
    ['may-read',[source]],['may-write',[target]],['may-write',[source]],['may-write',[root]],
    ['may-write',[stream]],['may-read',[source]],['may-read',[source]],['may-write',[]]
  ])
  assert(uses[0].evidence.argumentSite.column>uses[1].evidence.argumentSite.column)
  assert(uses.every(u=>u.evidence.argumentSite && u.evidence.flow.open))
  assert.deepEqual(open(f,file+'Pretend'),[])
  assert.deepEqual(open(f,file+'Mask'),[])
  assert.deepEqual(f.accesses,[])
}))

test('C# static operations keep exact aliases separate from rebound, replaced or untyped receivers',()=>inspect({
  'src/Log.cs':`using System.Collections.Generic;
class Log {
  public static Dictionary<string,int> table = new();
  static readonly List<int> locked = new();
  static Custom fake;
  static void Replace() { table = new(); }
  static void Work(){
    var t = table;
    t["entry"] = 1;
    var old = table;
    Replace();
    old.Clear();
    var local = locked;
    Replace();
    local.Add(1);
    local = new();
    local.Clear();
    fake.Clear();
    fake.Add(1);
    table.Add("missing");
  }
}`
},f=>{
  const file = 'src/Log.cs#'
  assert.deepEqual(access(f,file+'Work'),[[file+'table','write','[]='],[file+'locked','write','Add']])
  assert.deepEqual(ops(f,file+'Work'),[['old.Clear()','may-write',[file+'table']]])
  assert.deepEqual(f.calls.map(c=>c.to),[file+'Replace',file+'Replace'])
}))

test('C# partial declarations invalidate a reviewed access when a constructor default changes',()=>{
  const decl = 'src/Queue.cs', work = 'src/Worker.cs'
  const source = `using System.Collections.Generic;
namespace Jobs;
partial class Queue {
  List<int> pending;
  Queue(int size=2) { pending = new List<int>(size); }
}`
  const from = work+'#Push', target = decl+'#Queue.pending'
  const rule = {id:'append',from,expression:'this.pending.Add(3)',kind:'write',target,complete:true,
    evidence:[from],rationale:'The test supplies this instance.'}
  return inspect({[decl]:source,[work]:'namespace Jobs; partial class Queue { void Push(){this.pending.Add(3);} }',
    'invaria.bindings.json':{version:1,bindings:[rule]}},async(f,read,run)=>{
    const [issue] = open(f,from)
    assert.deepEqual(issue.evidence.flow.targets,[target])
    assert.deepEqual(f.accesses,[])
    const {generationId,reviewDigest} = await run('bindings preview')
    await run('bindings import',{generationId,reviewDigest})
    const effects = ()=>run('effects',{start:from})
    assert.equal((await effects()).truth,'true')
    assert.equal((await effects()).staticTruth,'unknown')
    assert.deepEqual((await read({[decl]:'\n'+source})).sync.stale,[])
    const next = await read({[decl]:source.replace('size=2','size=4')})
    assert.deepEqual(next.sync.stale,[issue.id])
    assert.equal((await effects()).truth,'unknown')
    assert.equal(next.sync.factsSha,(await read({},{full:true})).sync.factsSha)
    const dup = await read({'src/Conflict.cs':'namespace Jobs; class Queue { int pending; }'})
    assert(!dup.facts.symbols.some(s=>s.slot?.owner==='Jobs.Queue'))
    assert.deepEqual(dup.facts.accesses,[])
  })
})

test('C# top-level calls supply constructor callbacks, overloads and wrong arities stay unbound',()=>inspect({
  'src/App.cs':`using System;
using System.Collections.Generic;
var worker = new Worker(Hooks.Emit);
worker.Fire();
Hooks.Choose(Hooks.Emit);
Hooks.Run(Hooks.WithArg);
class Worker {
  Action done;
  Dictionary<string, Action> handlers = new();
  public Worker(Action cb) { done = cb; }
  public void Fire() {
    done();
    handlers.Add("emit", Hooks.Emit);
    handlers["emit"]();
  }
}
class Hooks {
  public static void Emit() {}
  public static void WithArg(int n) {}
  public static void Choose(Action first) { first(); }
  public static void Choose(Action<int> second) { second(1); }
  public static void Run(Action cb) { cb(); }
}`
},f=>{
  const file = 'src/App.cs#', emit = file+'Emit'
  assert.deepEqual(flow(f,file+'<module>').map(u=>u.evidence.flow.targets),[
    [file+'Worker.<init>'],[file+'Fire']
  ])
  const [done,keyed] = flow(f,file+'Fire')
  assert.deepEqual(done.evidence.flow.targets,[emit])
  assert.deepEqual(done.evidence.flow.steps.map(s=>s.kind),['store','argument'])
  assert.deepEqual(keyed.evidence.flow.targets,[emit])
  assert.equal(keyed.evidence.flow.steps[0].selected,true)
  assert.deepEqual(access(f,file+'Worker.<init>'),[])
  for (const symbol of ['Run','Hooks.Choose@1','Hooks.Choose@2']) assert.deepEqual(flow(f,file+symbol),[])
  assert(!f.calls.some(c=>c.to===emit || c.to===file+'WithArg'))
}))

test('C# namespace imports and API aliases are lexical and contribute to incremental evidence',()=>{
  const file = 'src/Bindings.cs', source = `namespace East {
  using Disk = System.IO.File;
  using Numbers = System.Collections.Generic.List<int>;
  class Board {
    Numbers data;
    string path;
    void Go() { data.Clear(); Disk.Delete(path); }
  }
}
namespace West {
  using Disk = Mock.File;
  class Board {
    Numbers data;
    string path;
    void Skip() { data.Clear(); Disk.Delete(path); }
  }
}`
  return inspect({[file]:source},async(f,read)=>{
    const go = file+'#Go', data = file+'#East.Board.data', path = file+'#East.Board.path::file'
    assert.deepEqual(ops(f,go),[['data.Clear()','may-write',[data]],['Disk.Delete(path)','may-write',[path]]])
    assert.deepEqual(open(f,file+'#Skip'),[])
    const digest = x=>open(x,go)[0].evidence.flow.digest
    const trivia = await read({[file]:source.replace('List<int>','List< /* note */ int >')})
    assert.equal(digest(trivia.facts),digest(f))
    const edit = await read({[file]:source.replace('List<int>','List<long>')})
    assert.notEqual(digest(edit.facts),digest(f))
    const masked = await read({[file]:source.replace('System.IO.File','Mock.File').replace('System.Collections.Generic','Mock')})
    assert.deepEqual(ops(masked.facts,go),[])
    assert.deepEqual(masked.facts.resources,[])
    assert.equal(masked.sync.factsSha,(await read({},{full:true})).sync.factsSha)
  })
})

test('C# chained dispatches on one line have independent invocation evidence',()=>inspect({
  'src/Channel.cs':`using System;
class Channel {
  void Touch(){}
  Action Get() => Touch;
  Channel Self() => this;
  void Run() { Get()(); Self().Touch(); }
}`
},f=>{
  const file = 'src/Channel.cs#'
  const invoked = flow(f,file+'Run')
  assert.deepEqual(invoked.map(u=>u.evidence.flow.targets),[
    [file+'Get'],[file+'Touch'],[file+'Self'],[file+'Touch']
  ])
  assert.equal(new Set(invoked.map(u=>u.site.column)).size,4)
  assert.deepEqual(invoked[1].evidence.flow.steps.map(s=>s.kind),['result'])
  assert.deepEqual(f.calls,[])
}))
