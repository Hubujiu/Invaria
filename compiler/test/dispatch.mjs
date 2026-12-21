import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { snapshot } from '../snapshot.mjs'
import { compile } from '../model.mjs'
import { root } from './fixture.mjs'

function model(lang, edit) {
  const input=snapshot(path.join(root,'examples/polyglot',lang))
  edit(input.sources)
  return compile(input)
}
const codes=m=>m.diagnostics.map(d=>[d.line,d.rule])
const javaClient='src/orders/Checkout.java'
const api='src/inventory/Api.java'
function java(lines, extra={}) {
  return model('java',sources=>{
    Object.assign(sources,extra)
    sources[javaClient]=[
      'package orders; import inventory.Api;',
      'public final class Checkout {',
      '  public static boolean submit(String sku, int qty) throws Exception {',
      ...lines, '  }', '}'
    ].join('\n')
  })
}
const port='src/inventory/Port.java'
const worker='src/inventory/Worker.java'
const impl={
  [port]:'package inventory; public interface Port<T> {boolean apply(T sku, int qty);}',
  [worker]:`package inventory; public class Worker implements Port<String>, Runnable {
    public boolean apply(String sku,int qty) { ledger.Data.Stock.clear();return true; }
    public void run() { ledger.Data.Stock.clear(); }
  }`,
  'src/inventory/Next.java':'package inventory; public final class Next extends Worker {}'
}
const customerCalls=m=>m.facts.calls.filter(c=>c.file===javaClient)

test('javac resolves generic interfaces, inherited overrides, JDK contracts and exact aliases',()=>{
  const m=java([
    'inventory.Port<String> op = new inventory.Next();',
    'var other = (op);',
    'Runnable task = new inventory.Worker();',
    'task.run();',
    'return other.apply(sku,qty);'
  ],impl)
  assert.deepEqual(codes(m),[[7,'PRIVATE_ENTRY'],[8,'PRIVATE_ENTRY']])
  assert.deepEqual(customerCalls(m).map(c=>[c.to,c.proof.kind]),[[worker+'#run','dispatch'],[worker+'#apply','dispatch']])
})
test('public final receiver implements the configured entry through an interface',()=>{
  const m=model('java',s=>{
    s[port]='package inventory; public interface Port {boolean Reserve(String k,int n);}'
    s[api]=s[api].replace('class Api','class Api implements Port').replace('static boolean Reserve','boolean Reserve')
    s[javaClient]=s[javaClient].replace('return Api.Reserve','inventory.Port p = new Api(); return p.Reserve')
  })
  assert.deepEqual(m.diagnostics,[])
  assert.equal(customerCalls(m)[0].to,api+'#Reserve')
  assert(m.entities[0].paths[0])
})
test('javac never guesses unknown or reassigned receivers even with only one implementation',()=>{
  const m=java([
    'inventory.Port<String> op = new inventory.Next();',
    'if(qty>0) op=new inventory.Worker();',
    'return op.apply(sku,qty);',
    '}',
    'void go(inventory.Port<String> op, Runnable action) {',
    'op.apply("tea",0);',
    'action.run();',
    'java.util.function.Consumer<Runnable> ref=Runnable::run;'
  ],impl)
  assert.deepEqual(codes(m),[6,9,10,11].map(n=>[n,'UNRESOLVED']))
  assert.deepEqual(customerCalls(m),[])
})
test('single-use Class/Method aliases and constant signatures resolve public and private architectural entries',()=>{
  const m=java([
    'final String name = "Res"+"erve";',
    'var cls=Class.forName("inventory.Api");',
    'var method=cls.getMethod(name,String.class,int.class);',
    'method.invoke(null,sku,qty);',
    'return (boolean) Api.class.getDeclaredMethod("Hold",String.class,int.class).invoke(null,sku,qty);'
  ])
  assert.deepEqual(codes(m),[[8,'PRIVATE_ENTRY']])
  assert.deepEqual(customerCalls(m).map(c=>[c.to,c.proof.kind]),[[api+'#Reserve','reflection'],[api+'#Hold','reflection']])
})
test('reflection through a typed Map or exact receiver is classified at the effect, including casts',()=>{
  const m=java([
    'var stock=(java.util.Map<?,?>)ledger.Data.class.getField("Stock").get(null);',
    'stock.size();',
    'stock.clear();',
    '((java.util.Map<?,?>)ledger.Data.class.getDeclaredField("Stock").get(null)).clear();',
    'return (boolean)inventory.Worker.class.getMethod("apply",String.class,int.class).invoke(new inventory.Next(),sku,qty);'
  ],impl)
  assert.deepEqual(codes(m),[[6,'OWNER_WRITE'],[7,'OWNER_WRITE'],[8,'PRIVATE_ENTRY']])
  assert.deepEqual(m.facts.accesses.filter(a=>a.file===javaClient).map(a=>[a.kind,a.proof.kind]),
    [['read','reflection'],['write','reflection'],['write','reflection']])
})
test('reflective escapes, runtime names, mismatched arity and handle mutation remain blocked',()=>{
  const m=java([
    'var method=Api.class.getMethod("Reserve",String.class,int.class);',
    'method.setAccessible(true);',
    'method.invoke(null,sku,qty);',
    'Api.class.getMethod(sku,String.class,int.class).invoke(null,sku,qty);',
    'Api.class.getMethod("Reserve",String.class,int.class).invoke(null,sku);',
    'Api.class.getMethod("Reserve",String.class,int.class).invoke(null,qty,sku);',
    'return ledger.Data.class.getField("Stock").get(null)!=null;'
  ])
  assert.deepEqual(customerCalls(m),[])
  assert.deepEqual([...new Set(m.diagnostics.map(d=>d.line))],[4,5,6,7,8,9,10])
  assert.equal(m.diagnostics.at(-1).rule,'UNCERTAIN')
})

