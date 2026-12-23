import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const file='src/Feed.java', external='src/Rows.java', id=name=>file+'#'+name
const pool=new WorkerPool()
test.after(()=>pool.close())
const header=`package sample;
import java.util.HashMap;
import java.util.Iterator;
final class Feed {
  static final HashMap<Integer,Integer> built=new HashMap<>();
  static final HashMap<Integer,Integer> opened=new HashMap<>();
  static final HashMap<Integer,Integer> created=new HashMap<>();
  static final HashMap<Integer,Integer> checked=new HashMap<>();
  static final HashMap<Integer,Integer> moved=new HashMap<>();
  static final HashMap<Integer,Integer> other=new HashMap<>();
  static void build(){built.clear();}
  static void acquire(){opened.clear();}
  static void make(){created.clear();}
  static void probe(){checked.clear();}
  static void advance(){moved.clear();}
  static void changed(){other.clear();}
`
const cursor=`
  static final class Cursor implements Iterator<Integer> {
    Cursor(){sample.Feed.make();}
    public boolean hasNext(){sample.Feed.probe();return true;}
    public Integer next(){sample.Feed.advance();return 1;}
  }
`
const rows=`
  static final class Rows implements Iterable<Integer> {
    Rows(){sample.Feed.build();}
    public Iterator<Integer> iterator(){sample.Feed.acquire();return new Cursor();}
  }
`
const run=(body,check,extra={})=>()=>fixture({[file]:header+body+'}\n',...extra},async(root,put)=>{
  const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root,actor:'human'}))
  const scan=async(changes={},full=false)=>{
    put(changes)
    const {factsSha,stale}=await ask('sync',{full})
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {factsSha,stale,facts,issues:name=>facts.uncertainties.filter(u=>u.enclosing===id(name))}
  }
  const query=(name,view='confirmed')=>ask('effects',{start:id(name),kind:'write',view})
  async function open(name,expected=[]) {
    const result=await query(name)
    assert.equal(result.complete,false,name)
    assert.equal(result.staticTruth,'unknown',name)
    assert.deepEqual(result.items,[],name)
    const {items}=await query(name,'possible')
    assert(items.every(i=>i.truth==='unknown'),name)
    assert.deepEqual(items.map(i=>i.binding.split('#')[1]).sort(),expected,name)
  }
  await check(await scan(),{ask,scan,query,open})
})

test('enhanced for without a known cursor leaves an implicit call open, including through a helper',run(cursor+`
  static void visit(Iterable<Integer> values){for(int v:values){break;}}
  static <T extends Iterable<Integer>> void generic(T values){for(var v:values){break;}}
  static void lambda(){Iterable<Integer> values=()->new Cursor();for(int x:values){break;}}
  static void caller(){visit(()->new Cursor());}
  static void replace(Iterable<Integer> values){
    Iterable<Integer> data=()->new Cursor();
    data=values;
    for(int x:data){break;}
  }
`,async({issues},{open})=>{
  for (const name of ['visit','generic','lambda','replace']) {
    await open(name)
    assert(issues(name).some(u=>u.kind==='unmodeled-boundary' && !u.evidence.candidates.length))
  }
  await open('caller')
}))

test('an array loop is independent of iterator calls and preserves the body and source effects',run(`
  static final int[] field={1};
  static int[] numbers(){return new int[]{1};}
  static int[] load(){opened.clear();return new int[]{1};}
  static void direct(int[] xs){for(int x:xs){}}
  static void suffix(int xs[]){for(int x:xs){}}
  static void objects(String[] words){for(String word:words){}}
  static void local(){int[] xs={1};for(int x:xs){}}
  static void inline(){for(var x:new int[]{1}){}}
  static void cast(Object value){for(int x:(int[])value){}}
  static void global(){for(var x:field){}}
  static void call(){for(int x:numbers()){}}
  static void effects(){for(int x:load()){moved.clear();}}
`,async({issues},{query})=>{
  for (const name of ['direct','suffix','objects','local','inline','cast','global','call','effects']) {
    const result=await query(name)
    assert.equal(result.complete,true,name)
    assert.equal(result.staticTruth,name==='effects'?'true':'false',name)
    assert.deepEqual(issues(name),[],name)
  }
  assert.deepEqual((await query('effects')).items.map(i=>i.binding).sort(),[id('moved'),id('opened')])
}))

