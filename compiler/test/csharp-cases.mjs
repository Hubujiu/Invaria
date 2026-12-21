// Fixed inputs only. The external test driver is deliberately absent from the graph.
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {hash,json} from '../snapshot.mjs'
export const client='src/orders/Orders.cs',api='src/inventory/Inventory.cs'
const fn='Func<int,int,bool>'
const invoke='return (bool)m.Invoke(null,new object[]{sku,qty});'
const apply='return apply(sku,qty);'
const get=(name='"Reserve"',extra='')=>`typeof(Inventory).GetMethod(${name}${extra})`
const method=(...args)=>`var m=${get(...args)};`
const typed=',new Type[]{typeof(int),typeof(int)}'
const ref='nameof(Inventory.Hold)'
const wrap=`var apply=(${fn})m.CreateDelegate(typeof(${fn}));`
const callback=`${fn} apply=Inventory.Reserve;`
const open='if(!safe) apply=Inventory.Hold;'
const cases=[
  ['Literal','guard',invoke.replace('m.Invoke',get()+'.Invoke')],
  ['LiteralWrite','writer',invoke.replace('m.Invoke',get('"Hold"')+'.Invoke')],
  ['MethodAlias','guard',method(),invoke],
  ['NameOf','writer',method(ref),invoke],
  ['Signature','guard',method('nameof(Inventory.Reserve)',typed),invoke],
  ['LookupAlias','writer','Type t=typeof(Inventory);','var types=new[]{typeof(int),typeof(int)};',
    'MethodInfo m=t.GetMethod("Hold",types);',invoke],
  ['Packed','guard',method(),'object[] packet={sku,qty};','var next=m;','return (bool)next.Invoke(null,packet);'],
  ['MethodChoice','mixed',method('safe?"Reserve":"Hold"'),invoke],
  ['MetadataChoice','mixed',`var m=safe?${get()}:${get('"Hold"')};`,invoke],
  ['Flags','writer',method(ref,',BindingFlags.Public | BindingFlags.Static'),invoke],
  ['Qualified','guard','var m=typeof(Shop.Inventory).GetMethod("Reserve");',invoke],
  ['NameChoice','mixed','string selected=safe?nameof(Inventory.Reserve):nameof(Inventory.Hold);',method('selected'),invoke],
  ['InjectedName','open',method('name'),invoke],
  ['InjectedMethod','open',invoke.replace('m.Invoke','incoming.Invoke')],
  ['InjectedAlias','open','var m=incoming;',invoke],
  ['MethodArray','open','var methods=new[]{incoming};',invoke.replace('m.Invoke','methods[0].Invoke')],
  ['InjectedBase','open','MethodBase m=incoming;',invoke],
  ['MaybeMethod','open','return (bool)(incoming?.Invoke(null,new object[]{sku,qty}));'],
  ['ChangedMethod','open',method(),'if(!safe) m=incoming;',invoke],
  ['ChangedArray','args','object[] packet={sku,qty};','if(!safe) packet[1]="bad";',method(),'return (bool)m.Invoke(null,packet);'],
  ['WrongArgument','ArgumentException',method(),invoke.replace('sku,qty','sku,"bad"')],
  ['WrongArity','TargetParameterCountException',method(),invoke.replace('sku,qty','sku')],
  ['Absent','NullReferenceException',method('"Missing"'),invoke],
  ['WrongSignature','NullReferenceException',method('"Reserve"',typed.replace('typeof(int)','typeof(string)')),invoke],
  ['WrongFlags','NullReferenceException',method('"Reserve"',',BindingFlags.Instance | BindingFlags.Public'),invoke],
  ['Widened','ArgumentException','long count=qty;',method(),invoke.replace('sku,qty','sku,count')],
  ['TypeAlias','writer','var m=typeof(Owner).GetMethod("Hold");',invoke],
  ['Escaped','review',method(),'GC.KeepAlive(m);',invoke],
  ['Bound','guard',method(),wrap,apply],
  ['BoundPrivate','writer',method(ref),wrap,'return apply.Invoke(sku,qty);'],
  ['BoundAlias','writer',method('"Hold"'),wrap,'var next=apply;','return next(sku,qty);'],
  ['BoundChoice','mixed',method('safe?"Reserve":"Hold"'),wrap,apply],
  ['BoundInline','writer',`return ((${fn})${get(ref)}.CreateDelegate(typeof(${fn})))(sku,qty);`],
  ['BoundIncoming','open','var m=incoming;',wrap,apply],
  ['DelegateFactory','writer',method(ref),`var apply=(${fn})Delegate.CreateDelegate(typeof(${fn}),m);`,apply],
  ['DelegateByName','guard',`var apply=(${fn})Delegate.CreateDelegate(typeof(${fn}),typeof(Inventory),"Reserve");`,apply],
  ['WrongDelegate','ArgumentException',method(),wrap.replaceAll(fn,'Func<int,string,bool>'),'return apply(sku,"bad");'],
  ['ReflectedDynamic','writer',method(ref),`var apply=m.CreateDelegate(typeof(${fn}));`,'return (bool)apply.DynamicInvoke(sku,qty);'],
  ['DynamicPacket','guard',method(),`var apply=Delegate.CreateDelegate(typeof(${fn}),m);`,
    'return (bool)apply.DynamicInvoke(new object[]{sku,qty});'],
  ['Direct','guard',callback,apply],
  ['DirectPrivate','writer',callback.replace('Reserve','Hold'),'return apply.Invoke(sku,qty);'],
  ['Constructed','writer',`var apply=new ${fn}(Inventory.Hold);`,apply],
  ['DirectCast','guard',`return ((${fn})Inventory.Reserve)(sku,qty);`],
  ['QualifiedFunc','guard',`System.${fn} send=Inventory.Reserve;`,'return send(sku,qty);'],
  ['DelegateAlias','writer','Take apply=Inventory.Hold;',apply],
  ['Alias','guard',callback,'var next=apply;','return next(sku,qty);'],
  ['DirectChoice','mixed',`${fn} apply=safe?(${fn})Inventory.Reserve:Inventory.Hold;`,apply],
  ['SameTarget','guard',`${fn} apply=safe?(${fn})Inventory.Reserve:Inventory.Reserve;`,apply],
  ['InjectedDelegate','open','return supplied(sku,qty);'],
  ['InjectedInvoke','open','return supplied.Invoke(sku,qty);'],
  ['InjectedDynamic','open','return (bool)supplied.DynamicInvoke(sku,qty);'],
  ['InjectedCopy','open','var apply=supplied;',apply],
  ['InjectedTyped','open','Take apply=supplied;',apply],
  ['DelegateArray','open',`${fn}[] handlers={supplied};`,'return handlers[0](sku,qty);'],
  ['NestedAlias','open','if (qty!=0) { var handler=supplied; return handler(sku,qty); } return false;'],
  ['MaybeDelegate','open','return supplied?.Invoke(sku,qty) ?? false;'],
  ['Erased','open','Delegate d=supplied;','return (bool)d.DynamicInvoke(new object[]{sku,qty});'],
  ['Reassigned','open',callback,open,apply],
  ['Multicast','chain',callback,'if(!safe) apply+=Inventory.Hold;',apply],
  ['Shadow','shadow',`Func<${fn},string> nameof=f=>"Hold";`,method('nameof(Inventory.Reserve)'),invoke]
]

