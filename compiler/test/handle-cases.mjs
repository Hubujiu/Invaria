// Reviewed JVM sources only. The runtime harness is intentionally outside
// the source tree seen by the analyzer. One compile covers all client bodies.
import path from 'node:path'
import {snapshot} from '../snapshot.mjs'
import {root} from './fixture.mjs'

export const client='src/orders/Checkout.java'
const signature='MethodType.methodType(boolean.class,String.class,int.class)'
const factory='MethodHandles.publicLookup()'
const entry=(name='"Reserve"')=>`var h=${factory}.findStatic(Api.class,${name},${signature});`
const internal=entry('"Hold"')
const virtual=`var h=${factory}.findVirtual(Worker.class,"apply",${signature});`
const getter=(kind='Getter',name='"Stock"',type='Map')=>
  `var h=${factory}.findStatic${kind}(ledger.Data.class,${name},${type}.class);`
const apply='return (boolean)h.invokeExact(sku,qty);'
const run='return (boolean)h.invoke(sku,qty);'
const write='stock.put(sku,stock.get(sku)-qty); return true;'
const bodies={
  exact:[entry(),apply],
  flexible:[entry(),run],
  boxedResult:[internal,'return (Boolean)h.invoke(sku,qty);'],
  ignoredResult:[internal,'h.invoke(sku,qty); return true;'],
  boundVirtual:[virtual,'Worker target=new Worker();','var bound=h.bindTo(target);','return (boolean)bound.invokeExact(sku,qty);'],
  overridden:[virtual,'Worker target=new Guard();','return (boolean)h.bindTo(target).invoke(sku,qty);'],
  twoBindings:[virtual,'var ready=h.bindTo(new Worker()).bindTo(sku);','return (boolean)ready.invokeExact(qty);'],
  staticBinding:[entry(),'return (boolean)h.bindTo(sku).invokeExact(qty);'],
  insertMiddle:[internal,'var part=MethodHandles.insertArguments(h,1,qty);','return (boolean)part.invokeExact(sku);'],
  insertReceiver:[virtual,'var part=MethodHandles.insertArguments(h,0,new Guard(),sku);','return (boolean)part.invokeExact(qty);'],
  asType:[entry(),'var part=h.asType(MethodType.methodType(Object.class,String.class,short.class));',
    'return (Boolean)(Object)part.invokeExact(sku,(short)qty);'],
  unreflect:['var method=Api.class.getMethod("Hold",String.class,int.class);',
    'var h=MethodHandles.lookup().unreflect(method);',apply],
  staticRead:[getter(),'Map<String,Integer> stock=(Map<String,Integer>)h.invokeExact();','return stock.containsKey(sku);'],
  staticWrite:[getter(),'Map<String,Integer> stock=(Map<String,Integer>)h.invokeExact();',write],
  variableWrite:[getter('VarHandle'),'Map<String,Integer> stock=(Map<String,Integer>)h.getAcquire();',write],
  aliasWrite:[getter('VarHandle'),'var stock=(Map<String,Integer>)h.getVolatile();','var alias=stock; alias.clear(); return true;'],
  finiteName:[entry('qty>0?"Reserve":"Hold"'),apply],
  finiteReceiver:[virtual,'Worker target=qty>0?new Guard():new Worker();','return (boolean)h.bindTo(target).invokeExact(sku,qty);'],
  sharedReceiver:[virtual,'Worker target=qty>0?new Worker():new Child();','return (boolean)h.bindTo(target).invokeExact(sku,qty);'],
  openReceiver:[virtual,'return (boolean)h.bindTo(incoming).invokeExact(sku,qty);'],
  dynamicName:[entry('System.getProperty("stock.method","Reserve")'),apply],
  wrongResult:[internal,'return (Boolean)h.invokeExact(sku,qty);'],
  narrowing:[internal,'return (boolean)h.invoke(sku,(long)qty);'],
  badBinding:[virtual,'return (boolean)h.bindTo(sku).invokeExact(sku,qty);'],
  primitiveBinding:[entry(),'return (boolean)h.bindTo(sku).bindTo(qty).invokeExact();'],
  wideToNarrow:[internal,'var a=h.asType(MethodType.methodType(boolean.class,String.class,long.class));',
    'return (boolean)a.invokeExact(sku,(long)qty);'],
  badIndex:[entry(),'var a=MethodHandles.insertArguments(h,3,qty);','return (boolean)a.invokeExact(sku);'],
  escaped:[entry(),'System.identityHashCode(h);',apply],
  downcast:[internal,'Object key=sku; return (boolean)h.invoke(key,qty);'],
  wrongField:[getter('Getter','"Stock"','HashMap'),'return ((HashMap<?,?>)h.invokeExact()).isEmpty();'],
  missingField:[getter('VarHandle','"Missing"'),'return ((Map<?,?>)h.get()).isEmpty();'],
  arrayDescriptor:['Class<?>[] p={String.class,int.class};',
    internal.replace('String.class,int.class','p'),apply],
  arrayChanged:['Class<?>[] p={String.class,int.class};','p[1]=long.class;',
    internal.replace('String.class,int.class','p'),apply],
  insertPacked:[entry(),'Object[] pair={sku,qty};','var b=MethodHandles.insertArguments(h,0,pair);',
    'return (boolean)b.invokeExact();'],
  withArguments:[internal,'return (Boolean)h.invokeWithArguments(sku,qty);'],
  invokePacked:[virtual,'Object[] args={new Worker(),sku,qty};','return (Boolean)h.invokeWithArguments(args);'],
  invokeAltered:[virtual,'Object[] args={new Worker(),sku,qty};','args[0]=new Guard();',
    'return (Boolean)h.invokeWithArguments(args);'],
  listOverload:[internal,'return (Boolean)h.invokeWithArguments(List.of(sku,qty));'],
  listVariable:[virtual,'var params=List.of(new Worker(),sku,qty);','return (Boolean)h.invokeWithArguments(params);'],
  listMutable:[virtual,'var params=new ArrayList<>(List.of(new Worker(),sku,qty));','params.set(0,new Guard());',
    'return (Boolean)h.invokeWithArguments(params);'],
  exactWide:[internal,'Object key=sku; return (boolean)h.invokeExact(key,qty);'],
  reassignedKey:[internal,'Object key=sku; key=qty;','return (boolean)h.invoke(key,qty);']
}

export function handleFixture() {
  const input=snapshot(path.join(root,'examples/polyglot/java'))
  const source=['package orders;','import inventory.*;','import java.util.*;',
    'import java.lang.invoke.*;','@SuppressWarnings("unchecked")','public final class Checkout {']
  const cases=[]
  for(const [id,body] of Object.entries(bodies)) {
    const start=source.length+1
    source.push(`    public static boolean ${id}(String sku,int qty,Worker incoming) throws Throwable {`,
      ...body.map(s=>'        '+s),'    }')
    cases.push({id,start,end:source.length})
  }
  source.push('}','')
  return {policy:input.policy,guide:input.guide,cases,sources:{...input.sources,
    [client]:source.join('\n'),
    'src/inventory/Worker.java':`package inventory;
public class Worker {
    public boolean apply(String sku,int qty) { return Api.Hold(sku,qty); }
}
`,
    'src/inventory/Guard.java':`package inventory;
public final class Guard extends Worker {
    public boolean apply(String sku,int qty) { return Api.Reserve(sku,qty); }
}
`,
    'src/inventory/Child.java':'package inventory;\npublic final class Child extends Worker {}\n'
  }}
}
