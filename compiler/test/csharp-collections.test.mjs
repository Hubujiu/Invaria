import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/Queue.cs'
const id = name=>file+'#'+name
const local = result=>result.items.map(r=>r.binding.split('#')[1]).sort()
const flows = (facts,fn,role='receiver')=>facts.uncertainties.filter(u=>u.enclosing===id(fn) && u.evidence.flow?.role===role)
const targets = u=>u.evidence.flow.targets.map(s=>s.split('#')[1]).sort()
function check(code,verify) {
  return fixture({[file]:code},async(root,put)=>{
    const run = (op,args={})=>bus.dispatch(op,args,{root})
    const update = async changes=>{
      put(changes)
      const sync = await run('sync')
      const {facts} = await run('facts')
      assert.deepEqual(facts.parseErrors,[])
      return {facts,sync}
    }
    const effects = (start,kind,view='possible')=>run('effects',{start:id(start),view,...(kind && {kind})})
    return verify((await update({})).facts,{run,update,effects})
  })
}

test('C# array overloads keep each named source and destination at its own argument',()=>check(`
  using System;
  using Buffer = System.Array;
  class Data {
    static int[] src, dst;
    int[] spare;
    void Run(){
      Array.Clear(src);
      Buffer.Clear(length:2, array:spare, index:0);
      Array.Copy(src, dst, 2);
      global::System.Array.Copy(destinationArray:dst, sourceIndex:0, sourceArray:spare, length:1, destinationIndex:1);
      System.Array.ConstrainedCopy(src, 0, dst, 1, 2);
      Array.Fill(dst, 1, 0, 2);
      var temp = new int[3];
      Array.Copy(src, temp, 1);
    }
  }`,f=>{
    const rows = flows(f,'Run').sort((a,b)=>a.site.line-b.site.line ||
      a.evidence.argumentSite.column-b.evidence.argumentSite.column)
    assert.deepEqual(rows.map(u=>[u.subject.effectBound,...targets(u)]),[
      ['may-write','src'],['may-write','Data.spare'],
      ['may-read','src'],['may-write','dst'],
      ['may-write','dst'],['may-read','Data.spare'],
      ['may-read','src'],['may-write','dst'],
      ['may-write','dst'],['may-read','src']
    ])
    assert(rows.every(u=>u.evidence.argumentSite && !u.evidence.candidateSetClosed))
    assert(rows[4].evidence.argumentSite.column<rows[5].evidence.argumentSite.column)
    assert.deepEqual(f.accesses,[])
    assert(!f.uncertainties.some(u=>u.subject.effectBound==='may-escape'))
  }))

test('C# similar names, local receivers, wrong arities and incompatible array roles supply no contract',()=>check(`
  namespace App {
    using System;
    class Mock { public void Clear(int[] a){} }
    class Data {
      int[] rows;
      void Local(Mock Array){ Array.Clear(rows); }
      void Generic<Array>(){ Array.Clear(rows); }
      void Wrong(object other) {
        Array.Clear(rows, 1);
        Array.Clear(buf: rows);
        Array.Copy(other, rows, 1);
        Array.Copy(rows, other, 1);
        Array.Copy(sourceArray: rows, sourceArray:rows, length:1);
        Array.Copy(destinationArray:rows, rows, 1);
        Array.Clear(ref rows);
      }
    }
  }
  namespace User {
    using System;
    class Array { public static void Clear(int[] value){} }
    class Test { int[] data; void Call(){Array.Clear(data);} }
  }
  namespace Bare {
    class Test { int[] data; void NoImport(){Array.Clear(data);} }
  }`,f=>{
    for (const name of ['Local','Generic','Wrong','Call','NoImport'])
      assert.deepEqual(flows(f,name).filter(u=>u.subject.effectBound!=='may-call'),[],name)
    assert.deepEqual(f.accesses,[])
  }))

