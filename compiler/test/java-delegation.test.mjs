import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const file='src/Action.java', other='src/Companion.java'
const id=name=>file+'#'+name
const pool=new WorkerPool()
test.after(()=>pool.close())
const scenario=(source,check,extra={})=>()=>fixture({[file]:source,...extra},async(root,put)=>{
  const ask=(name,args={})=>pool.run(()=>bus.dispatch(name,args,{root,actor:'human'}))
  const scan=async(changes={},full=false)=>{
    put(changes)
    const {factsSha,stale}=await ask('sync',{full})
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const issues=name=>facts.uncertainties.filter(u=>u.enclosing===id(name))
    const targets=name=>issues(name).filter(u=>u.evidence.flow?.role==='invoke')
      .flatMap(u=>u.evidence.flow.targets).sort()
    return {factsSha,stale,facts,issues,targets}
  }
  const query=(name,view='possible')=>ask('effects',{start:id(name),kind:'write',view})
  const open=async(name,...expected)=>{
    const result=await query(name)
    assert.equal(result.complete,false,name)
    assert.deepEqual(result.items.map(i=>i.binding).sort(),expected.map(id).sort(),name)
    assert(result.items.every(i=>i.truth==='unknown'),name)
    assert.deepEqual((await query(name,'confirmed')).items,[],name)
  }
  await check(await scan(),{ask,scan,query,open})
})

test('Iterable and variable arity methods stay open and use the compile-time argument shape',scenario(`
import java.util.*;
class Action {
  java.io.File folder, entry;
  Iterable<String> field;
  <T> void pass(Iterable<? extends T> values){folder.delete();}
  <T> void pass(T... values){entry.delete();}
  void indexed(String[] values){pass(values);}
  void suffix(String values[]){pass(values);}
  void packed(String... values){pass(values);}
  void array(){pass(new String[]{"x"});}
  void strings(){pass("a","b");}
  void single(){pass("a");}
  void empty(){pass();}
  void collection(List<String> values){pass(values);}
  void iterable(Iterable<?> values){pass(values);}
  void inherited(){pass(this.field);}
  void cast(Object obj){pass((Iterable<?>)obj);}
  void alias(List<String> values){var items=values;pass(items);}
  void created(){pass(new ArrayList<String>());}
  void factory(){pass(List.of("a","b"));}
  void outer(){pass(field);}
  void hidden(String[] field){pass(field);}
  void typed(Iterable<?> values){this.pass(values);}
  void opaque(Object input){pass(unresolved(input));}
  void unknown(){pass(null);}
  void untyped(){pass(()->null);}
  void collision(int a){entry.delete();}
  void collision(long a){folder.delete();}
  void ambiguous(){collision(1);}
  void numeric(int... a){entry.delete();}
  void numeric(long a){folder.delete();}
  void uncertain(){numeric(1);}
  void clash(Iterable<?> a){folder.delete();}
  void clash(Object... a){entry.delete();}
  <Iterable> void shadow(Iterable value){clash(value);}
}`,async({facts,targets},{open})=>{
  const iterable=['collection','iterable','inherited','cast','alias','created','factory','outer','typed']
  const packed=['indexed','suffix','packed','array','strings','single','empty','hidden']
  const unknown=['opaque','unknown','untyped','ambiguous','uncertain','shadow']
  for(const name of iterable) {
    assert.deepEqual(targets(name),[id('pass@1')],name)
    await open(name,'Action.folder::file')
  }
  for(const name of packed) {
    assert.deepEqual(targets(name),[id('pass@2')],name)
    await open(name,'Action.entry::file')
  }
  for(const name of unknown) {
    assert.deepEqual(targets(name),[],name)
    await open(name)
  }
  assert(!facts.calls.some(c=>c.to.startsWith(id('pass@'))))
}))

test('Open calls retain only their own fixed arguments through multiple levels of delegation',scenario(`
import java.io.File;
class Action {
  File red, blue, unused;
  void remove(File input){input.delete();}
  void relay(File value){remove(value);}
  void begin(File value,String... labels){relay(value);}
  void first(){begin(red);}
  void second(){begin(blue,"tag");}
  void both(){begin(red,"a","b");begin(blue);}
  void wrong(){begin();}
  void reorder(Object... entries){entries[0]=null;}
  void hold(){reorder(unused,red);}
}`,async({facts,targets,issues},{open})=>{
  for(const name of ['first','second']) assert.deepEqual(targets(name),[id('begin')])
  assert.deepEqual(targets('wrong'),[])
  assert.deepEqual(targets('hold'),[id('reorder')])
  assert(!facts.calls.length)
  await open('first','Action.red::file')
  await open('second','Action.blue::file')
  await open('both','Action.red::file','Action.blue::file')
  await open('wrong')
  await open('hold')
  const evidence=issues('remove').find(u=>u.reason.code==='VALUE_WRITE').evidence.flow
  assert.deepEqual(evidence.parameter,{owner:id('remove'),index:0})
  assert(evidence.steps.every(s=>s.conditional))
}))

