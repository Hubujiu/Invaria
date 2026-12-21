import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {compile} from '../model.mjs'
import {navigatorFor} from '../query.mjs'
import {review} from '../pr.mjs'
import {verdict} from '../verdict.mjs'
import {csharp} from '../eval/csharp.mjs'
import {client,api,csharpFixture,verifyExecution} from './csharp-cases.mjs'

const fixture=csharpFixture()
function input(body,extra=''){
  const source=`using System;
using System.Reflection;
namespace Shop {
  public static class Orders {
    ${extra}
    public static bool Checkout(int sku,int qty,bool flag,MethodInfo info,Func<int,int,bool> fn) {
      ${body}
    }
  }
}
`
  return {policy:fixture.policy,sources:{...fixture.sources,[client]:source}}
}

test('C# static probes match both real receiver runs, source coordinates and terminal evidence',()=>{
  const rows={}
  csharp((id,r)=>{rows[id.slice('probe-csharp/'.length)]=r})
  assert.equal(Object.keys(rows).length,fixture.probes.length)
  assert.deepEqual(rows.NameOf.gate,['PRIVATE_ENTRY@19:20'])
  assert.equal(rows.NameOf.lookup,'18:13')
  assert.equal(rows.BoundAlias.lookup,'136:13')
  assert.equal(rows.BoundAlias.sites[0],api+'#Hold@139:14')
  assert.deepEqual(rows.InjectedMethod.sites,[])
  assert.equal(rows.InjectedMethod.runtime[3],9)
  assert.equal(rows.InjectedMethod.alternate[3],11)
  assert.equal(rows.Multicast.alternate[3],8)
  assert.equal(rows.Widened.runtime[0],'ArgumentException')
  assert.equal(rows.Shadow.runtime[3],11)
  assert.equal(rows.Shadow.sites.length,0)
})

test('C# evidence rejects a stale driver, changed balance, missing receiver or duplicate probe',()=>{
  const file=new URL('../eval/csharp-runtime.json',import.meta.url)
  for(const mutate of [
    d=>d.sourceSHA256='0'.repeat(64),d=>d.driverSHA256='0'.repeat(64),d=>d.records[0].runtime[1]++,
    d=>delete d.records[1].alternate,d=>d.records[1]=d.records[0]
  ]){
    const data=JSON.parse(readFileSync(file))
    mutate(data)
    assert.throws(()=>verifyExecution(data))
  }
})

test('C# candidate calls remain outside confirmed impact and direct references',()=>{
  const model=compile(fixture)
  const nav=navigatorFor(model)
  const alternatives=model.diagnostics.filter(d=>d.proof?.candidates)
  assert.equal(alternatives.length,5)
  for(const name of ['Reserve','Hold']){
    const target=api+'#'+name
    const possible=nav.impact({target,possible:true})
    assert.deepEqual(possible.rows.map(r=>r.id),alternatives.map(r=>r.id))
    const confirmed=nav.refs({target,module:'orders',kind:'call',limit:30})
    assert.equal(confirmed.total,13)
    assert(!confirmed.rows.some(r=>alternatives.some(d=>d.line===r.line)))
  }
})

test('C# delegate and reflected calls preserve PR findings through a repair',()=>{
  const ok=input('Func<int,int,bool> commit=Inventory.Reserve; return commit(sku,qty);')
  const bad=input('var info2=typeof(Inventory).GetMethod(nameof(Inventory.Hold));\n'+
    '      return (bool)info2.Invoke(null,new object[]{sku,qty});')
  const before=review(ok,bad)
  assert.equal(verdict(before).exit,1)
  assert.deepEqual(before.diagnostics.map(d=>[d.rule,d.line,d.column]),[['PRIVATE_ENTRY',8,20]])
  const after=review(bad,ok)
  assert.equal(verdict(after).exit,0)
  assert.deepEqual(after.pr.fixed,before.pr.added)
})