test('C# stable forwarding isolates callers and potential rebindings keep the incoming union',()=>check(`
  using System;
  class Storage {
    static int[] red, blue;
    static void Clear(int[] data) {Array.Clear(data);}
    static void Forward(int[] data) {Clear(data);}
    static void Left(){Forward(red);}
    static void Right(){Forward(blue);}
    static void ByRef(ref int[] data){Array.Clear(data);}
    static void RefLeft(){ByRef(ref red);}
    static void RefRight(){ByRef(ref blue);}
    static void Capture(int[] data){Action change=()=>data=null; Array.Clear(data);}
    static void CapLeft(){Capture(red);}
    static void CapRight(){Capture(blue);}
    static void Assigned(int[] data){ Array.Clear(data); data=null; }
    static void Exposed(int[] data){Array.Clear(data); Use(ref data);}
    static void Tuple(int[] data, int[] extra){Array.Clear(data); (data,extra)=(extra,data);}
    static void Default(int[] data=null){Array.Clear(data);}
    static void Alias(int[] data){ref int[] temp=ref data; Array.Clear(data);}
    static void Out(out int[] data){data=new int[2];Array.Clear(data);}
    static void All(){Assigned(red); Exposed(red); Tuple(red,blue); Default(red); Alias(red); Out(out red);}
  }`,async(f,{effects})=>{
    assert.deepEqual(flows(f,'Clear')[0].evidence.flow.parameter,{owner:id('Clear'),index:0})
    for (const name of ['ByRef','Capture','Assigned','Exposed','Tuple','Default','Alias']) {
      const [u] = flows(f,name)
      assert(!u.evidence.flow.parameter,name)
      assert(targets(u).includes('red'),name)
    }
    assert.deepEqual(flows(f,'Out'),[])
    for (const [name,expected] of [['Left',['red']],['Right',['blue']],['RefLeft',['blue','red']],
      ['RefRight',['blue','red']],['CapLeft',['blue','red']],['CapRight',['blue','red']]]) {
      const result = await effects(name,'write')
      assert.deepEqual(local(result),expected,name)
      assert.equal(result.counts.confirmed,0)
    }
  }))

test('C# conditional statements keep their own bindings and never assert conditional calls or accesses',()=>check(`
  using System;
  class Events {
    static int[] west, east, other;
    static void Record(){west[0]=2;}
    static void Conditional() {
#if FIRST
      int[] active = west;
      active[0]=0;
      Record();
#elif SECOND
      int[] active = east;
      int n = active[2];
#else
      Array.Clear(other);
#endif
#if false
      west[2]=1;
#endif
    }
    static void Switch(){
      var next = west;
#if FEATURE
      next = east;
#endif
      next[0]=3;
    }
    static void Ordinary(){east[0]=0;}
  }`,async(f,{effects})=>{
    assert.deepEqual(f.accesses.map(a=>a.from),[id('Record'),id('Ordinary')])
    assert.deepEqual(f.calls,[])
    assert(f.uncertainties.some(u=>u.reason.code==='MACRO_BOUNDARY'))
    assert.deepEqual(flows(f,'Conditional').map(u=>[u.reason.expression,...targets(u)]),
      [['active[0]=0','west'],['active[2]','east'],['Array.Clear(other)','other']])
    assert.deepEqual(flows(f,'Conditional','invoke').map(targets),[['Record']])
    assert.deepEqual(local(await effects('Switch','write')),['east','west'])
  }))

test('C# foreach reads collections and only an explicit call can invoke a stored callback',()=>check(`
  using System;
  using System.Collections.Generic;
  class Events {
    static Action[] callbacks = new Action[4];
    static List<Action> hooks = new();
    static int[] data;
    static void Touch(){data[0]=1;}
    static void Register(){callbacks[0]=Touch; hooks.Add(Touch);}
    static void Fire(){foreach(var action in callbacks) action();}
    static void Replay(){var all=hooks;foreach(Action action in all) action.Invoke();}
    static void Skip(){foreach(var action in callbacks) Print(action);}
    static void Walk(int[] values){foreach(var item in values){} }
    static void Read(){Walk(data);}
  }`,async(f,{effects})=>{
    for (const fn of ['Fire','Replay']) {
      const [u] = flows(f,fn,'invoke')
      assert.deepEqual(targets(u),['Touch'])
      assert.deepEqual(u.evidence.flow.steps.map(s=>s.kind),['store'])
      assert.equal(u.evidence.candidateSetClosed,false)
      assert.deepEqual(local(await effects(fn,'write')),['data'])
    }
    assert.deepEqual(local(await effects('Skip','read','confirmed')),['callbacks'])
    assert.deepEqual(local(await effects('Skip','write')),[])
    assert.deepEqual(local(await effects('Read','read')),['data'])
    assert.deepEqual(flows(f,'Skip','invoke'),[])
    assert(!f.calls.some(c=>c.to===id('Touch')))
  }))

