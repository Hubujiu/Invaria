import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/Book.cs', impl = 'src/Impl.cs'
const id = name=>file+'#'+name
const method = name=>impl+'#'+name
const check = (code,verify)=>()=>fixture(typeof code==='string' ? {[file]:code} : code,async(root,put)=>{
  const run = (op,args={})=>bus.dispatch(op,args,{root,actor:'human'})
  const scan = async(changes={})=>{
    put(changes)
    const sync = await run('sync')
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {...sync,facts}
  }
  const bindings = async(start,kind='write',view='confirmed')=>
    (await run('effects',{start,view,kind})).items.map(r=>r.binding).sort()
  const possible = (start,kind)=>bindings(start,kind,'possible')
  return verify({...await scan(),run,scan,bindings,possible})
})

const entry = `using System.Collections.Generic;
partial class Book {
  readonly List<Item> records = new();
  public void Run() => Run(false);
  public void Audit() => this.Run(audit:true);
  public void Forward(bool value) => Run(value);
  public void Replay() => Forward(false);
}`
const body = `partial class Book {
  static int count;
  void Log(){Store();}
  void Store(){count++;}
  void Run(bool audit){
    /* 🦭 */ if (audit) foreach (var x in records) Log(); records.Clear();
  }
}`
for (const action of ['dismiss','resolve']) {
  test('C# a literal selects an overloaded instance branch and expires a downstream '+action,
    check({[file]:entry,[impl]:body},async({facts:f,run,scan,bindings,possible})=>{
      const outer = id('Run@1'), inner = method('Run@2'), rows = id('Book.records'), count = method('count')
      const [guard] = f.branches.guards
      assert.equal(guard.from,inner)
      assert.equal(guard.column,body.split('\n')[5].indexOf('foreach')+1)
      assert.equal(guard.endColumn,body.split('\n')[5].indexOf(' records.Clear()')+1)
      assert.equal(guard.when,true)
      assert.deepEqual(f.branches.actuals.map(r=>[r.from,r.to,r.index,r.sourceIndex]),[
        [outer,inner,0,undefined],[id('Audit'),inner,0,undefined],[id('Forward'),inner,0,0],
        [id('Replay'),id('Forward'),0,undefined]])
      assert(f.branches.actuals.every(a=>a.uncertaintyId))
      assert.deepEqual(f.calls,[])
      for (const start of [outer,id('Replay')]) {
        assert.deepEqual(await possible(start,'read'),[])
        assert.deepEqual(await possible(start),[rows])
        assert.deepEqual(await bindings(start),[])
      }
      for (const start of [id('Audit'),inner,id('Forward')]) {
        assert.deepEqual(await possible(start,'read'),[rows,count].sort())
        assert.deepEqual(await possible(start),[rows,count].sort())
      }
      assert.deepEqual(await bindings(method('Store'),'read'),[count])
      const edge = f.uncertainties.find(u=>u.enclosing===method('Log'))
      await run('uncertainty '+action,{id:edge.id,rationale:'Inspect this logging path under the given inputs.',
        ...(action==='resolve' ? {to:method('Store')} : {})})
      assert.deepEqual(await bindings(method('Log')),action==='resolve' ? [count] : [])
      const moved = await scan({[file]:'\n'+entry,[impl]:'\n'+body})
      assert.deepEqual(moved.stale,[])
      const changed = await scan({[file]:entry.replace('Run(false)','Run(true)')})
      assert(changed.stale.includes(edge.id))
      assert.equal((await run('uncertainty inspect',{id:edge.id})).uncertainty.status,'stale')
      assert.deepEqual(await bindings(method('Log')),[])
      assert.deepEqual(await possible(outer),[rows,count].sort())
      assert.deepEqual(await possible(outer,'read'),[rows,count].sort())
      assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
    }))
}

test('C# forwarded and named Boolean slots constrain negation, comparison, patterns, ternaries and an early return',
  check(`using Flag = System.Boolean;
    class Book {
      static int first, second, third, tail, left, right;
      static int Left(){return ++left;}
      static int Right(){return ++right;}
      static void Select(bool audit, Flag record) {
        if ((!audit)) first++; else second++;
        if (false != record) third++;
        var x = audit is false ? Left() : Right();
        if (record == false) {return;}
        tail++;
      }
      static void Forward(bool log, bool trace){Select(record:log, audit:trace);}
      static void A(){Forward(trace:false, log:true);}
      static void B(){Forward(false,true);}
      static void Both(){Select(false,true); Select(true,false);}
    }`,async({facts:f,bindings})=>{
      const input = f.branches.actuals.filter(r=>r.from===id('Forward'))
      assert.deepEqual(input.map(r=>[r.index,r.sourceIndex]).sort(),[[0,1],[1,0]])
      assert(!f.branches.actuals.some(r=>r.uncertaintyId))
      const a = ['first','third','tail','left'].map(id), b = ['second','right'].map(id)
      assert.deepEqual(await bindings(id('A')),a.sort())
      assert.deepEqual(await bindings(id('B')),b.sort())
      assert.deepEqual(await bindings(id('Both')),[...a,...b].sort())
      assert.deepEqual(await bindings(id('Select')),[...a,...b].sort())
    }))

