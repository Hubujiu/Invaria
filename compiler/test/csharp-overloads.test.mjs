import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/Port.cs'
const id = name=>file+'#'+name
const flows = (f,from,role)=>f.uncertainties.filter(u=>u.enclosing===from && u.evidence.flow?.role===role)
const calls = (f,from)=>flows(f,from,'invoke').flatMap(u=>u.evidence.flow.targets)
const operations = (f,from)=>flows(f,from,'receiver').filter(u=>u.reason.code.startsWith('VALUE_'))
const access = (f,from)=>operations(f,from).map(u=>[u.subject.effectBound,...u.evidence.flow.targets])
const inspect = (sources,verify)=>fixture(typeof sources==='string' ? {[file]:sources} : sources,async(root,put)=>{
  const run = (op,args={})=>bus.dispatch(op,args,{root})
  const read = async (changes={})=>{
    put(changes)
    const sync = await run('sync')
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,sync}
  }
  const effects = (start,kind,view='possible')=>run('effects',{start,view,kind}).then(r=>r.items)
  return verify((await read()).facts,{run,read,effects})
})

test('C# fixed arity links an internal overload across partial declarations and rechecks its body',()=>{
  const impl = 'src/Worker.cs'
  const a = `using System.Collections.Generic;
    namespace Example;
    partial class Port<T> {
      List<T> values = new();
      public void Reset() => Reset(false);
      public void Run(){this.Reset();}
    }`
  const b = `namespace Example;
    partial class Port<T> {
      private void Reset(bool all){values.Clear();}
    }`
  return inspect({[file]:a,[impl]:b},async(f,{read,run,effects})=>{
    const outer = id('Reset@1'), inner = impl+'#Reset@2', target = id('Port.values')
    assert.deepEqual(calls(f,id('Run')),[outer])
    assert.deepEqual(calls(f,outer),[inner])
    assert.deepEqual(access(f,inner),[['may-write',target]])
    assert.deepEqual(f.calls,[])
    assert.deepEqual(f.accesses,[])
    const [edge] = flows(f,outer,'invoke')
    assert.equal(edge.site.column,a.split('\n')[edge.site.line-1].indexOf('Reset(false)')+1)
    assert(edge.evidence.flow.declared && !edge.evidence.candidateSetClosed)
    const [write] = await effects(id('Run'),'write')
    assert.equal(write.binding,target)
    assert.equal(write.hypotheses.length,3)
    assert.deepEqual(await effects(id('Run'),'write','confirmed'),[])
    await run('uncertainty resolve',{id:edge.id,to:inner,rationale:'Select the private member in this fixture.'})
    const moved = await read({[impl]:'\n'+b})
    assert.deepEqual(moved.sync.stale,[])
    const changed = await read({[impl]:b.replace('Clear()','RemoveAt(0)')})
    assert(changed.sync.stale.includes(edge.id))
    assert.equal(changed.sync.factsSha,(await run('sync',{full:true})).factsSha)
    const extra = 'src/ZExtra.cs'
    const ambiguous = await read({[extra]:'namespace Example; partial class Port<T>{void Reset(bool all, int count=0){} }'})
    assert.deepEqual(calls(ambiguous.facts,outer),[])
    assert.deepEqual(await effects(id('Run'),'write'),[])
    assert.equal(ambiguous.sync.factsSha,(await run('sync',{full:true})).factsSha)
    const restored = await read({[extra]:null,[impl]:b})
    assert.deepEqual(calls(restored.facts,outer),[inner])
    assert.equal((await effects(id('Run'),'write'))[0].hypotheses.length,3)
    assert.equal(restored.sync.factsSha,(await run('sync',{full:true})).factsSha)
  })
})

test('C# overload selection preserves named parameter roles and separates the effects of two entry points',()=>inspect(`
  using System.Collections.Generic;
  class Port {
    static List<int> red, blue;
    static int[] left, right;
    static void Send() {}
    static void Send(List<int> source, int[] output){source.CopyTo(output,0);}
    static void First(){Send(output:left, source:red);}
    static void Second(){Send(blue, right);}
  }`,async(f,{effects})=>{
    const send = id('Port.Send@2')
    assert.deepEqual(f.calls.map(c=>[c.from,c.to]),[[id('First'),send],[id('Second'),send]])
    const rows = operations(f,send)
    assert.deepEqual(rows.map(u=>[u.subject.effectBound,u.evidence.flow.parameter.index]).sort(),
      [['may-read',0],['may-write',1]])
    for (const [name,read,write] of [['First','red','left'],['Second','blue','right']]) {
      for (const [kind,target] of [['read',read],['write',write]]) {
        const rows = await effects(id(name),kind)
        assert.deepEqual(rows.map(r=>r.binding),[id(target)])
        assert.equal(rows[0].truth,'unknown')
        assert.deepEqual(await effects(id(name),kind,'confirmed'),[])
      }
    }
  }))