test('new and this(...) dispatch only through actual constructor bodies, never constructor references',scenario(`
import java.io.File;
class Action {
  File red, blue;
  static final class Job {
    Job(File input){this(input,0);}
    Job(File value,int count){this(count,value,"x");}
    Job(int count,File sink,String... tags){sink.delete();}
  }
  void first(){new Job(red);}
  void second(){new Job(blue);}
  void direct(){new Job(red,1);}
  java.util.function.Function<File,Job> reference(){return Job::new;}
  static final class Ambiguous {
    Ambiguous(int number){new Job(null);}
    Ambiguous(String text){}
  }
  void unknown(){new Ambiguous(1);}
  void local(){class Job{Job(File f){}} new Job(red);}
}`,async({facts,targets,issues},{open,query})=>{
  for(const name of ['first','second']) assert.deepEqual(targets(name),[id('Action.Job.<init>@1')])
  assert.deepEqual(targets('Action.Job.<init>@1'),[id('Action.Job.<init>@2')])
  assert.deepEqual(targets('Action.Job.<init>@2'),[id('Action.Job.<init>@3')])
  assert.deepEqual(targets('direct'),[id('Action.Job.<init>@2')])
  await open('first','Action.red::file')
  await open('second','Action.blue::file')
  await open('direct','Action.red::file')
  assert(!facts.calls.length)
  assert.deepEqual(targets('unknown'),[])
  await open('unknown')
  for(const name of ['reference','local']){
    assert.deepEqual(targets(name),[])
    assert.deepEqual((await query(name)).items,[])
  }
  assert(!issues('reference').length)
}))

test('A callback argument executes only at a real interface call inside a selected body',scenario(`
import java.util.HashMap;
class Action {
  static final HashMap<String,String> left=new HashMap<>(), right=new HashMap<>();
  static void one(){left.clear();}
  static void two(){right.clear();}
  static final class Job {
    Job(Runnable task){this(task,1);}
    Job(Runnable work,int count){work.run();}
  }
  static final class Holder {
    private final Runnable slot;
    Holder(Runnable task){this.slot=task;}
  }
  void first(){new Job(Action::one);}
  void second(){new Job(Action::two);}
  void keep(){new Holder(Action::one);}
  void save(){new Holder(()->two());}
  void ignore(Runnable... callbacks){}
  void run(Runnable action,Runnable... rest){action.run();}
  void many(){ignore(Action::one, Action::two);}
  void few(){run(Action::one,Action::two);}
  void lambda(){run(()->two(),()->one());}
}`,async({facts,targets},{open})=>{
  for(const name of ['keep','save','many']) await open(name)
  for(const name of ['first','few']) await open(name,'left')
  for(const name of ['second','lambda']) await open(name,'right')
  assert.deepEqual(targets('keep'),[id('Action.Holder.<init>')])
  assert.deepEqual(targets('save'),[id('Action.Holder.<init>')])
  assert.deepEqual(targets('many'),[id('ignore')])
  assert.deepEqual(targets('Action.Job.<init>@2'),[id('one'),id('two')])
  assert.deepEqual(targets('Action.Holder.<init>'),[])
  assert(!facts.calls.some(c=>!c.from.includes('.<lambda>')))
}))

const helper=`package bridge;
import java.util.HashMap;
final class Companion {
  static final HashMap<Integer,Integer> first=new HashMap<>(), second=new HashMap<>();
  static <T> void claim(Iterable<? extends T> items){first.clear();}
  static <T> void claim(T... items){second.clear();}
}`
test('An external overloaded static method stays open and a changed body expires the exact review',scenario(`
package bridge;
import java.util.List;
class Action {
  void choose(List<String> values){Companion.claim(values);}
  void several(){Companion.claim("a","b");}
  void packed(String... values){Companion.claim(values);}
  <Companion> void masked(String... values){Companion.claim(values);}
}`,async({facts,factsSha,issues,targets},{ask,scan,query,open})=>{
  const target=other+'#claim@1'
  assert.deepEqual(targets('choose'),[target])
  assert.deepEqual(targets('several'),[other+'#claim@2'])
  assert.deepEqual(targets('packed'),[other+'#claim@2'])
  assert(!facts.calls.length)
  await open('masked')
  assert.deepEqual((await query('choose')).items.map(i=>i.binding),[other+'#first'])
  const {id}=issues('choose').find(u=>u.evidence.flow?.targets.includes(target))
  await ask('uncertainty resolve',{id,to:target,rationale:'Review the declared overload used by this call.'})
  const changed=await scan({[other]:helper.replace('first.clear()', 'second.clear()')})
  assert(changed.stale.includes(id))
  assert.equal(changed.factsSha,(await scan({},true)).factsSha)
  assert.deepEqual((await query('choose')).items.map(i=>i.binding),[other+'#second'])
  const restored=await scan({[other]:helper})
  assert.equal(restored.factsSha,factsSha)
  assert.equal((await ask('uncertainty inspect',{id})).uncertainty.status,'stale')
},{[other]:helper}))

