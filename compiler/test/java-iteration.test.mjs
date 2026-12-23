import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/Feed.java'
const id = name=>file+'#'+name
const label = key=>key.split('#')[1]
const header = `package sample;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.stream.Stream;
class Feed {
  static final HashMap<Integer,Integer> eager=new HashMap<>();
  static final HashMap<Integer,Integer> created=new HashMap<>();
  static final HashMap<Integer,Integer> moved=new HashMap<>();
  static final HashMap<Integer,Integer> checked=new HashMap<>();
  static final HashMap<Integer,Integer> other=new HashMap<>();
  static void initialize(){created.clear();}
  static void inspect(){checked.clear();}
  static void advance(){moved.clear();}
`
const cursor = `
  static final class Cursor implements Iterator<Integer> {
    Cursor(){created.clear();}
    public boolean hasNext(){checked.clear();return true;}
    public Integer next(){moved.clear();return 1;}
  }
  static Iterator<Integer> build(){eager.clear();return new Cursor();}
  static Iterator<Integer> forward(){return /* created here */ build();}
`
const scenario = (source,verify,extra={})=>()=>fixture({[file]:source,...extra},async(root,put)=>{
  const ask = (op,args={})=>bus.dispatch(op,args,{root})
  const query = (name,view='possible')=>ask('effects',{start:id(name),view,kind:'write'})
  const check = async(name,expected,view='possible')=>{
    const {items} = await query(name,view)
    assert.deepEqual(items.map(i=>label(i.binding)).sort(),expected,name+' '+view)
    if (view!=='confirmed') assert(items.every(i=>i.truth==='unknown'),name)
  }
  const sync = async(full=false)=>{
    const report = await ask('sync',{full})
    const {facts} = await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {...report,facts}
  }
  const initial = await sync()
  const issues = name=>initial.facts.uncertainties.filter(u=>u.enclosing===id(name))
  return verify({ask,check,query,issues,initial,sync,put,source})
})

test('Java iterator creation, availability checks and advancement keep separate evidence',
  scenario(header+cursor+`
    static void discard(){forward();}
    static void probe(){forward().hasNext();}
    static void pull(){forward().next();}
    static void alias(){var x=build();var y=x;y.next();}
    static void peek(){var x=build();x.hasNext();}
  }`,async({check,initial:{facts},issues})=>{
    for (const name of ['build','forward','discard','probe','pull','alias','peek'])
      await check(name,['eager'],'confirmed')
    for (const name of ['build','forward','discard']) await check(name,['created'])
    for (const name of ['build','forward']) await check(name,['moved'],'deferred')
    await check('discard',[],'deferred')
    for (const name of ['probe','peek']) {
      await check(name,['checked','created'])
      assert.deepEqual(issues(name).map(u=>u.evidence.flow?.targets),[[id('hasNext')]])
    }
    for (const name of ['pull','alias']) await check(name,['created','moved'])
    const [use] = issues('pull')
    assert.equal(use.evidence.flow.consumption,'sync')
    assert.deepEqual(use.evidence.flow.activation.map(a=>label(a.to)),['forward','build'])
    const [body] = use.evidence.flow.targets
    assert(!facts.calls.some(c=>c.to===body))
    for (const name of ['next','hasNext']) assert(!facts.symbols.find(s=>s.id===id(name)).execution)
    assert.equal(facts.symbols.find(s=>s.id===body).execution,'sync')
  }))

test('Java anonymous initializers run on creation and a captured name cannot select an outer field',
  scenario(header+`
    static Iterator<Integer> create(){
      return new Iterator<Integer>(){
        {sample.Feed.initialize();}
        public Integer next(){moved.clear();return 1;}
        public boolean hasNext(){checked.clear();return true;}
      };
    }
    static Iterator<Integer> shadow(HashMap<Integer,Integer> moved){
      return new Iterator<Integer>(){
        public Integer next(){moved.clear();return 1;}
        public boolean hasNext(){return true;}
      };
    }
    static void discarded(){create();}
    static void test(){create().hasNext();}
    static void read(){create().next();}
    static void captured(HashMap<Integer,Integer> data){shadow(data).next();}
  }`,async({check,query})=>{
    await check('create',['created'])
    await check('create',['moved'],'deferred')
    await check('discarded',['created'])
    await check('test',['checked','created'])
    await check('read',['created','moved'])
    await check('captured',[])
    assert.equal((await query('captured')).complete,false)
    for (const name of ['discarded','test','read']) await check(name,[],'confirmed')
  }))

test('Java enhanced for consumes an Iterable and its cursor while iterator() alone only obtains one',
  scenario(header+cursor+`
    static final class Many implements Iterable<Integer> {
      public Iterator<Integer> iterator(){sample.Feed.inspect();return new Cursor();}
    }
    static Iterable<Integer> iterator(){return new Many();}
    static void ignored(){iterator();}
    static void only(){iterator().iterator();}
    static void chain(){iterator().iterator().next();}
    static void each(){for(var v:iterator()){}}
  }`,async({check,query,issues})=>{
    await check('iterator@2',[])
    await check('ignored',[])
    assert.equal((await query('iterator@2')).complete,false)
    await check('only',['checked','created'])
    for (const name of ['chain','each']) {
      await check(name,['checked','created','moved'])
      await check(name,[],'confirmed')
      const events = issues(name)
      assert.equal(events.length,name==='chain' ? 2 : 3)
      assert.equal(new Set(events.map(e=>e.site.column)).size,events.length)
      assert.equal(events.filter(e=>e.evidence.flow?.consumption).length,2)
    }
  }))