test('C# other viable overloads, dynamic arguments, unsupported conversions and shadows never pick a body',()=>inspect(`
  class Port {
    static void Optional(bool flag){}
    static void Optional(bool flag, int more=0){}
    static void Expanded(bool flag){}
    static void Expanded(bool flag, params int[] more){}
    static void Same(bool flag){}
    static void Same(int value){}
    static void Generic(){}
    static void Generic<T>(T value){}
    static void Pass(){}
    static void Pass(ref bool value){}
    static void Pick(){}
    static void Pick(bool flag){}
    static void Conditional(bool flag){}
#if OTHER
    static void Conditional(object flag){}
#endif
    static void Skip(dynamic d, bool flag) {
      Optional(true); Expanded(false); Same(true); Generic<bool>(true);
      Pass(false); Pass(ref flag); Pick(d); Pick(0); Pick(wrong:true);
      Conditional(true);
    }
    static void Shadow(){Pick(false); void Pick(bool x){}}
  }`,f=>{
    assert.deepEqual(calls(f,id('Skip')),[])
    assert.deepEqual(f.calls.map(c=>[c.from,c.to]),[[id('Shadow'),id('Shadow.<local>.Pick@1')]])
    assert.equal(f.uncertainties.filter(u=>u.enclosing===id('Skip') && u.subject.effectBound==='may-call').length,10)
  }))

test('C# concrete list operations track generic elements, reordered arguments, aliases and both sides of CopyTo',()=>{
  const code = `using Bcl = System.Collections.Generic;
  class Port<T> {
    Bcl.List<T> source;
    T[] buffer;
    void Work(int ix,T item){
      var data = source;
      data.Insert(item:item, index:ix); data.RemoveAt(index:ix);
      data.CopyTo(buffer);
      data.CopyTo(arrayIndex:ix, array:buffer);
      /* 🐚 */ data.CopyTo(count:1, index:ix,
          array:buffer, arrayIndex:0);
      data = new Bcl.List<T>();
      data.RemoveAt(ix);
    }
  }`
  return inspect(code,f=>{
    const rows = operations(f,id('Work'))
    assert.deepEqual(f.accesses,[])
    const source = id('Port.source'), dest = id('Port.buffer')
    assert.deepEqual(rows.slice(0,2).map(u=>[u.reason.expression,u.subject.effectBound,...u.evidence.flow.targets]),[
      ['data.Insert(item:item, index:ix)','may-write',source],['data.RemoveAt(index:ix)','may-write',source]])
    assert.equal(rows.length,8)
    for (const line of [8,9,10]) {
      const pair = rows.filter(u=>u.site.line===line).sort((a,b)=>a.subject.effectBound.localeCompare(b.subject.effectBound))
      assert.deepEqual(pair.map(u=>[u.subject.effectBound,...u.evidence.flow.targets]),[['may-read',source],['may-write',dest]])
      const lines = code.split('\n')
      for (const [i,u] of pair.entries()) {
        const arg = u.evidence.argumentSite
        assert.equal(u.site.column,lines[line-1].indexOf('data.CopyTo')+1)
        assert.equal(arg.column,lines[arg.line-1].indexOf(i?'buffer':'data')+1)
        assert.equal(arg.line,i && line===10 ? 11 : line)
        assert(!u.evidence.candidateSetClosed)
      }
    }
    assert(!f.uncertainties.some(u=>u.subject.effectBound==='may-escape'))
  })
})

test('C# list calls with extension signatures, substitutes and unsupported array roles have no collection contract',()=>inspect(`
  using System.Collections.Generic;
  using Values = System.Collections.Generic.List<int>;
  class Port {
    static Values data = new();
    static int[] output;
    static int[,] matrix;
    static bool[] flags;
    IReadOnlyList<int> view;
    IList<int> list;
    void Wrong(dynamic key, string item, int? maybe) {
      data.RemoveAt("x"); data.RemoveAt(key); data.RemoveAt(maybe);
      data.RemoveAt<int>(0); data.RemoveAt(offset:1);
      data.Insert(0,item); data.Insert(index:0, index:1); data.Insert(0, ref item);
      data.CopyTo(matrix); data.CopyTo(flags); data.CopyTo(arrayIndex:0, output);
      data.CopyTo(output, key); data.CopyTo<int>(output); data.CopyTo(ref output);
      data.GetEnumerator<int>(); data.GetEnumerator(0); list.CopyTo(output);
      view.Insert(0,1); view.RemoveAt(0); view.CopyTo(output,0);
    }
    void Mask(Mock data){data.GetEnumerator();data.CopyTo(output);data.RemoveAt(1);}
    void Hidden<List>(){List<int> local; local.Insert(1,2);}
  }
  static class Extra {
    public static void RemoveAt(this List<int> data,string key){}
    public static void Insert(this List<int> data,int index,string item){}
    public static void CopyTo(this List<int> data,bool[] array){}
    public static void GetEnumerator<T>(this List<int> data){}
  }
  class Mock {
    class Values {}
    Values values;
    void Local(){values.GetEnumerator();values.CopyTo(null);values.Insert(0,1);}
  }`,f=>{
    for (const name of ['Wrong','Mask','Hidden','Local']) assert.deepEqual(operations(f,id(name)),[],name)
    assert.deepEqual(f.calls,[])
    assert.deepEqual(f.accesses,[])
  }))

