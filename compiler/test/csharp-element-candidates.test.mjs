import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/Book.cs'
const id = name=>file+'#'+name
const operations = (f,name)=>f.uncertainties.filter(u=>u.enclosing===id(name) && u.reason.code.startsWith('VALUE_'))
const calls = (f,name)=>f.uncertainties.filter(u=>u.enclosing===id(name) && u.evidence.flow?.role==='invoke')
  .flatMap(u=>u.evidence.flow.targets)
function inspect(code,verify,extra={}) {
  return fixture({[file]:code,...extra},async(root,put)=>{
    const run = (op,args={})=>bus.dispatch(op,args,{root})
    const read = async(changes={})=>{
      put(changes)
      const sync = await run('sync')
      const {facts} = await run('facts')
      assert.deepEqual(facts.parseErrors,[])
      return {facts,sync}
    }
    const effects = (name,kind,view='possible')=>run('effects',{start:id(name),view,kind}).then(r=>r.items)
    return verify((await read()).facts,{read,run,effects})
  })
}

test('C# missing item declarations and inferred factory values retain only open BCL operations',()=>inspect(`
  using System.Collections.Generic;
  using Library;
  class Book {
    readonly List<Entry> data = new();
    static readonly List<Entry> shared = new();
    Entry[] output;
    void Add(Entry e) { data.Add(e); }
    void Other(Entry e) {
      shared.Add(e);
      var x = Make();
      var y = x;
      data.Insert(item:y, index:0);
      data.Remove(Factory.Create());
      data.Contains(x);
      data.CopyTo(output);
    }
    void Select(){}
    void Select(Entry e){data.Clear();}
    void Run(Entry e){Add(e);Select(e);}
  }`,async(f,{effects})=>{
    const target = id('Book.data')
    assert.deepEqual(calls(f,'Run'),[id('Add')])
    assert.deepEqual(operations(f,'Other').map(u=>[u.reason.expression,u.subject.effectBound,...u.evidence.flow.targets]).sort(),[
      ['shared.Add(e)','may-write',id('shared')],
      ['data.Insert(item:y, index:0)','may-write',target],['data.Remove(Factory.Create())','may-write',target],
      ['data.Contains(x)','may-read',target],['data.CopyTo(output)','may-read',target],
      ['data.CopyTo(output)','may-write',id('Book.output')]
    ].sort())
    assert.deepEqual((await effects('Run','write')).map(r=>r.binding),[target])
    assert.deepEqual(await effects('Run','write','confirmed'),[])
    assert.deepEqual(f.accesses,[])
    assert(operations(f,'Other').every(u=>!u.evidence.candidateSetClosed))
  }))

test('C# unrelated named elements, dynamic values and explicit extension invocations cannot supply a list operation',()=>inspect(`
  using System.Collections.Generic;
  using Library;
  class Wrong {}
  static class Extra {
    public static void Add(this List<Entry> source, Wrong x){}
    public static void Insert<T>(this List<Entry> source, int index, T item){}
  }
  class Book {
    List<Entry> data;
    List<dynamic> late;
    dynamic service;
    void Skip(Entry x, Other y, Wrong z, dynamic receiver, dynamic arg) {
      data.Add(y); data.Add(z); data.Add(new Wrong()); data.Add(0); data.Add("x");
      data.Add(arg); data.Add(receiver.Get()); data.Add(Factory.Get(arg));
      data.Add(this.service.Get()); data.Add(receiver.Api.Get());
      var d = receiver.Get(); data.Add(d); late.Add(x);
      data.Insert<Entry>(0, x); Extra.Add(data,z); data.Insert(arg, x);
      data.Insert(Factory.Index(), x); data.Add(wrong:x); data.Add(ref x);
      var e = Factory.Make(); e = z; data.Add(e);
    }
  }`,f=>{
    assert.deepEqual(operations(f,'Skip'),[])
    assert.deepEqual(f.accesses,[])
    assert.deepEqual(f.calls.map(c=>[c.from,c.to]),[[id('Skip'),id('Add')]])
  }))

test('C# an observed base path admits only a possible item conversion and participates in review invalidation',()=>{
  const types = 'src/Types.cs'
  const decl = 'class Entry {} class Leaf : Mid {} class Mid : Entry {} class Other {}'
  return inspect(`
    using System.Collections.Generic;
    class Book {
      static readonly List<Entry> data = new();
      static void Choose(){}
      static void Choose(Entry e){}
      static void Save(Leaf x, Other y){data.Add(x);data.Add(y);Choose(x);}
      static void Exact(Entry e){data.Add(e);Choose(e);}
    }`,async(f,{read,run,effects})=>{
      const [edge] = operations(f,'Save')
      assert.deepEqual(operations(f,'Save').map(u=>u.reason.expression),['data.Add(x)'])
      assert.deepEqual(f.calls.map(c=>[c.from,c.to]),[[id('Exact'),id('Book.Choose@2')]])
      assert.deepEqual(f.accesses.map(a=>[a.from,a.binding]),[[id('Exact'),id('data')]])
      assert.deepEqual((await effects('Save','write')).map(r=>r.binding),[id('data')])
      await run('uncertainty dismiss',{id:edge.id,rationale:'Review this base path only.'})
      const moved = await read({[types]:'// comment\n'+decl})
      assert.deepEqual(moved.sync.stale,[])
      const deeper = await read({[types]:decl.replace('Mid : Entry','Mid : Hop {} class Hop : Entry')})
      assert(deeper.sync.stale.includes(edge.id))
      assert.equal(deeper.sync.factsSha,(await run('sync',{full:true})).factsSha)
      const unrelated = await read({[types]:decl.replace('Mid : Entry','Mid')})
      assert.deepEqual(operations(unrelated.facts,'Save'),[])
      assert.deepEqual(await effects('Save','write'),[])
      assert.equal(unrelated.sync.factsSha,(await run('sync',{full:true})).factsSha)
    },{[types]:decl})
})

test('C# explicit non-generic enumeration forwards to the public method without executing the iterator',()=>inspect(`
  using System.Collections;
  using System.Collections.Generic;
  using Library;
  class Book : IEnumerable<Entry> {
    readonly List<Entry> rows = new();
    public IEnumerator<Entry> GetEnumerator() => rows.GetEnumerator();
    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
    void Open(){var it = GetEnumerator();}
    static int count;
    static IEnumerator<Entry> Later(){count++;yield return default;}
    static void Create(){var it = Later();}
    static void Step(){Later().MoveNext();}
  }`,async(f,{effects})=>{
    const publicName = 'Book.GetEnumerator@1', iface = 'Book.GetEnumerator@2'
    assert.deepEqual(calls(f,iface),[id(publicName)])
    assert.deepEqual(calls(f,'Open'),[id(publicName)])
    assert.deepEqual(calls(f,publicName),[])
    for (const name of [publicName,iface,'Open']) {
      assert.deepEqual((await effects(name,'read')).map(r=>r.binding),[id('Book.rows')])
      assert.deepEqual(await effects(name,'write'),[])
    }
    assert.deepEqual(await effects('Create','write'),[])
    assert.deepEqual((await effects('Step','write')).map(r=>r.binding),[id('count')])
  }))
