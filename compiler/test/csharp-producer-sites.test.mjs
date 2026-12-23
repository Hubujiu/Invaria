import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/Feed.cs'
const id = name=>file+'#'+name
const prefix = `using System;
using System.Collections.Generic;
using System.Threading.Tasks;
class Feed {
    static int[] red = new int[1], blue = new int[1];
    static void A(){red[0]++;}
    static void B(){blue[0]++;}
    static IEnumerable<int> Build(Action cb){cb();yield return 1;}
`
const label = binding=>binding.split('#')[1]
const narrow = (body,verify)=>()=>fixture({[file]:prefix+body+'}'},async(root,put)=>{
  const code = prefix+body+'}'
  const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  const sync = async(full=false)=>{
    const result = await ask('sync',{full})
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {...result,facts}
  }
  const initial = await sync()
  const issues = name=>initial.facts.uncertainties.filter(u=>u.evidence.flow?.consumption &&
    (u.enclosing===id(name) || u.enclosing.startsWith(id(name)+'.<local>.')))
  const check = async(name,expected,view='possible')=>{
    const query = mode=>ask('effects',{start:id(name),view:mode,kind:'write'})
    const rows = (await query(view)).items
    assert.deepEqual(rows.map(r=>label(r.binding)).sort(),expected,name)
    assert(rows.every(r=>r.truth==='unknown'),name)
    assert.deepEqual((await query('confirmed')).items,[],name)
  }
  return verify({code,ask,initial,issues,sync,put,check})
})

test('C# consumption distinguishes repeated calls, alias copies and sequential handle replacement',
  narrow(`
    static void Saved(){var p=Build(A);var copy=p;p=Build(B);foreach(var v in copy){}}
    static void Changed(){var p=Build(A);var copy=p;p=Build(B);foreach(var v in p){}}
    static void Restored(){var p=Build(A);var copy=p;p=Build(B);p=copy;foreach(var v in p){}}
    static void Alias(){var p=Build(A);var q=Build(B);var cursor=p.GetEnumerator();var copy=cursor;copy.MoveNext();}
    static void Same(bool pick){var p=Build(A);var q=Build(B);var chosen=pick?p:p;foreach(var v in chosen){}}
    static void Blocks(){{var p=Build(A);foreach(var v in p){}} {var p=Build(B);p.GetEnumerator();}}
    static void Local(){var p=Build(A);void Use(){var own=Build(B);foreach(var v in own){}} Use();}
    static void Both(){var p=Build(A);var q=Build(B);p.GetEnumerator().MoveNext();foreach(var v in q){}}
    static void Dropped(){var p=Build(A);var q=Build(B);q.GetEnumerator();}
  `,async({code,issues,initial,check})=>{
    for (const name of ['Saved','Changed','Restored','Alias','Same','Blocks','Local']) {
      const selected = ['Changed','Local'].includes(name) ? 'B' : 'A'
      await check(name,[selected==='A' ? 'red' : 'blue'])
      const [event] = issues(name)
      const [origin] = event.evidence.flow.activation
      assert.equal(origin.from,event.enclosing,name)
      assert.equal(origin.to,id('Build'),name)
      assert.equal(code.split('\n')[origin.line-1].slice(origin.column-1,origin.column+7),'Build('+selected+')',name)
    }
    await check('Both',['blue','red'])
    await check('Dropped',[])
    assert.equal(issues('Dropped').length,0)
    assert(!initial.facts.calls.some(c=>c.to.endsWith('.<body>')))
  }))