const tsApi='src/inventory/api.ts',tsClient='src/orders/checkout.ts'
const hierarchy=`interface Port { run(sku:string, qty:number):boolean }
class Base { run(sku:string, qty:number){ return false } }
class Writer extends Base { run(sku:string, qty:number){return Hold(sku,qty)} }
`
function tsModel(body,setup=hierarchy,client) {
  return model('typescript',s=>{
    s[tsApi]=s[tsApi].replace('export function Reserve',setup+'export function Reserve')
      .replace('return qty > 0 && Hold(sku, qty)',body)
    if(client)s[tsClient]=s[tsClient].replace('return Reserve(sku, qty)',client)
  })
}
test('TypeChecker recovers runtime overrides behind interface, base, aliases and assertions',()=>{
  for(const type of ['Port','Base','Writer']) {
    const m=tsModel('const x:'+type+'=new Writer(); const p=x as Base;return p.run(sku,qty)')
    assert.deepEqual(m.diagnostics,[])
    const call=m.facts.calls.find(c=>c.from===tsApi+'#Reserve')
    assert.equal(call.proof.detail,'Writer.run')
    assert(m.entities[0].paths[0])
    assert(m.facts.calls.some(c=>c.from===call.to&&c.to===tsApi+'#Hold'))
  }
})
test('a concrete factory result cannot be used by other modules as a backdoor into a writer',()=>{
  for(const type of ['Port','Base']) {
    const m=tsModel('Hold(sku,qty); return new Writer()',hierarchy,'return Reserve(sku,qty).run(sku,qty)')
    assert.deepEqual(codes(m),[[4,'PRIVATE_ENTRY']])
    const named=model('typescript',s=>{
      s[tsApi]=s[tsApi].replace('export function Reserve',hierarchy+'export function Reserve')
        .replace('qty: number) {','qty: number): '+type+' {')
        .replace('return qty > 0 && Hold(sku, qty)','Hold(sku,qty);return new Writer()')
      s[tsClient]=s[tsClient].replace('return Reserve(sku, qty)','return Reserve(sku,qty).run(sku,qty)')
    })
    assert.deepEqual(codes(named),[[4,'PRIVATE_ENTRY']])
  }
})
test('open receivers, prototype replacement and alternate return sites are never exact',()=>{
  for(const m of [
    tsModel('let p:Base=new Writer();return p.run(sku,qty)'),
    tsModel('Writer.prototype.run=()=>true;return new Writer().run(sku,qty)'),
    tsModel('if(qty) return new Writer();return new Base()',hierarchy,'return Reserve(sku,qty).run(sku,qty)'),
    tsModel('return p.run(sku,qty)',hierarchy+'declare const p:Port;\n')
  ]){
    assert(m.diagnostics.some(d=>d.rule==='UNRESOLVED' && d.message.includes('dispatch')))
    assert(!m.facts.calls.some(c=>c.to.includes('#run@')))
  }
})
test('TypeScript alternatives retain the two physical methods, including a reflected factory result',()=>{
  for(const m of [
    tsModel('const p:Port=qty>0?new Writer():new Base();return p.run(sku,qty)'),
    tsModel('const p=make(qty);return Reflect.apply(Reflect.get(p,"run"),p,[sku,qty])',
      hierarchy+'function make(n:number):Port{return n?new Writer():new Base()}\n'),
    tsModel('const p=new Writer();const q:any=qty?new Base():qty<0?p:new Writer();return q.run.call(q,sku,qty)')
  ]){
    const unknown=m.diagnostics.filter(d=>d.rule==='UNRESOLVED')
    assert.equal(unknown.length,1,JSON.stringify(m.diagnostics))
    assert.deepEqual(unknown[0].proof.candidates.map(c=>c.name),['Base.run','Writer.run'])
    assert(!m.facts.calls.some(c=>c.to.includes('#run@')))
    assert(!m.entities[0].paths[0])
  }
})
test('TypeScript folds equivalent inherited implementations and refuses partial or reassigned alternatives',()=>{
  const source=hierarchy+'class Another extends Writer {}\n'
  for(const fn of ['p.run(sku,qty)','Reflect.apply(p.run,p,[sku,qty])']){
    const m=tsModel('const p:Port=qty?new Writer():new Another();return '+fn,source)
    assert.deepEqual(m.diagnostics,[])
    assert(m.entities[0].paths[0])
    assert.equal(m.facts.calls.filter(c=>c.to.includes('#run@')).length,1)
  }
  for(const body of [
    'const p:Port=qty?new Writer():qty===0?new Base():other;return p.run(sku,qty)',
    'const p=new Writer();const alias:Port=p;alias.run=()=>false;return p.run(sku,qty)',
    'const p=new (Base as typeof Writer)();return p.run(sku,qty)',
    'const p:Port='+'qty?new Writer():'.repeat(16)+'new Base();return p.run(sku,qty)'
  ]){
    const m=tsModel(body,source+'declare const other:Port;\n')
    assert(m.diagnostics.some(d=>d.rule==='UNRESOLVED'),body)
    assert(!m.diagnostics.some(d=>d.proof?.candidates),body)
    assert(!m.facts.calls.some(c=>c.to.includes('#run@')),body)
  }
})
test('a frozen, exclusively called table resolves by actual constant. Escape keeps the writer reference',()=>{
  const m=tsModel("const table=Object.freeze({run:Hold}); const key='run'; return table[key](sku,qty)")
  assert.deepEqual(m.diagnostics,[])
  assert(m.facts.calls.some(c=>c.to===tsApi+'#Hold' && c.proof?.kind==='dispatch'))
  const escape=tsModel("const table=Object.freeze({run:Hold});return table")
  assert.deepEqual(escape.diagnostics.map(d=>d.rule),['UNCERTAIN'])
})
const tsSnippet=lines=>model('typescript',s=>{
  s[tsClient]=["import {Stock} from '../ledger/data.ts'",...lines].join('\n')
})
test('literal keys use actual initialized values, including a misleading TypeScript assertion',()=>{
  const m=tsSnippet([
    "const key = 'clear' as 'get'",
    "Stock[key]('tea')",
    "const k='del'+'ete'; (Stock as any)[k]('tea')",
    "function f(action:'get'|'delete'){Stock[action]('tea')}"
  ])
  assert.deepEqual(codes(m),[[3,'OWNER_WRITE'],[4,'OWNER_WRITE'],[5,'UNCERTAIN']])
  assert.equal(m.facts.accesses.find(a=>a.line===3&&a.file===tsClient).method,'clear')
})
test('standard Map reflection has one effect per invocation and retains mutable result handling',()=>{
  const m=tsSnippet([
    'Reflect.apply(Map.prototype.clear, Stock, [])',
    'Reflect.get(Stock,"clear").call(Stock)',
    'Reflect.apply(Stock.set,Stock,["tea",2])',
    'Map.prototype.delete.call(Stock,"tea")',
    'Reflect.apply(Map.prototype.get,Stock,["tea"])',
    'const returned=Reflect.apply(Stock.set,Stock,["tea",3])',
    'function fake(Reflect:{apply:(fn:unknown,x:unknown,y:number[])=>void}){Reflect.apply(Map.prototype.clear, Stock, [])}'
  ])
  assert.deepEqual(codes(m).sort(([a,x],[b,y])=>a-b || x.localeCompare(y)),[
    [2,'OWNER_WRITE'],[3,'OWNER_WRITE'],[4,'OWNER_WRITE'],[5,'OWNER_WRITE'],
    [7,'OWNER_WRITE'],[7,'UNCERTAIN'],[8,'UNCERTAIN']
  ])
  assert.deepEqual(m.facts.accesses.filter(a=>a.file===tsClient&&a.proof).map(a=>a.method),['clear','clear','set','delete','get','set'])
})
test('Reflect.get on a namespace and Reflect.apply on an imported function keep the true API target',()=>{
  for(const [code,rule] of [
    [`import * as api from '../inventory/api.ts'; Reflect.get(api,'Reserve')('tea',2)`,null],
    [`import * as api from '../inventory/api.ts'; Reflect.get(api,'Hold')('tea',2)`,'PRIVATE_ENTRY'],
    [`import {Reserve} from '../inventory/api.ts'; Reflect.apply(Reserve,null,['tea',2])`,null]
  ]) {
    const m=tsSnippet([code])
    assert.deepEqual(m.diagnostics.map(d=>d.rule),rule?[rule]:[])
    assert(m.facts.calls.some(c=>c.file===tsClient && c.proof?.kind==='reflection'))
  }
})