test('C# replaceable interfaces, conditional access and captured aliases retain open operations',()=>inspect(`
  using System;
  using System.Collections.Generic;
  class Port {
    static IList<int> view;
    static readonly List<int> stable = new();
    static List<int> other;
    static int[] output;
    static void Work(){
      view.Insert(0,1); view.RemoveAt(0); view.CopyTo(output,0);
      stable?.RemoveAt(1);
      var alias = stable;
      Action change = () => alias = other;
      change();
      alias.Insert(0,3);
      stable.Insert(0,2);
    }
  }`,f=>{
    assert.deepEqual(f.accesses.map(a=>[a.from,a.binding,a.method]),[[id('Work'),id('stable'),'Insert']])
    const rows = operations(f,id('Work'))
    assert.deepEqual(rows.map(u=>u.evidence.flow.targets[0]).sort(),
      ['output','stable','stable','view','view','view'].map(id))
    assert(!f.uncertainties.some(u=>u.subject.effectBound==='may-escape' && u.subject.targetSymbol===id('output')))
  }))

test('C# list enumerator acquisition observes its backing list without activating stored delegates or a deferred body',()=>inspect(`
  using System;
  using System.Collections.Generic;
  class Port {
    List<Action> callbacks;
    static List<int> red, blue;
    static int count;
    static void Tick(){count++;}
    void Set(){callbacks.Add(Tick);}
    public IEnumerator<Action> Cursor() => callbacks.GetEnumerator();
    void Open(){var handle=Cursor();}
    static IEnumerable<int> Later(){return null;}
    static IEnumerable<int> Later(List<int> list){list.RemoveAt(0);yield return 1;}
    static void Create(){var handle=Later(red).GetEnumerator();}
    static void Step(){var a=Later(red); var b=Later(blue); b.GetEnumerator().MoveNext();}
  }`,async(f,{effects})=>{
    assert.deepEqual(access(f,id('Cursor')),[['may-read',id('Port.callbacks')]])
    assert.deepEqual((await effects(id('Open'),'read')).map(r=>r.binding),[id('Port.callbacks')])
    for (const fn of ['Cursor','Open','Create']) {
      assert.deepEqual(await effects(id(fn),'write'),[],fn)
      assert(!flows(f,id(fn),'invoke').some(u=>u.evidence.flow.consumption),fn)
    }
    assert.deepEqual(await effects(id('Create'),'read'),[])
    const [use] = flows(f,id('Step'),'invoke')
    assert.equal(use.evidence.flow.consumption,'sync')
    assert.deepEqual(use.evidence.flow.targets,[id('Port.Later@2.<body>')])
    assert.deepEqual((await effects(id('Step'),'write')).map(r=>r.binding),[id('blue')])
    assert.deepEqual(await effects(id('Step'),'write','confirmed'),[])
    assert(!f.calls.some(c=>c.to.endsWith('.<body>') || c.to===id('Tick')))
  }))

test('C# iterator activation requires the actual MoveNext protocol, including non-generic IEnumerator',()=>inspect(`
  using System.Collections;
  using System.Collections.Generic;
  static class Extra {
    public static bool MoveNext(this IEnumerable<int> values) => false;
    public static bool MoveNext<T>(this IEnumerator<int> values) => false;
  }
  class Port {
    static int count;
    static IEnumerable<int> Values(){count++;yield return 1;}
    static IEnumerator Raw(){count++;yield return 1;}
    static void Skip(){Values().MoveNext();Values().GetEnumerator().MoveNext<int>();}
    static void Run(){Values().GetEnumerator().MoveNext();Raw().MoveNext();}
  }`,async(f,{effects})=>{
    assert.deepEqual(calls(f,id('Skip')),[])
    assert.deepEqual(await effects(id('Skip'),'write'),[])
    assert.deepEqual(calls(f,id('Run')),[id('Values.<body>'),id('Raw.<body>')])
    assert.deepEqual((await effects(id('Run'),'write')).map(r=>r.binding),[id('count')])
  }))