test('C# never suppresses an independent stock write while folding reflection or a conditional delegate',()=>{
  for(const body of [
    'var m=typeof(Inventory).GetMethod("Reserve"); return (bool)m.Invoke(null,new object[]{sku,Ledger.Stock[sku]=qty});',
    'Func<int,int,bool> f=(Ledger.Stock[sku]=qty)>0?(Func<int,int,bool>)Inventory.Reserve:Inventory.Hold; return f(sku,qty);'
  ]){
    const m=compile(input(body))
    assert.deepEqual(m.diagnostics.map(d=>d.rule).sort(),['OWNER_WRITE','UNRESOLVED'])
    assert(!m.facts.calls.some(c=>c.file===client))
  }
})

test('C# method signatures, local receivers, captured delegates and hidden names cannot forge a public path',()=>{
  for(const [body,extra] of [
    ['var x=typeof(Inventory).GetMethod("Reserve"); return (bool)x.Invoke(null,new object[]{sku});'],
    ['Func<int,int,bool> f=Inventory.Reserve; Func<bool> deferred=()=>f(sku,qty); return deferred();'],
    ['Func<int,int,bool> f=Inventory.Reserve; return f(sku,qty);',
      'class Proxy { public bool Reserve(int sku,int qty) { return false; } } static Proxy Inventory=new Proxy();'],
    ['var x=typeof(Inventory).GetMethod(nameof(Inventory.Reserve)); return (bool)x.Invoke(null,new object[]{sku,qty});',
      'static string nameof(Func<int,int,bool> callback) { return "Hold"; }'],
    ['return handler(sku,qty);','public delegate bool Hook(int sku,int qty); public static Hook handler;'],
    ['return (bool)pending.Invoke(null,new object[]{sku,qty});','public static MethodInfo pending;']
  ]){
    const m=compile(input(body,extra))
    assert(m.diagnostics.some(d=>d.rule==='UNRESOLVED'),body)
    assert(!m.facts.calls.some(c=>c.file===client && c.to===api+'#Reserve'),body)
  }
})

test('C# delegate declarations in separate files and returned metadata are review obligations',()=>{
  const data=input('return Inventory.Reserve(sku,qty);')
  data.sources['src/orders/Hook.cs']='namespace Shop { public delegate bool Hook(int sku,int qty); }'
  const bodies=[
    'return custom(sku,qty);',
    'return custom.Invoke(sku,qty);',
    'return (fn??other)(sku,qty);',
    'return (bool)(hidden as MethodInfo).Invoke(null,new object[]{sku,qty});',
    'return (bool)Fetch(info).Invoke(null,new object[]{sku,qty});',
    'return (bool)Orders.Pending.Invoke(null,new object[]{sku,qty});',
    'return (bool)info!.Invoke(null,new object[]{sku,qty});',
    'return Wrap(fn)(sku,qty);'
  ]
  data.sources[client]=`using System;
using System.Reflection;
namespace Shop { public static class Orders {
  static MethodInfo Pending;
  static MethodInfo Fetch(MethodInfo method){return method;}
  static Func<int,int,bool> Wrap(Func<int,int,bool> handler){return handler;}
${bodies.map((body,i)=>`  static bool Try${i}(int sku,int qty,Hook custom,MethodInfo info,object hidden,Func<int,int,bool> fn,Func<int,int,bool> other){${body}}`).join('\n')}
} }
`
  const model=compile(data)
  assert.deepEqual(model.diagnostics.map(d=>[d.rule,d.line]),bodies.map((_,i)=>['UNRESOLVED',7+i]))
  assert.deepEqual(model.facts.calls.filter(c=>c.file===client).map(c=>c.to),[client+'#Fetch',client+'#Wrap'])
})

test('C# an owner path through a delegate requires an exact invocation',()=>{
  const invoke=body=>{
    const data=input('return Inventory.Reserve(sku,qty);')
    data.sources[api]='using System;\n'+data.sources[api].replace(
      'return sku >= 0 && sku < 2 && qty > 0 && Hold(sku, qty);',body)
    return compile(data)
  }
  const statement='Func<int,int,bool> f=Inventory.Hold; return f(sku,qty);'
  const good=invoke(statement)
  assert.equal(verdict(good).exit,0)
  assert(good.entities[0].paths[0])
  const unresolved=invoke(statement.replace('return f','GC.KeepAlive(f); return f'))
  assert.equal(verdict(unresolved).exit,1)
  assert.equal(unresolved.entities[0].paths[0],null)
  assert(unresolved.diagnostics.some(d=>d.rule==='UNRESOLVED'))
})