const goApi='src/inventory/api.go',goClient='src/orders/checkout.go'
const goModel=(client,extra='')=>model('go',s=>{
  s[goApi]+='\ntype Writer struct{}\nfunc (Writer) Force(){clear(ledger.Stock)}\n'+extra
  s[goClient]='package orders\n'+client
})
test('go/types follows interface conversions and promoted methods through stable aliases only',()=>{
  const m=goModel(`import "inventory"
type Port interface{Force()}
func Submit(unknown Port) {
  var target Port=inventory.Writer{}
  p:=target
  p.Force()
  Port(inventory.Writer{}).Force()
  unknown.Force()
}`)
  assert.deepEqual(codes(m),[[7,'PRIVATE_ENTRY'],[8,'PRIVATE_ENTRY'],[9,'UNRESOLVED']])
  assert.deepEqual(m.facts.calls.filter(c=>c.file===goClient).map(c=>[c.to,c.proof.kind]),
    [1,2].map(()=>[goApi+'#Writer.Force','dispatch']))
})
test('Go SDK reflection binds constant method names, direct calls and actual map mutation sites',()=>{
  const m=goModel(`import ("inventory";"ledger"; r "reflect")
func Submit(key string) {
  const name="For"+"ce"
  r.ValueOf(inventory.Writer{}).MethodByName(name).Call(nil)
  r.ValueOf(inventory.Reserve).Call([]r.Value{r.ValueOf("tea"),r.ValueOf(2)})
  r.ValueOf(ledger.Stock).Clear()
  r.ValueOf(ledger.Stock).SetMapIndex(r.ValueOf(key),r.ValueOf(0))
  r.ValueOf(ledger.Stock).MapIndex(r.ValueOf(key))
}`)
  assert.deepEqual(codes(m),[[5,'PRIVATE_ENTRY'],[7,'OWNER_WRITE'],[8,'OWNER_WRITE']])
  assert.deepEqual(m.facts.calls.filter(c=>c.file===goClient).map(c=>[c.to,c.proof.kind]),
    ['Writer.Force','Reserve'].map(k=>[goApi+'#'+k,'reflection']))
  assert.deepEqual(m.facts.accesses.filter(a=>a.file===goClient).map(a=>a.kind),['write','write','read'])
})
test('Go runtime member selection, unresolved method values and reflection handle escapes cannot grant entry',()=>{
  const m=goModel(`import ("inventory";"ledger";"reflect")
func Submit(name string) {
  reflect.ValueOf(inventory.Writer{}).MethodByName(name).Call(nil)
  v:=reflect.ValueOf(ledger.Stock)
  if v.Len()>0 {v.Clear()}
}`)
  for(const line of [4,5,6])assert(m.diagnostics.some(d=>d.line===line && d.status==='unknown'))
  assert(!m.facts.calls.some(c=>c.file===goClient))
})