test('an explicit implementation contributes only candidates at the actual execution stage',run(cursor+rows+`
  static Rows concrete(){return new Rows();}
  static Cursor reader(){return new Cursor();}
  static void alloc(){new Cursor();}
  static void has(){reader().hasNext();}
  static void nextOne(){new Cursor().next();}
  static void explicit(){new Rows().iterator().next();}
  static void inline(){for(int x:new Rows()){break;}}
  static void through(){for(int x:concrete()){break;}}
  static void alias(){var source=new Rows();for(int x:source){break;}}
  static void parameter(Rows source){for(int x:source){break;}}
  static final Rows stable=new Rows();
  static void global(){for(int x:stable){break;}}
  static void anonymous(){for(int x:new Iterable<Integer>(){
    public Iterator<Integer> iterator(){sample.Feed.acquire();return new Cursor();}
  }){break;}}
`,async({facts,issues},{open,query})=>{
  const access=['checked','created','moved','opened']
  await open('alloc',['created'])
  await open('reader',['created'])
  await open('concrete',['built'])
  await open('has',['checked','created'])
  await open('nextOne',['created','moved'])
  await open('explicit',['built','created','moved','opened'])
  assert.deepEqual((await query('reader','deferred')).items.map(i=>i.binding),[id('moved')])
  for(const name of ['inline','alias','through']) await open(name,['built',...access])
  for(const name of ['parameter','global','anonymous']) await open(name,access)
  for(const name of ['inline','through','alias','parameter','global','anonymous']) {
    assert.equal(new Set(issues(name).map(u=>u.site.column)).size,issues(name).length,name)
    assert(!facts.calls.some(c=>c.from===id(name) && !c.to.endsWith('#concrete')),name)
  }
}))

test('constructor ambiguity, initializers and a missing cursor body keep independent gaps',run(`
  static final class Rows implements Iterable<Integer> {
    Rows(int x){sample.Feed.build();}
    Rows(String x){sample.Feed.changed();}
    public Iterator<Integer> iterator(){sample.Feed.acquire();return null;}
  }
  static final class More implements Iterable<Integer> {
    {sample.Feed.build();}
    public Iterator<Integer> iterator(){return null;}
  }
  static void init(){new More();}
  static void anonymous(){
    new Iterator<Integer>(){
      {initialize();}
      private void initialize(){sample.Feed.build();}
      public boolean hasNext(){return true;}
      public Integer next(){return 1;}
    };
  }
  static void choose(){new Rows(1);}
  static void visit(Rows rows){for(int x:rows){}}
`,async({issues},{open})=>{
  await open('choose')
  await open('init')
  await open('anonymous')
  await open('visit',['opened'])
  assert(issues('visit').some(u=>u.kind==='unmodeled-boundary'))
}))

test('matching names and a replaced local do not prove a specific iterator',run(cursor+rows+`
  static final class LooksSimilar {
    public Iterator<Integer> iterator(){sample.Feed.changed();return new Cursor();}
  }
  static LooksSimilar fake(){return new LooksSimilar();}
  static void uncertain(Rows initial, Rows replacement){
    if (replacement!=null) initial=replacement;
    for(int x:initial){break;}
  }
`,async({issues},{open,query})=>{
  assert.deepEqual(issues('fake'),[])
  assert.deepEqual((await query('fake','deferred')).items,[])
  await open('uncertain')
  assert(issues('uncertain').every(u=>!u.evidence.flow?.targets?.length))
}))

const other=`package sample;
import java.util.Iterator;
final class Rows implements Iterable<Integer> {
  public Iterator<Integer> iterator(){sample.Feed.acquire();return new Feed.Cursor();}
}
`
test('changing the external iterator method invalidates review, including after restoration',run(cursor+`
  static void visit(){for(int x:new Rows()){break;}}
`,async({factsSha,issues},{ask,scan,open})=>{
  await open('visit',['checked','created','moved','opened'])
  const target=external+'#iterator'
  const {id}=issues('visit').find(u=>u.evidence.flow?.targets.includes(target))
  await ask('uncertainty resolve',{id,to:target,rationale:'Inspect this declared version of the iterator.'})
  const update=await scan({[external]:other.replace('acquire','changed')})
  assert(update.stale.includes(id))
  await open('visit',['checked','created','moved','other'])
  assert.equal(update.factsSha,(await scan({},true)).factsSha)
  const restored=await scan({[external]:other})
  assert.equal(restored.factsSha,factsSha)
  assert.equal((await ask('uncertainty inspect',{id})).uncertainty.status,'stale')
  await open('visit',['checked','created','moved','opened'])
},{[external]:other}))