test('C# callback insertion is a store and only a subsequent invocation reaches the callback',()=>inspect(`
  using System;
  using System.Collections.Generic;
  class Port {
    static List<Action> hooks = new();
    static int count;
    static void Tick(){count++;}
    static void Save(){hooks.Insert(item:Tick,index:0);}
    static void Open(){hooks.GetEnumerator();}
    static void Invoke(){hooks[0]();}
  }`,async(f,{effects})=>{
    assert.deepEqual(calls(f,id('Save')),[])
    assert.deepEqual((await effects(id('Save'),'write')).map(r=>r.binding),[id('hooks')])
    assert.deepEqual(await effects(id('Open'),'write'),[])
    const [call] = flows(f,id('Invoke'),'invoke')
    assert.deepEqual(call.evidence.flow.targets,[id('Tick')])
    assert.deepEqual(call.evidence.flow.steps.map(s=>s.kind),['store'])
    assert.deepEqual((await effects(id('Invoke'),'write')).map(r=>r.binding),[id('count')])
    assert.deepEqual(await effects(id('Invoke'),'write','confirmed'),[])
  }))

test('C# an explicit interface implementation cannot be invoked on a class receiver',()=>inspect(`
  interface IReset { void Reset(); }
  static class Extra {
    public static void Reset(this Port source){}
  }
  class Port : IReset {
    static int count;
    void IReset.Reset(){count++;}
    void Run(){this.Reset();}
  }`,async(f,{effects})=>{
    assert.deepEqual(calls(f,id('Run')),[])
    assert.deepEqual(await effects(id('Run'),'write'),[])
    assert.deepEqual(f.calls,[])
  }))

test('C# relative imports see namespace additions while global aliases retain exact integer index operations',()=>inspect(`
  namespace App;
  using Values = System.Collections.Generic.List<int>;
  using Global = global::System.Collections.Generic.List<int>;
  class Port {
    static Values values;
    static Global globalRows;
    static void Edit(int i) {
      values.Insert(i+1,i);
      globalRows.RemoveAt(globalRows.Count-1);
    }
  }`,async(f,{run,read})=>{
    const rows = f=>f.accesses.map(a=>[a.binding,a.kind,a.method])
    const expected = [[id('values'),'write','Insert'],[id('globalRows'),'write','RemoveAt'],[id('globalRows'),'read','Count']]
    assert.deepEqual(rows(f),expected)
    const shadow = 'src/Nested.cs'
    const addition = await read({[shadow]:`namespace App.System.Collections.Generic;
      public class List<T>{public void Insert(int index,T value){}}`})
    assert.deepEqual(rows(addition.facts),expected.slice(1))
    assert.deepEqual(calls(addition.facts,id('Edit')),[shadow+'#Insert'])
    assert.equal(addition.sync.factsSha,(await run('sync',{full:true})).factsSha)
    const removal = await read({[shadow]:null})
    assert.deepEqual(rows(removal.facts),expected)
    assert.equal(removal.sync.factsSha,(await run('sync',{full:true})).factsSha)
  }))

test('C# a generic method preserves its own type parameter without matching a namesake on the class',()=>inspect(`
  using System.Collections.Generic;
  static class Extra {
    public static void Add<T,V>(this List<T> data,V value){}
    public static void CopyTo<T,V>(this List<T> data,V[] buffer){}
  }
  class Port<T> {
    List<T> stored;
    static List<int> rows;
    static int[] output;
    void Shadow<T>(T item,T[] buffer){stored.Add(item);stored.CopyTo(buffer);}
    static void Copy<U>(List<U> source,U item,U[] buffer) {
      source.Insert(0,item); source.Add(item); source.CopyTo(buffer);
    }
    static void Run(){Copy<int>(rows,1,output);}
  }`,async(f,{effects})=>{
    assert.deepEqual(access(f,id('Shadow')),[])
    const rows = operations(f,id('Copy'))
    assert.deepEqual(rows.map(u=>[u.reason.expression,u.evidence.flow.parameter.index]).sort(),[
      ['source.Add(item)',0],['source.CopyTo(buffer)',0],['source.CopyTo(buffer)',2],['source.Insert(0,item)',0]
    ])
    assert.deepEqual((await effects(id('Run'),'read')).map(r=>r.binding),[id('rows')])
    assert.deepEqual((await effects(id('Run'),'write')).map(r=>r.binding).sort(),[id('output'),id('rows')])
    assert.deepEqual(await effects(id('Run'),'write','confirmed'),[])
  }))