test('runtime identity survives erased types and direct reflective invocation with an identical receiver',()=>{
  for(const body of [
    'const p:any=new Writer();return p.run(sku,qty)',
    'const p:Port=new Writer();return Reflect.apply(p.run,p,[sku,qty])',
    'const p:Base=new Writer();return p.run.call(p,sku,qty)',
    'const p:Port=new Writer();return Reflect.apply(Reflect.get(p,"run"),p,[sku,qty])'
  ]) {
    const m=tsModel(body)
    assert.deepEqual(m.diagnostics,[],body+' '+JSON.stringify(m.diagnostics))
    const c=m.facts.calls.find(c=>c.from===tsApi+'#Reserve')
    assert.match(c.proof.detail,/Writer\.run/)
    assert(m.entities[0].paths[0])
  }
})
test('detached methods, replaced prototypes, intrinsic mutation and union receivers cannot forge an owner path',()=>{
  for(const body of [
    'const p:Base=new Writer();const f=p.run;return f(sku,qty)',
    'const p:Port=new Writer();const f=p.run;return f(sku,qty)',
    'const p:Port=new Writer();return Reflect.get(p,"run")(sku,qty)',
    'const p:Port=new Writer();return Reflect.apply(p.run,new Base(),[sku,qty])',
    'const p=new Writer();Object.assign(p,{run:()=>true});return p.run(sku,qty)',
    'const p=new Writer();(p as any).run=()=>false;return p.run(sku,qty)',
    'const p:any=qty?new Writer():new Base(); return p.run(sku,qty)',
    'const p:any=qty?new Writer():new Base(); return Reflect.get(p,sku)(sku,qty)',
    'Reflect.apply=()=>1;return Reflect.apply(Hold,null,[sku,qty])'
  ]) {
    const m=tsModel(body)
    assert(m.diagnostics.some(d=>d.status==='unknown'),body)
    assert.equal(m.entities[0].paths[0],null,body)
    assert(!m.facts.calls.some(c=>c.from===tsApi+'#Reserve'),body)
  }
})

test('Go reflection verifies literal argument type, arity and scalar result selector before accepting an invocation',()=>{
  const m=goModel(`import ("inventory";r "reflect")
func run(input []r.Value) {
  r.ValueOf(inventory.Reserve).Call(nil)
  r.ValueOf(inventory.Reserve).Call(input)
  r.ValueOf(inventory.Reserve).Call([]r.Value{r.ValueOf(1),r.ValueOf("bad")})
  r.ValueOf(inventory.Reserve).Call([]r.Value{r.ValueOf("tea"),r.ValueOf(2)})[0].Bool()
  r.ValueOf(inventory.Reserve).Call([]r.Value{r.ValueOf("tea"),r.ValueOf(2)})[0].Int()
}`)
  assert.deepEqual(m.facts.calls.filter(c=>c.file===goClient).map(c=>c.line),[7,8])
  assert.deepEqual([...new Set(m.diagnostics.map(d=>d.line))],[4,5,6,8])
})

test('Java SAM invocation follows a single-use static or bound reference only at its invocation',()=>{
  const m=java([
    'java.util.function.BiFunction<String,Integer,Boolean> entry=Api::Reserve;',
    'var alias=entry;',
    'alias.apply(sku,qty);',
    'Runnable action=new inventory.Next()::run;',
    'action.run();',
    'java.util.function.BiFunction<String,Integer,Boolean> write=Api::Hold;',
    'return write.apply(sku,qty);'
  ],impl)
  assert.deepEqual(customerCalls(m).map(c=>[c.to,c.line,c.proof.kind,c.proof.origin.line]),[
    [api+'#Reserve',6,'dispatch',4],[worker+'#run',8,'dispatch',7],[api+'#Hold',10,'dispatch',9]
  ])
  assert.deepEqual(codes(m),[[8,'PRIVATE_ENTRY'],[10,'PRIVATE_ENTRY']])
})
test('reassigned, returned, unbound or reused Java method handles cannot license a write',()=>{
  const m=java([
    'Runnable twice=new inventory.Worker()::run;',
    'twice.run(); twice.run();',
    'java.util.function.Consumer<inventory.Worker> unbound=inventory.Worker::run;',
    'unbound.accept(new inventory.Worker());',
    'java.util.function.BiFunction<String,Integer,Boolean> entry=Api::Reserve;',
    'entry=Api::Hold;',
    'return entry.apply(sku,qty);',
    '}',
    'Runnable exported() { return new inventory.Next()::run;'
  ],impl)
  assert.deepEqual(customerCalls(m),[])
  assert.deepEqual(codes(m),[4,5,5,6,8,9,12].map(line=>[line,'UNRESOLVED']))
})
const other='src/inventory/Express.java'
const closed={
  [port]:'package inventory; public sealed interface Port permits Worker,Express {boolean apply(String key, int qty);}',
  [worker]:'package inventory; public final class Worker implements Port {public boolean apply(String sku,int qty){return Api.Reserve(sku,qty);}}',
  [other]:'package inventory; public final class Express implements Port {public boolean apply(String sku,int qty){return Api.Hold(sku,qty);}}'
}
const receives=['return Api.Reserve(sku,qty);','}',
  'boolean forward(inventory.Port op){','return op.apply("tea",1);']