test('Java stream callbacks require a genuine source and a terminal operation or cursor use',
  scenario(header+`
    static Stream<Integer> sequence(){return Stream.of(1).map(v->{moved.clear();return v;}).peek(v->checked.clear());}
    static Iterator<Integer> cursor(){return sequence().iterator();}
    static Iterator<Integer> mapped(){return List.of(1).stream().map(v->{other.clear();return v;}).iterator();}
    static void discard(){sequence();}
    static void takeCursor(){sequence().iterator();}
    static void collect(){sequence().toList();}
    static void viaCursor(){cursor().next();}
    static void direct(){sequence().iterator().next();}
    static void viaList(){mapped().next();}
    static Stream<Integer> unknown(Stream<Integer> source){return source.map(v->{other.clear();return v;});}
  }`,async({check,query})=>{
    for (const name of ['sequence','cursor','mapped','discard','takeCursor']) await check(name,[])
    for (const name of ['sequence','cursor']) await check(name,['checked','moved'],'deferred')
    for (const name of ['collect','viaCursor','direct']) {
      await check(name,['checked','moved'])
      await check(name,[],'confirmed')
    }
    await check('viaList',['other'])
    await check('unknown',[],'deferred')
    assert.equal((await query('unknown')).complete,false)
  }))

test('Java an empty JDK source, shadowed factory and a lazy supplier have different lifetimes',
  scenario(header+`
    static Stream<Integer> absent(){return Stream.<Integer>ofNullable(null).map(v->{other.clear();return v;});}
    static Stream<Integer> empty(){return Stream.<Integer>of().map(v->{other.clear();return v;});}
    static java.util.stream.IntStream range(){
      return java.util.stream.IntStream.range(3,3).map(v->{other.clear();return v;});
    }
    static class Provider { Stream<Integer> of(int x){return null;} }
    static Stream<Integer> shadow(Provider Stream){return Stream.of(1).map(v->{other.clear();return v;});}
    static Stream<Integer> seed(){return Stream.generate(()->{created.clear();return 1;});}
    static void ignored(){seed();}
    static void read(){seed().findFirst();}
  }`,async({check,query})=>{
    for (const name of ['absent','empty','range','shadow']) {
      await check(name,[],'deferred')
      assert.equal((await query(name)).complete,false)
    }
    await check('ignored',[])
    await check('seed',['created'],'deferred')
    await check('read',['created'])
    await check('read',[],'confirmed')
  }))

test('Java mutable, competing and unknown creators leave the receiver open',
  scenario(header+cursor+`
    static void change(Iterator<Integer> external){var x=build();x=external;x.next();}
    static void conditional(boolean flag,Iterator<Integer> external){var x=build();if(flag)x=external;x.hasNext();}
    static Iterator<Integer> ambiguous(boolean flag,Iterator<Integer> external){
      if(flag)return external;
      return new Cursor();
    }
    static void use(boolean flag,Iterator<Integer> external){ambiguous(flag,external).next();}
    static void untouched(Iterator<Integer> external){external.next();}
  }`,async({issues,query,check})=>{
    for (const name of ['change','conditional','use','untouched']) {
      assert(issues(name).length && issues(name).every(u=>!u.evidence.flow?.consumption),name)
      assert.equal((await query(name)).complete,false)
    }
    await check('change',['created'])
    await check('conditional',['created'])
    await check('ambiguous',[],'deferred')
  }))

test('Java imported lookalikes and type parameters do not acquire JDK iteration roles',
  scenario(`package sample;
    import java.util.*;
    import java.util.stream.*;
    class Iterator<T> {T next(){return null;}}
    class Iterable<T> {Iterator<T> iterator(){return new Iterator<>();}}
    class Stream<T> {long count(){return 0;}}
    class Feed {
      static Iterator<Integer> custom(){return new Iterator<>();}
      static Iterable<Integer> another(){return new Iterable<>();}
      static Stream<Integer> plain(){return new Stream<>();}
      static <Iterator> Iterator own(Iterator value){return value;}
      static void read(){custom().next();another().iterator();plain().count();}
    }`,async({initial:{facts},issues})=>{
    assert(!facts.deferredResults?.length)
    for (const name of ['custom','another','plain','own'])
      assert(!issues(name).some(u=>u.kind==='unmodeled-boundary'),name)
    assert(issues('read').every(u=>!u.evidence.flow?.consumption))
  }))

const external = `package sample;
  final class External implements java.util.Iterator<Integer> {
    public boolean hasNext(){return true;}
    public Integer next(){sample.Feed.advance();return 1;}
  }`

test('Java changing an iterator implementation expires a consumer review across files',
  scenario(header+`
      static Iterator<Integer> create(){return new External();}
      static void read(){create().next();}
    }`,async({ask,check,initial,sync,put,issues})=>{
    await check('read',['moved'])
    const [use] = issues('read')
    const [to] = use.evidence.flow.targets
    await ask('uncertainty resolve',{id:use.id,to,rationale:'Consume this local iterator.'})
    put({'src/External.java':external.replace('advance','inspect')})
    const edit = await sync()
    assert(edit.stale.includes(use.id))
    await check('read',['checked'])
    await check('read',[],'confirmed')
    assert.equal(edit.factsSha,(await sync(true)).factsSha)
    put({'src/External.java':external})
    assert.equal((await sync()).factsSha,initial.factsSha)
    await check('read',['moved'])
  },{'src/External.java':external}))