test('C# short circuit evaluation guards only necessary conditions and preserves evaluation before the branch',
  check(`class Book {
      static int yes, no, checkedCount, visited;
      static bool Probe(){checkedCount++;return true;}
      static void And(bool flag){visited++; if (flag && Probe()) yes++; else no++;}
      static void Or(bool flag){visited++; if (flag || Probe()) yes++; else no++;}
      static void SkipAnd()=>And(false);
      static void SkipOr()=>Or(true);
      static void CheckAnd()=>And(true);
      static void CheckOr()=>Or(false);
    }`,async({bindings})=>{
      assert.deepEqual(await bindings(id('SkipAnd')),['no','visited'].map(id))
      assert.deepEqual(await bindings(id('SkipOr')),['visited','yes'].map(id))
      for (const name of ['CheckAnd','CheckOr'])
        assert.deepEqual(await bindings(id(name)),['checkedCount','no','visited','yes'].map(id))
    }))

test('C# writes, references, captures, nullable values and namesakes cannot borrow an immutable formal slot',
  check(`using System;
    class Book {
      static int yes,no;
      static bool flag;
      static void Gate(bool flag){if (flag) yes++; else no++;}
      static void Known(){Gate(false);}
      static void Set(ref bool flag){flag=true;}
      static void Change(bool flag){flag=true; if(flag) yes++; else no++;}
      static void Escape(bool flag){Set(ref flag); if(flag) yes++; else no++;}
      static void Capture(bool flag){Action set=()=> flag=true; set(); if(flag) yes++; else no++;}
      static void Name(bool flag){if(Book.flag) yes++; else no++;}
      static void Narrow(bool? flag){if(flag==true) yes++; else no++;}
      static void Redirect(bool flag){goto tail; if(!flag)return; tail: yes++;}
      static void Invert(bool flag){Gate(!flag);}
      static void Write(bool flag){flag=true; Gate(flag);}
      static void Alias(bool flag){var local=flag; local=true; Gate(local);}
      static void Shadow(bool flag){void Local(bool flag){if (flag) yes++; else no++;} Local(true);}
      static void X(){Change(false); Escape(false); Capture(false); Name(false); Narrow(false);}
      static void Y(){Invert(false); Write(false); Alias(false);}
      static void Z(){Shadow(false); Redirect(false);}
    }`,async({facts:f,bindings})=>{
      const local = id('Shadow.<local>.Local@1')
      assert.deepEqual([...new Set(f.branches.guards.map(r=>r.from))].sort(),[id('Gate'),local])
      assert.deepEqual(f.branches.actuals.map(r=>[r.from,r.to]),[[id('Known'),id('Gate')],[id('Shadow'),local]])
      assert.deepEqual(await bindings(id('Known')),[id('no')])
      for (const name of ['X','Y']) assert.deepEqual(await bindings(id(name)),[id('no'),id('yes')])
      assert.deepEqual(await bindings(id('Z')),[id('yes')])
    }))

test('C# no branch proof comes from a dynamic or ambiguous call, unsupported conversion or extension method',
  check(`using System.Collections.Generic;
    class Book {
      static int count;
      static void Pick(){}
      static void Pick(bool b){if (b) count++;}
      static void Other(bool b){if (b) count++;}
      static void Other(int i){}
      static void Optional(bool b=false){if (b) count++;}
      static void Generic<T>(bool b){if (b) count++;}
      static void Pair(int i,bool b){if (b) count++;}
      static void Real(){Pick(false);}
      static void Skip(dynamic x) {
        Pick(x); Pick(1); Pick(wrong:false); Other(false); Optional(false);
        Generic<int>(false); Pair("bad",false); Pair(x,false);
      }
    }
    static class Extra {
      static int count;
      public static void Ext(this Book value,bool flag){if (flag) count++;}
      public static void Test(Book value){value.Ext(false);Ext(value,false);}
    }`,async({facts:f,bindings})=>{
      assert.deepEqual(f.branches.actuals.map(r=>[r.from,r.to]),[[id('Real'),id('Book.Pick@2')]])
      assert.deepEqual(await bindings(id('Real')),[])
    }))