test('sealed Java alternatives expose both declaration sites, without adding two invented call edges',()=>{
  const m=java(receives,closed)
  assert.deepEqual(codes(m),[[7,'UNRESOLVED']])
  assert.deepEqual(customerCalls(m).map(c=>c.to),[api+'#Reserve'])
  assert.deepEqual(m.diagnostics[0].proof.candidates.map(c=>[c.file,c.name,c.line]),[
    [other,'inventory.Express.apply',1],[worker,'inventory.Worker.apply',1]
  ])
  const open=java(receives,{...closed,[other]:closed[other].replace('final','non-sealed')})
  assert.deepEqual(codes(open),[[7,'UNRESOLVED']])
  assert(!open.diagnostics[0].proof?.candidates)
})
test('sealed classes and explicit alternatives resolve one inherited implementation when all branches agree',()=>{
  const m=java([
    'inventory.Worker one = qty>0 ? new inventory.Worker() : new inventory.Next();',
    'one.apply(sku,qty);',
    ...receives
  ],{...impl,[port]:'package inventory; public sealed interface Port permits Worker {boolean apply(String key, int qty);}',
     [worker]:impl[worker].replace('class Worker','sealed class Worker').replace('Port<String>, Runnable','Port, Runnable permits Next')})
  assert.deepEqual(codes(m),[[5,'PRIVATE_ENTRY'],[9,'PRIVATE_ENTRY']])
  assert.deepEqual(customerCalls(m).map(c=>c.to),[worker+'#apply',api+'#Reserve',worker+'#apply'])
})
test('an explicit conditional can close an open Java interface without treating the repository as closed',()=>{
  const m=java(['inventory.Port op=qty>0?new inventory.Express():new inventory.Worker();','return op.apply(sku,qty);'],
    {...closed,[port]:closed[port].replace('sealed ','').replace(' permits Worker,Express','')})
  assert.deepEqual(codes(m),[[5,'UNRESOLVED']])
  assert.deepEqual(m.diagnostics[0].proof.candidates.map(c=>c.file),[other,worker])
})

test('Java reflection checks each arm and the actual signature before reporting alternatives',()=>{
  const choice=name=>java([
    'String op=qty>0?"Reserve":'+name+';',
    'var m=Api.class.getMethod(op,String.class,int.class);',
    'return (boolean)m.invoke(null,sku,qty);'
  ])
  const exact=choice('"Res"+"erve"')
  assert.deepEqual(codes(exact),[])
  assert.deepEqual(customerCalls(exact).map(c=>c.to),[api+'#Reserve'])
  const mixed=choice('"Hold"')
  assert.deepEqual(codes(mixed),[[6,'UNRESOLVED']])
  assert.deepEqual(mixed.diagnostics[0].proof.candidates.map(c=>c.name),['inventory.Api.Hold','inventory.Api.Reserve'])
  assert.deepEqual(customerCalls(mixed),[])
  for(const expr of ['"NotThere"','sku']) {
    const unknown=choice(expr)
    assert(unknown.diagnostics.length && !unknown.diagnostics.some(d=>d.proof?.candidates))
    assert.deepEqual(customerCalls(unknown),[])
  }
})

test('ECMAScript detects indirect dynamic code by standard library identity at the reference',()=>{
  const m=model('typescript',s=>{
    s[tsClient]=`const load=eval
const build=Function
const call=globalThis["eval"]
const compiler=globalThis.Function
Reflect.apply(eval,undefined,['1'])
const {eval: other}=globalThis
const lib=globalThis
const key='ev'+'al'
const alias=globalThis[key as 'eval']
export {load,build,call,compiler,alias,lib,other}`
  })
  const issues=m.facts.problems.filter(p=>p.message.includes('Dynamic code'))
  assert.deepEqual(issues.map(p=>p.line),[1,2,3,4,5,6,7,9])
  assert(m.diagnostics.every(d=>d.status==='unknown'))
  const benign=model('typescript',s=>{
    s[tsClient]=`type Fn=typeof Function
const tools={eval:(x:number)=>x}
function Function(){return globalThis.Math.max(1,2)}
export function Checkout(){return tools.eval(Function())}`
  })
  assert.deepEqual(benign.diagnostics,[])
})