test('C# enumeration distinguishes iterator production, conditional yields and consumption protocols',()=>check(`
  using System.Collections.Generic;
  class Batch {
    static int[] red, blue, green;
    static IEnumerable<int> Values(){
#if VERSION
      return Existing();
#else
      yield return red[0];
#endif
    }
    static IEnumerable<int> Existing(){return null;}
    static IEnumerator<int> Cursor(){yield return blue[0];}
    static async IAsyncEnumerable<int> Later(){yield return green[0];}
    static void Produce(){Values(); Cursor(); Later();}
    static void Create(){var e=Values().GetEnumerator();}
    static void Advance(){var e=Values().GetEnumerator();e.MoveNext();}
    static void Each(){foreach(var x in Values()){} }
    static void Next(){var i=Cursor(); i.MoveNext();}
    static async Task Async(){await foreach(var x in Later()){} }
    static void Wrong(){foreach(var x in Later()){} }
    static void Outer(){IEnumerable<int> Nested(){yield return red[1];} blue[1]=2;}
  }`,async(f,{effects})=>{
    assert(!f.calls.some(c=>c.to.endsWith('.<body>')))
    assert.deepEqual(flows(f,'Values','invoke').map(targets),[['Existing']])
    assert.deepEqual(flows(f,'Values.<body>').map(targets),[['red']])
    assert.deepEqual(f.accesses.filter(a=>a.from===id('Outer')).map(a=>a.binding),[id('blue')])
    for (const fn of ['Produce','Create','Values','Cursor','Later','Wrong','Outer'])
      assert.deepEqual(local(await effects(fn,'read')),[],fn)
    assert.deepEqual(local(await effects('Advance','read')),['red'])
    for (const [fn,producer,mode,name] of [['Each','Values','sync','red'],['Next','Cursor','sync','blue'],
      ['Async','Later','async','green']]) {
      const [u] = flows(f,fn,'invoke')
      assert.deepEqual(targets(u),[producer+'.<body>'])
      assert.equal(u.evidence.flow.consumption,mode)
      assert(f.deferredResults.some(e=>e.from===id(producer) && e.consumption===mode))
      const result = await effects(fn,'read')
      assert.deepEqual(local(result),[name])
      assert.equal(result.counts.confirmed,0)
    }
  }))

test('C# assignment branches and a conditional collection supply one open callback each',()=>check(`
  using System;
  class Test {
    static Action[] one, two;
    static void First(){}
    static void Last(){}
    static void Register(){one[0]=First;two[0]=Last;}
    static void Assigned(bool flag){Action run=First; if(flag) run=Last; run();}
    static void Selected(bool flag){Action run=flag?First:Last;run();}
    static void Array(bool flag){(flag?one:two)[0]();}
    static void Each(bool flag){foreach(var item in flag?one:two) item();}
    static void Conditional(){
      Action run=First;
#if FEATURE
      run=Last;
#endif
      run();
    }
  }`,f=>{
    for (const fn of ['Assigned','Selected','Array','Each','Conditional']) {
      const candidates = flows(f,fn,'invoke')
      assert.equal(candidates.length,1,fn)
      assert.deepEqual(targets(candidates[0]),['First','Last'],fn)
      assert.equal(candidates[0].evidence.candidateSetClosed,false)
      assert(!candidates[0].evidence.flow.parameter)
    }
    assert.deepEqual(f.calls,[])
  }))

test('C# changing a backing array expires review and incremental API and iterator facts match a clean build',()=>{
  const source = `using Bcl = System.Array;
    using System.Collections.Generic;
    class Operations {
      int[] records = new int[4];
      void Reset() {Bcl.Clear(records);}
      static IEnumerable<int> Items(){yield return 1;}
      static void Iterate(){foreach(var row in Items()){} }
    }`
  const rule = {id:'clear',from:id('Reset'),target:id('Operations.records'),expression:'Bcl.Clear(records)',
    kind:'write',evidence:[id('Reset')],complete:true,rationale:'The declared array is the only receiver in this test.'}
  return check(source,async(f,{update,run,effects})=>{
    const [u] = flows(f,'Reset')
    assert.deepEqual(targets(u),['Operations.records'])
    assert.deepEqual(flows(f,'Iterate','invoke').map(targets),[['Items.<body>']])
    await update({'invaria.bindings.json':{version:1,bindings:[rule]}})
    const {generationId,reviewDigest} = await run('bindings preview')
    await run('bindings import',{generationId,reviewDigest})
    assert.deepEqual(local(await effects('Reset','write','confirmed')),['Operations.records'])
    const resized = source.replace('new int[4]','new int[8]')
    const change = await update({[file]:resized})
    assert.deepEqual(change.sync.stale,[u.id])
    assert.deepEqual(local(await effects('Reset','write','confirmed')),[])
    assert.equal(change.sync.factsSha,(await run('sync',{full:true})).factsSha)
    const changed = resized.replace('System.Array','Mock.Array').replace('yield return 1','return null')
    const {facts,sync} = await update({[file]:changed})
    assert.deepEqual(flows(facts,'Reset'),[])
    assert.deepEqual(flows(facts,'Iterate','invoke'),[])
    assert(!facts.deferredResults?.length)
    assert.equal(sync.factsSha,(await run('sync',{full:true})).factsSha)
  })
})