test('Only compatible element types and visible JDK declarations distinguish a fixed Iterable',scenario(`
package bridge;
import java.util.*;
class Action {
  void accept(Iterable<String> values){}
  void accept(String... values){}
  void list(List<String> values){accept(values);}
  void strings(String text){accept(text);}
  void array(String[] values){accept(values);}
  void names(String... values){accept(Arrays.asList(values));}
  void concrete(ArrayList<String> values){accept(values);}
  void incompatible(List<Integer> values){accept(values);}
  void other(Integer[] values){accept(values);}
  void wrong(List<String> a,List<String> b){accept(a,b);}
  void generic(Iterable<Integer> values){}
  void generic(Object... values){}
  void broad(List<String> values){generic(values);}
  <String> void hidden(List<String> values){accept(values);}
  void shadow(List<String> values){class Arrays {} accept(Arrays.asList(values));}
  void local(){class List<T> {} List<String> values=new List<>();accept(values);}
  void unbound(){accept(unavailable());}
  static class Source implements Iterable<String> {
    public Iterator<String> iterator(){return null;}
  }
  void typed(Source source){accept(source);}
  void create(){accept(new Source());}
}`,async({facts,targets})=>{
  for(const name of ['list','names','concrete','typed','create']) assert.deepEqual(targets(name),[id('accept@1')],name)
  for(const name of ['strings','array']) assert.deepEqual(targets(name),[id('accept@2')],name)
  assert.deepEqual(targets('broad'),[id('generic@2')])
  for(const name of ['incompatible','other','wrong','hidden','shadow','local','unbound'])
    assert.deepEqual(targets(name),[],name)
  assert(!facts.calls.length)
}))

test('Qualified construction, competing local names and type collisions cannot borrow a constructor',scenario(`
package bridge;
class Action {
  class Part { Part(int x){} }
  void foreign(Outer outer){outer.new Part(0);}
  void own(){new Part(0);}
  void local(){class Part {} new Part(0);}
  <Part> void type(){new Part(0);}
  void duplicate(){new Duplicate(0);}
}
class Outer {
  class Part { Part(int x){} }
}
class Duplicate { Duplicate(int x){} }
`,async({targets,issues})=>{
  assert.deepEqual(targets('own'),[id('Action.Part.<init>')])
  assert(issues('foreign').some(u=>u.kind==='dynamic-dispatch'))
  for(const name of ['foreign','local','type','duplicate']) assert.deepEqual(targets(name),[],name)
},{[other]:'package bridge; interface Duplicate {}'}))

test('A missing body remains a competing overload, and a nested static class uses its own namespace',scenario(`
class Action {
  static native void touch(String value);
  static void touch(Object value){}
  static void direct(){touch("x");}
  static void explicit(){Action.touch("x");}
  static final class Helper {
    static <T> void visit(Iterable<T> items){}
    static <T> void visit(T... values){}
    static void fixed(){}
  }
  void nested(Iterable<String> source){Helper.visit(source);}
  void packed(String... list){Helper.visit(list);}
  void obvious(){Helper.fixed();}
  <Helper> void hidden(String... list){Helper.visit(list);}
  void local(){class Helper {} Helper.visit("x");}
  static final class Deferred {
    native void change(String value);
    void change(Object value){}
  }
  void invisible(Deferred target){target.change("x");}
}`,async({facts,targets},{open})=>{
  assert(!facts.calls.length)
  assert.deepEqual(targets('nested'),[id('visit@1')])
  assert.deepEqual(targets('packed'),[id('visit@2')])
  assert.deepEqual(targets('obvious'),[id('fixed')])
  for(const name of ['direct','explicit','invisible','hidden','local']){
    assert.deepEqual(targets(name),[],name)
    await open(name)
  }
}))

test('A local overload hides a static import and a named package cannot see unnamed nested types',scenario(`
package bridge;
import static utility.Companion.apply;
class Action {
  static <T> void apply(Iterable<T> items){}
  static <T> void apply(T... values){}
  void local(Iterable<String> values){apply(values);}
  void packed(String... values){apply(values);}
  void outside(Iterable<String> values){Detached.Nested.apply(values);}
  void allocation(){new Detached.Nested();}
}`,async({facts,targets})=>{
  assert.deepEqual(facts.calls,[])
  assert.deepEqual(targets('local'),[id('apply@1')])
  assert.deepEqual(targets('packed'),[id('apply@2')])
  assert.deepEqual(targets('outside'),[])
  assert.deepEqual(targets('allocation'),[])
},{
  [other]:'package utility; public class Companion { public static void apply(Object input){} }',
  'src/Detached.java':'class Detached { static class Nested { Nested(){} static void apply(Object value){} } }'
}))