test('Java follows private final fields and all direct callers of a non-escaping private helper',()=>{
  const m=java([
    'send(new inventory.Next(),sku,qty);',
    'return middle(service,sku,qty);',
    '}',
    'private static final inventory.Port<String> service=new inventory.Worker();',
    'private static boolean middle(inventory.Port<String> p,String sku,int qty){',
    'return send(p,sku,qty);',
    '}',
    'private static boolean send(inventory.Port<String> p,String sku,int qty){',
    'var alias=p;',
    'return alias.apply(sku,qty);',
    '}',
    'private static boolean direct(String sku,int qty){',
    'return service.apply(sku,qty);'
  ],impl)
  assert.deepEqual(codes(m),[[13,'PRIVATE_ENTRY'],[16,'PRIVATE_ENTRY']])
  assert.deepEqual(customerCalls(m).filter(c=>c.proof?.kind==='dispatch').map(c=>c.to),[worker+'#apply',worker+'#apply'])
})
test('javac checks every private constructor and the full prepacked signature before resolving a call',()=>{
  const m=java([
    'new Job(new inventory.Worker()).execute();',
    'new Job(new inventory.Next(), 0).execute();',
    'Object service=new Api();',
    'Class<?>[] sig={String.class,int.class};',
    'Object[] values={sku,qty};',
    'service.getClass().getMethod("Reserve",sig).invoke(null,values);',
    'return (boolean)Api.class.getMethod("Hold",new Class<?>[]{String.class,int.class}).invoke(null,new Object[]{sku,qty});',
    '}',
    'static final class Job {',
    '  private final Runnable receiver;',
    '  private Job(Runnable r) { this.receiver=r; }',
    '  private Job(inventory.Next r,int n) { this(r); }',
    '  void execute() { receiver.run(); }'
  ],impl)
  assert.deepEqual(codes(m),[[10,'PRIVATE_ENTRY'],[16,'PRIVATE_ENTRY']])
  assert.deepEqual(customerCalls(m).filter(c=>['reflection','dispatch'].includes(c.proof?.kind))
    .filter(c=>!c.to.startsWith(javaClient)).map(c=>[c.to,c.proof.kind]),[
    [api+'#Reserve','reflection'],[api+'#Hold','reflection'],[worker+'#run','dispatch']
  ])
})
test('open, delegated, mutable, annotated and escaped constructor sources keep their review obligation',()=>{
  const m=java([
    'new Open(new inventory.Worker()).a();',
    'new Escaped(new inventory.Worker()).b();',
    'java.util.function.Function<Runnable,Escaped> f=Escaped::new;',
    'new Changed(new inventory.Worker()).c();',
    'new Marked(new inventory.Worker()).d();',
    'new Proxy(new inventory.Worker()).e();',
    'return true;',
    '}',
    'static class Open {private final Runnable r; Open(Runnable x){this.r=x;} void a(){r.run();}}',
    'static class Escaped {private final Runnable r; private Escaped(Runnable x){this.r=x;} void b(){r.run();}}',
    'static class Changed {private Runnable r; private Changed(Runnable x){this.r=x;} void c(){r.run();}}',
    'static class Marked {@Deprecated private final Runnable r; private Marked(Runnable x){this.r=x;} void d(){r.run();}}',
    'static class Proxy {private final Runnable r; private Proxy(Runnable x){this.r=x;} Proxy(Runnable x, int n){this(x);} void e(){r.run();}'
  ],impl)
  assert.deepEqual(codes(m),[6,12,13,14,15,16].map(n=>[n,'UNRESOLVED']))
  assert(!customerCalls(m).some(c=>c.to===worker+'#run'))
})
test('prepacked reflection rejects a cast to Object, mutable or escaped arrays and an open runtime class',()=>{
  const m=java([
    'Class<?>[] sig={String.class,int.class};',
    'sig[0]=String.class;',
    'Api.class.getMethod("Reserve",sig).invoke(null,new Object[]{sku,qty});',
    'Object[] values={sku,qty};',
    'var escape=values;',
    'Api.class.getMethod("Reserve",String.class,int.class).invoke(null,values);',
    'Api.class.getMethod("Reserve",String.class,int.class).invoke(null,(Object)new Object[]{sku,qty});',
    'Api.class.getMethod("Reserve",String.class,int.class).invoke(null,new Object[]{qty,sku});',
    'return false;',
    '}',
    'void open(Object obj, Object[] args) throws Exception {',
    'obj.getClass().getMethod("Reserve",String.class,int.class).invoke(null,args);'
  ])
  assert.deepEqual([...new Set(m.diagnostics.map(d=>d.line))],[6,9,10,11,15])
  assert(m.diagnostics.every(d=>d.rule==='UNRESOLVED'))
  assert.deepEqual(customerCalls(m),[])
})
test('pass-through arguments fail closed for open, recursive, annotated and escaped private dispatch',()=>{
  const m=java([
    'forward(new inventory.Worker());',
    'cycle(new inventory.Worker());',
    'observe(new inventory.Worker());',
    'var ref=(java.util.function.Consumer<Runnable>) Checkout::observe;',
    'annotated(new inventory.Worker());',
    'return true;',
    '}',
    'static void publicCaller(Runnable x){forward(x);}',
    'private static void forward(Runnable task){task.run();}',
    'private static void cycle(Runnable task){task.run();cycle(task);}',
    'private static void observe(Runnable task){task.run();}',
    '@Deprecated private static void annotated(Runnable task){task.run();'
  ],impl)
  assert.deepEqual(codes(m),[7,12,13,14,15].map(l=>[l,'UNRESOLVED']))
  assert(!customerCalls(m).some(c=>c.to===worker+'#run'))
})
test('distinct concrete callers produce candidates and no invented dispatch edge',()=>{
  const m=java([
    'send(new inventory.Worker(),sku,qty);',
    'return send(new inventory.Express(),sku,qty);',
    '}',
    'private static boolean send(inventory.Port p,String sku,int qty){return p.apply(sku,qty);'
  ],{...closed,[port]:closed[port].replace('sealed ','').replace(' permits Worker,Express','')})
  assert.deepEqual(codes(m),[[7,'UNRESOLVED']])
  assert.deepEqual(m.diagnostics[0].proof.candidates.map(c=>c.file),[other,worker])
  assert(!customerCalls(m).some(c=>c.proof?.kind==='dispatch'))
})

