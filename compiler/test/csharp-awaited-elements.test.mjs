import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/Book.cs', factory = 'src/Jobs.cs'
const id = name=>file+'#'+name
const operations = (facts,name)=>facts.uncertainties.filter(u=>u.enclosing===id(name) && u.reason.code==='VALUE_WRITE')
const examples = `using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Library;
partial class Book {
  readonly List<Entry> store = new();
  static readonly List<Entry> shared = new();
  public async Task Save(int i){
    var x = await Load(i).ConfigureAwait(false);
    var copy = x;
    store.Insert(i, copy);
    var y = await (Read(i));
    shared.Add(y);
    var pending = Read(i);
    store.Add(await pending.ConfigureAwait(continueOnCapturedContext:true));
  }
  public async Task External(int i) {
    var x = await ExternalJobs.Get(i).ConfigureAwait(false);
    var y = await Another(i);
    store.Add(x); store.Add(y);
  }
  public async Task Delegates(Func<Task<Entry>> first, Func<Task<Wrong>> wrong) {
    var x = await first().ConfigureAwait(false);
    store.Add(x); store.Add(await first.Invoke());
    store.Add(first()); store.Add(await wrong());
  }
  public async Task Skip(int i, dynamic d, Task<dynamic> late, Task<Wrong> wrong) {
    var x = await d.Get(i).ConfigureAwait(false);
    var y = await Load(d).ConfigureAwait(false);
    var pending = Load(d);
    var z = await pending;
    store.Add(x); store.Add(y); store.Add(z);
    store.Add(await late); store.Add(await wrong.ConfigureAwait(false));
    store.Add(Load(i)); store.Add(await Load(i).ConfigureAwait(d));
    store.Add(await Load(i).ConfigureAwait<string>(false));
    store.Add(await Load(i).ConfigureAwait(wrong:false));
    store.Add(await Load(i).ConfigureAwait(0));
  }
}`
const impl = `using System.Threading.Tasks;
using Library;
partial class Book {
  Task<Entry> Load(int i) => null;
  ValueTask<Entry> Read(int i) => default;
}`

test('C# awaited factories keep item evidence apart from task handles, dynamic calls and unrelated return types',
  ()=>fixture({[file]:examples,[factory]:impl},async(root,put)=>{
    const run = (op,args={})=>bus.dispatch(op,args,{root})
    const scan = async(code)=>{
      put({[factory]:code})
      const sync = await run('sync')
      const {facts} = await run('facts')
      assert.deepEqual(facts.parseErrors,[])
      return {sync,facts}
    }
    const {facts} = await scan(impl)
    assert.deepEqual(operations(facts,'Save').map(u=>u.reason.expression),[
      'store.Insert(i, copy)','shared.Add(y)','store.Add(await pending.ConfigureAwait(continueOnCapturedContext:true))'])
    assert.deepEqual(operations(facts,'External').map(u=>u.reason.expression),['store.Add(x)','store.Add(y)'])
    assert.deepEqual(operations(facts,'Delegates').map(u=>u.reason.expression),['store.Add(x)','store.Add(await first.Invoke())'])
    assert.deepEqual(operations(facts,'Skip'),[])
    const targets = async view=>(await run('effects',{start:id('Save'),kind:'write',view})).items.map(r=>r.binding).sort()
    assert.deepEqual(await targets('possible'),[id('Book.store'),id('shared')])
    assert.deepEqual(await targets('confirmed'),[])
    const [edge] = operations(facts,'Save')
    await run('uncertainty dismiss',{id:edge.id,rationale:'Review the factory under this return declaration.'})
    const moved = await scan('\n'+impl)
    assert.deepEqual(moved.sync.stale,[])
    const changed = await scan(impl.replace('Task<Entry> Load','ValueTask<Entry> Load').replace('=> null','=> default'))
    assert(changed.sync.stale.includes(edge.id))
    assert.equal(changed.sync.factsSha,(await run('sync',{full:true})).factsSha)
    const wrong = await scan(impl.replaceAll('Task<Entry>','Task<Wrong>'))
    assert.deepEqual(operations(wrong.facts,'Save'),[])
    assert.deepEqual(await targets('possible'),[])
    assert.equal(wrong.sync.factsSha,(await run('sync',{full:true})).factsSha)
  }))

test('C# a local Task namesake or an awaited argument cannot manufacture a BCL overload selection',
  ()=>fixture({[file]:`using System.Collections.Generic;
    using Real = System.Threading.Tasks;
    class Task<T>{}
    class Item{}
    class Book {
      static readonly List<Item> data = new();
      static Task<Item> Fake()=>null;
      static Real.Task<Item> Read()=>null;
      static void Pick(){}
      static void Pick(Item x){data.Clear();}
      static async Real.Task Run(){
        var wrong=await Fake();
        var item=await Read();
        data.Add(wrong); data.Add(item); Pick(item);
      }
    }`},async root=>{
    await bus.dispatch('sync',{},{root})
    const {facts} = await bus.dispatch('facts',{},{root})
    assert.deepEqual(facts.parseErrors,[])
    assert.deepEqual(operations(facts,'Run').map(u=>u.reason.expression),['data.Add(item)'])
    assert.deepEqual(facts.calls.filter(c=>c.from===id('Run')).map(c=>c.to),[id('Fake'),id('Read')])
    assert(!facts.accesses.some(a=>a.from===id('Run')))
  }))