export function csharpFixture(){
  const read=file=>readFileSync(new URL('../../examples/polyglot/csharp/'+file,import.meta.url),'utf8')
  const sources=Object.fromEntries(['src/catalog/Catalog.cs',api,'src/ledger/Data.cs'].map(file=>[file,read(file)]))
  const lines=['using System;','using System.Reflection;','using Owner=Shop.Inventory;',
    'using Take=System.Func<int,int,bool>;','namespace Shop {','  public static class Orders {']
  const probes=cases.map(([id,expect,...body])=>{
    const start=lines.length+1
    lines.push(`    public static bool ${id}(int sku,int qty,bool safe,string name,MethodInfo incoming,${fn} supplied) {`,
      ...body.map(s=>'      '+s),'    }')
    return {id,expect,start,end:lines.length}
  })
  sources[client]=[...lines,'  }','}',''].join('\n')
  return {sources,policy:read('invaria.json'),probes}
}

// The balances are handwritten expectations, independent of the Mono runner.
// One ledger reset per receiver. Keep the effect of the first request when
// the second, negative quantity is presented.
export function verifyExecution(data) {
  const {sources,probes}=csharpFixture()
  assert.equal(data.sourceSHA256,hash(json(sources)),'Stale C# sources')
  assert.equal(data.driverSHA256,hash(readFileSync(new URL('./csharp-runtime.mjs',import.meta.url))),'Stale C# driver')
  assert.match(data.compiler,/^Mono C# compiler version /)
  assert.match(data.engine,/^Mono JIT compiler version /)
  assert.deepEqual(data.records.map(r=>r.id),probes.map(p=>p.id))
  const guard=['accepted',9,'rejected',9],writer=['accepted',9,'accepted',11]
  const error=name=>[name,12,name,12]
  const expected={guard:[guard,guard],writer:[writer,writer],mixed:[guard,writer],open:[guard,writer],
    review:[guard,guard],shadow:[writer,writer],args:[guard,error('ArgumentException')],
    chain:[guard,['accepted',6,'accepted',8]]}
  for(const [i,{id,expect}] of probes.entries()){
    const {runtime,alternate}=data.records[i]
    assert.deepEqual([runtime,alternate],expected[expect]??[error(expect),error(expect)],id)
  }
}