const handleClient=(body,extra={})=>model('java',s=>{
  Object.assign(s,extra)
  s[javaClient]=`package orders;
import inventory.*;
import java.lang.invoke.*;
public final class Checkout {
  public static boolean submit(String sku,int qty) throws Throwable {
${body}
  }
}`
})
test('signature-polymorphic invokeExact matches both the MethodType and the actual invocation descriptor',()=>{
  const m=handleClient(`    var lookup=MethodHandles.publicLookup();
    var type=MethodType.methodType(boolean.class,String.class,int.class);
    var entry=lookup.findStatic(Api.class,"Reserve",type);
    boolean kept=(boolean)entry.invokeExact(sku,qty);
    var first=MethodHandles.lookup().findVirtual(Worker.class,"apply",MethodType.methodType(boolean.class,String.class,int.class));
    Worker target=new Next();
    boolean applied=(boolean)first.invokeExact(target,sku,qty);
    var internal=MethodHandles.lookup().findStatic(Api.class,"Hold",MethodType.methodType(boolean.class,String.class,int.class));
    return (boolean)internal.invokeExact(sku,qty);`,impl)
  assert.deepEqual(codes(m),[[12,'PRIVATE_ENTRY'],[14,'PRIVATE_ENTRY']])
  assert.deepEqual(customerCalls(m).map(c=>[c.proof.kind,c.proof.origin.line,c.to]),[
    ['reflection',8,api+'#Reserve'],['reflection',10,worker+'#apply'],['reflection',13,api+'#Hold']
  ])
})
test('unknown handle names, invocation type mismatch, adaptation, escape and unproven receivers cannot authorize entry',()=>{
  const attempts=[
    ['sku','boolean','int','(boolean)','qty','invokeExact'],
    ['"Reserve"','int','int','(int)','qty','invokeExact'],
    ['"Reserve"','boolean','long','(boolean)','(long)qty','invokeExact'],
    ['"Reserve"','boolean','int','(Boolean)','qty','invokeExact'],
    ['"Reserve"','boolean','int','(boolean)','Integer.valueOf(qty)','invokeExact'],
    ['"Reserve"','boolean','int','(boolean)','(long)qty','invoke'],
  ]
  const m=handleClient(attempts.map(([name,result,parameter,cast,qty,method],i)=>
    `    var h${i}=MethodHandles.lookup().findStatic(Api.class,${name},MethodType.methodType(${result}.class,String.class,${parameter}.class));
    var out${i}=${cast}h${i}.${method}(sku,${qty});`).join('\n')+`
    var escaped=MethodHandles.lookup().findStatic(Api.class,"Reserve",MethodType.methodType(boolean.class,String.class,int.class));
    System.out.println(escaped);
    return (boolean)escaped.invokeExact(sku,qty);
  }
  static boolean pass(Worker candidate) throws Throwable {
    var open=MethodHandles.lookup().findVirtual(Worker.class,"apply",MethodType.methodType(boolean.class,String.class,int.class));
    return (boolean)open.invokeExact(candidate,"tea",1);`,impl)
  assert.deepEqual(customerCalls(m),[])
  assert(m.diagnostics.every(d=>d.rule==='UNRESOLVED'))
  assert.deepEqual([...new Set(m.diagnostics.map(d=>d.line))],[7,9,11,13,15,17,18,20,24])
  assert.deepEqual(m.diagnostics.filter(d=>d.proof?.origin).map(d=>[d.line,d.proof.origin.line]),
    [[7,6],[9,8],[11,10],[13,12],[15,14],[17,16],[24,23]])
  assert.equal(m.diagnostics.filter(d=>d.line===18).length,1,'Escaped handle retains one separate lookup')
})

test('Go reflection follows single-use handles and literal argument slices to the actual terminal only',()=>{
  const m=goModel(`import ("inventory"; "ledger"; r "reflect")
func checkout(){
  alias:=r.ValueOf(inventory.Writer{})
  action:=alias.MethodByName("Force")
  op:=action
  op.Call(nil)
  fn:=r.ValueOf(inventory.Reserve)
  qty:=r.ValueOf(2)
  args:=[]r.Value{r.ValueOf("tea"),qty}
  fn.Call(args)[0].Bool()
  lookup:=r.ValueOf(ledger.Stock)
  key:=r.ValueOf("tea")
  lookup.MapIndex(key)
  update:=r.ValueOf(ledger.Stock)
  (update).SetMapIndex(r.ValueOf("tea"),r.ValueOf(0))
  remove:=r.ValueOf(ledger.Stock)
  remove.SetMapIndex(r.ValueOf("tea"),r.Value{})
}`)
  assert.deepEqual(codes(m),[[7,'PRIVATE_ENTRY'],[16,'OWNER_WRITE'],[18,'OWNER_WRITE']])
  assert.deepEqual(m.facts.calls.filter(c=>c.file===goClient).map(c=>[c.to,c.line,c.proof.origin.line]),
    [[goApi+'#Writer.Force',7,4],[goApi+'#Reserve',11,8]])
  assert.deepEqual(m.facts.accesses.filter(a=>a.file===goClient).map(a=>[a.kind,a.line,a.proof.origin.line]),
    [['read',14,12],['write',16,15],['write',18,17]])
})
test('Go mismatched reflected map parameters, captures and reassigned handles retain review without proved effects',()=>{
  const m=goModel(`import ("inventory"; "ledger"; r "reflect")
func checkout(x interface{}){
  r.ValueOf(ledger.Stock).SetMapIndex(r.ValueOf(42),r.ValueOf(1))
  r.ValueOf(ledger.Stock).SetMapIndex(r.ValueOf("tea"),r.ValueOf("1"))
  r.ValueOf(ledger.Stock).SetMapIndex(r.ValueOf("tea"),r.ValueOf(x))
  escaped:=r.ValueOf(ledger.Stock)
  go func(){escaped.Clear()}()
  v:=r.ValueOf(ledger.Stock)
  v=r.ValueOf(map[string]int{})
  v.Clear()
  args:=[]r.Value{r.ValueOf("tea"),r.ValueOf(2)}
  args[0]=r.ValueOf(4)
  r.ValueOf(inventory.Reserve).Call(args)
}`)
  assert(m.diagnostics.every(d=>d.status==='unknown'))
  for(const n of [4,5,6,7,8,9,10,11,14])assert(m.diagnostics.some(d=>d.line===n),'missing line '+n)
  assert(!m.facts.calls.some(c=>c.file===goClient))
  assert(!m.facts.accesses.some(a=>a.file===goClient && a.kind!=='unknown'))
})