test('C# a consumed return chain replays only arguments and separates sync from async iteration',
  narrow(`
    static IEnumerable<int> Relay(Action run){return Build(run);}
    static IEnumerable<int> First(){return Relay(A);}
    static IEnumerable<int> Other(){return Relay(B);}
    static void Start(){First().GetEnumerator().MoveNext();}
    static void Each(){foreach(var v in Other()){}}
    static IEnumerator<int> Cursor(Action cb){cb();yield return 1;}
    static void Next(){var x=Cursor(A);var y=Cursor(B);y.MoveNext();}
    static async IAsyncEnumerable<int> Later(Action cb){cb();yield return 1;}
    static async Task AsyncEach(){var x=Later(A);var y=Later(B);await foreach(var v in x){}}
    static async Task AsyncNext(){var x=Later(A);var y=Later(B);await y.GetAsyncEnumerator().MoveNextAsync();}
  `,async({check,issues})=>{
    for (const name of ['First','Other']) {
      await check(name,[])
      await check(name,[name==='First' ? 'red' : 'blue'],'deferred')
    }
    for (const [name,kind,route,value] of [
      ['Start','sync',['First','Relay','Build'],'red'],['Each','sync',['Other','Relay','Build'],'blue'],
      ['Next','sync',['Cursor'],'blue'],['AsyncEach','async',['Later'],'red'],['AsyncNext','async',['Later'],'blue']
    ]) {
      await check(name,[value])
      const {flow} = issues(name)[0].evidence
      assert.equal(flow.consumption,kind)
      assert.deepEqual(flow.activation.map(a=>label(a.to)),route)
    }
  }))

test('C# uncertain aliases, captures and control flow cannot select an arbitrary creation site',
  narrow(`
    static void Edit(ref IEnumerable<int> p){p=Build(B);}
    static void Replace(out IEnumerable<int> p){p=Build(B);}
    static void Branch(bool test){var x=Build(A);if(test)x=Build(B);foreach(var v in x){}}
    static void Select(bool test){var x=test?Build(A):Build(B);foreach(var v in x){}}
    static void Loop(bool test){var x=Build(A);while(test){foreach(var v in x){}x=Build(B);}}
    static void Skip(bool test){var x=Build(A);if(test)goto done;x=Build(B);done:foreach(var v in x){}}
    static void Capture(){var x=Build(A);void Use(){foreach(var v in x){}} Use();}
    static void Mutate(){var x=Build(A);void Alter(){x=Build(B);} Alter();foreach(var v in x){}}
    static void RefArg(){var x=Build(A);Edit(ref x);foreach(var v in x){}}
    static void Referent(){var x=Build(A);ref var alias=ref x;alias=Build(B);foreach(var v in x){}}
    static void Alias(){var x=Build(A);ref var alias=ref x;alias=Build(B);x=Build(A);foreach(var v in alias){}}
    static void Swap(){var x=Build(A);var y=Build(B);(x,y)=(y,x);foreach(var v in x){}}
    static void OutArg(){var x=Build(A);Replace(out x);foreach(var v in x){}}
  `,async({issues,check})=>{
    for (const name of ['Branch','Select','Loop','Skip','Capture','Mutate','RefArg','Referent','Alias','Swap']) {
      const rows = issues(name)
      assert(rows.length && rows.every(r=>!r.evidence.flow.activation),name)
      await check(name,['blue','red'])
    }
    assert(issues('OutArg').every(r=>!r.evidence.flow.activation))
  }))

test('C# conditional compilation cannot turn a possible producer into a certain origin',
  narrow(`
    static void Variant(){
      var x=Build(A);
#if OTHER
      x=Build(B);
#endif
      foreach(var v in x){}
    }
  `,async({issues,check})=>{
    const [event] = issues('Variant')
    assert(!event.evidence.flow.activation)
    await check('Variant',['blue','red'])
  }))

test('C# moving a consumption to the other handle invalidates a review of the same iterator body',
  narrow(`
    static void Use(){var x=Build(A);var y=Build(B);var selected=x;foreach(var v in selected){}}
  `,async({code,ask,initial,issues,put,sync,check})=>{
    await check('Use',['red'])
    const [event] = issues('Use')
    const [to] = event.evidence.flow.targets
    const context = (await ask('bindings context',{ids:[event.id]})).items[0].context
    assert.deepEqual(context.issue.evidence.flow.activation,event.evidence.flow.activation)
    await ask('uncertainty resolve',{id:event.id,to,rationale:'Review the selected iterator body.'})
    put({[file]:code.replace('selected=x','selected=y')})
    const edit = await sync()
    assert(edit.stale.includes(event.id))
    await check('Use',['blue'])
    assert.equal(edit.factsSha,(await sync(true)).factsSha)
    put({[file]:code})
    assert.equal((await sync()).factsSha,initial.factsSha)
    await check('Use',['red'])
  }))