const providers=`
type Port interface { Force() }
type Backup struct{ Writer }
type Other struct{}
func (*Other) Force(){clear(ledger.Stock)}
`
const goFactory=(maker,invocation='p.Force()',args='flag')=>goModel(`import ("inventory"${invocation.includes('reflect.')?'; "reflect"':''})
func Submit(flag bool) {
  p:=inventory.Choose(${args})
  ${invocation}
}`,providers+maker+'\n')
test('go/types unifies promoted implementations and lists distinct interface and reflection targets',()=>{
  for(const invoke of ['p.Force()','reflect.ValueOf(p).MethodByName("Force").Call(nil)']){
    const proof=invoke.startsWith('p.')?'dispatch':'reflection'
    const maker='func Choose(flag bool) Port { if flag { return Writer{} }; return '
    const one=goFactory(maker+'Backup{} }',invoke)
    // The factory is independently private, even if the method is open.
    assert.deepEqual(codes(one),[[4,'PRIVATE_ENTRY'],[5,'PRIVATE_ENTRY']])
    assert.deepEqual(one.facts.calls.filter(c=>c.file===goClient && c.line===5).map(c=>[c.to,c.proof.kind]),
      [[goApi+'#Writer.Force',proof]])
    const two=goFactory(maker+'&Other{} }',invoke)
    assert.deepEqual(codes(two),[[4,'PRIVATE_ENTRY'],[5,'UNRESOLVED']])
    const d=two.diagnostics[1]
    assert.equal(d.proof.kind,proof)
    assert.deepEqual(d.proof.candidates.map(c=>[c.target,c.surface]),
      ['Other.Force','Writer.Force'].map(name=>[goApi+'#'+name,'private']))
    assert(!two.facts.calls.some(c=>c.file===goClient && c.line===5))
  }
})

test('Go factory summaries require every return, reject named results and never enumerate an open parameter',()=>{
  for(const maker of [
    'func Choose(flag bool) (r Port) {defer func(){r=&Other{}}();return Writer{}}',
    'func Choose(flag bool) Port { if flag{return Writer{}};return nil }',
    'func Choose(flag bool) Port { if flag{return Writer{}};return Choose(true) }',
    'func Choose(flag bool) Port { '+'if flag{return Writer{}};'.repeat(16)+'return &Other{} }',
    'func Choose(flag bool) Port { if flag{return Writer{}}; var q Port=&Other{}; return q }'
  ]){
    const m=goFactory(maker)
    assert.deepEqual(codes(m),[[4,'PRIVATE_ENTRY'],[5,'UNRESOLVED']],maker)
    assert(!m.diagnostics[1].proof?.candidates)
    assert(!m.facts.calls.some(c=>c.file===goClient && c.line===5))
  }
  const p=goFactory('func Choose(flag bool,p Port) Port {if flag{return Writer{}};return p}',undefined,'flag,inventory.Writer{}')
  assert.deepEqual(codes(p),[[4,'PRIVATE_ENTRY'],[5,'UNRESOLVED']])
  assert(!p.diagnostics[1].proof?.candidates)
})

test('Go reflection with incompatible alternatives never emits a method edge',()=>{
  const m=goFactory('func Choose(flag bool) Port { if flag{return Writer{}}; return &Other{} }',
    'reflect.ValueOf(p).MethodByName("Force").Call([]reflect.Value{reflect.ValueOf(42)})')
  assert(m.diagnostics.some(d=>d.status==='unknown'))
  assert(!m.diagnostics.some(d=>d.proof?.candidates))
  assert(!m.facts.calls.some(c=>c.file===goClient && c.line===5))
})

test('a typeof signature, callback slot or assertion cannot manufacture a TypeScript entry call',()=>{
  const fake=[
    'return injected(sku,n)',
    'return box.Reserve(sku,n)',
    'return (unsafe as typeof Reserve)(sku,n)',
    'const call=injected; return call(sku,n)',
    'const cb=injected.bind(null);return cb(sku,n)',
    'return (unsafe as typeof import("../inventory/api.ts")).Reserve(sku,n)',
    'return Reflect.apply(injected,null,[sku,n])',
    'return injected.call(null,sku,n)',
    'return Reflect.get(box,"Reserve")(sku,n)',
    'const f=Object.freeze({debit:injected});return f.debit(sku,n)'
  ]
  const good=[
    'return (Reserve as typeof Reserve)(sku,n)',
    'const call=Reserve;return call(sku,n)',
    'const call=Reserve;return Reflect.apply(call,null,[sku,n])'
  ]
  const lines=[...fake,...good].map((expr,i)=>`export function f${i}(sku:string,n:number,injected:typeof Reserve,box:{Reserve:typeof Reserve},unsafe:any){${expr}}`)
  const m=model('typescript',s=>{
    s[tsClient]=["import {Reserve} from '../inventory/api.ts'",...lines].join('\n')
  })
  assert.deepEqual(codes(m),fake.map((_,i)=>[i+2,'UNRESOLVED']))
  assert.deepEqual(m.facts.calls.filter(c=>c.file===tsClient).map(c=>[c.line,c.to]),
    good.map((_,i)=>[i+fake.length+2,tsApi+'#Reserve']))
})

test('a factory signature without a runtime function cannot supply a concrete receiver',()=>{
  const m=tsModel('const f:typeof make=unknown;return f().run(sku,qty)',
    hierarchy+'function make():Port{return new Writer()}\ndeclare const unknown:typeof make;\n')
  assert(m.diagnostics.some(d=>d.status==='unknown'))
  assert(!m.facts.calls.some(c=>c.from===tsApi+'#Reserve'))
})
