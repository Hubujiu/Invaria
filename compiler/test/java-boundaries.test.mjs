import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file='src/Service.java'
const id=name=>file+'#'+name
const scan=(source,check,extra={})=>fixture({[file]:source,...extra},async(root,put)=>{
  const run=(name,args={})=>bus.dispatch(name,args,{root})
  const sync=async(changes={},full=false)=>{
    put(changes)
    const {factsSha,stale}=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {factsSha,facts,stale}
  }
  const query=(name,options={})=>run('effects',{start:id(name),view:'possible',...options})
  const inspect=(facts,name)=>facts.uncertainties.filter(u=>u.enclosing===id(name))
  return check((await sync()).facts,{query,inspect,sync,run})
})

test('Returning a Java stream opens a deferred frontier without inventing its storage',()=>scan(`
import java.io.*;
class Service {
  private final InputStream[] ports;
  private final Writer writer;
  Service(InputStream[] ports, Writer writer) { this.ports=ports; this.writer=writer; }
  InputStream select(int which) { return ports[which]; }
  Writer send() { return writer; }
  InputStream absent() { return null; }
  InputStream local() { return new ByteArrayInputStream(new byte[0]); }
  InputStream[] group() { return ports; }
  class Mask<InputStream> { InputStream custom() { return stored; } }
}`,async(f,{query,inspect})=>{
  assert.deepEqual(f.resources,[])
  for (const [name,verb] of [['select','read'],['send','write']]) {
    const [boundary]=inspect(f,name).filter(u=>u.kind==='unmodeled-boundary')
    assert.match(boundary.reason.summary,new RegExp('may be used to '+verb))
    assert.deepEqual(boundary.evidence.candidates,[])
    assert.equal(boundary.evidence.candidateSetClosed,false)
    const result=await query(name)
    assert.equal(result.complete,false)
    assert.equal(result.staticComplete,false)
    assert.deepEqual(result.items,[])
  }
  for (const name of ['absent','local','group','custom']) {
    assert.deepEqual(inspect(f,name).filter(u=>u.kind==='unmodeled-boundary'),[])
    assert.equal((await query(name)).complete,true)
  }
}))

test('Shadowing the Java stream type removes the delayed frontier on an incremental rebuild',()=>scan(`
package pkg;
import java.io.*;
class Service { InputStream supply() { return stored; } }
`,async(f,{sync,query})=>{
  assert.equal((await query('supply')).complete,false)
  const changed=await sync({'src/Other.java':'package pkg; class InputStream {}'})
  assert.equal((await query('supply')).complete,true)
  assert.equal(changed.factsSha,(await sync({},true)).factsSha)
  await sync({'src/Other.java':null})
  assert.equal((await query('supply')).complete,false)
}))

test('Only a final exact LinkedHashMap in explicit access order can be changed by a lookup',()=>{
  const source=`import java.util.*;
class Service {
  final Map<Integer,String> ordered = new LinkedHashMap<>(16,0.8f,true);
  final Map<Integer,String> ordinary = new LinkedHashMap<>();
  final Map<Integer,String> configured = new LinkedHashMap<>(16,0.8f,flag);
  final Map<Integer,String> subclass = new LinkedHashMap<>(16,0.8f,true) {};
  Map<Integer,String> mutable = new LinkedHashMap<>(16,0.8f,true);
  void fetch(int key) { ordered.get(key); }
  void fallback(int key) { var alias=ordered; alias.getOrDefault(key,""); }
  void check(int key) { ordered.containsKey(key); }
  void others(int key) { ordinary.get(key); configured.get(key); subclass.get(key); mutable.get(key); }
  void absent(Map<Integer,String> ordered) { ordered.get(1); }
}`
  return scan(source,async(f,{query,sync})=>{
    const hidden=id('Service.ordered')
    for(const name of ['fetch','fallback']) {
      const answer=await query(name,{binding:hidden})
      assert.deepEqual(answer.items.map(x=>x.kind).sort(),['read','write'])
      assert(answer.items.every(x=>x.truth==='unknown'))
      assert.equal(answer.counts.confirmed,0)
    }
    for(const name of ['check','others','absent']) assert.deepEqual((await query(name,{kind:'write'})).items,[])
    const edit=await sync({[file]:source.replace('0.8f,true','0.8f,false')})
    assert.deepEqual((await query('fetch')).items.map(x=>x.kind),['read'])
    assert.equal(edit.factsSha,(await sync({},true)).factsSha)
  })
})

test('Rebinding a Java Path never writes file contents and invalidates dependent reviews',()=>{
  const source=`import java.nio.file.*;
class Service {
  Path file;
  Path other;
  Service(Path initial) { file=initial; }
  void reset() { this.file=null; }
  void replace() { file=other; }
  void use() throws Exception { Files.delete(file); }
  void update() throws Exception { file=Files.writeString(other,"v"); }
}`
  return scan(source,async(f,{run,sync,query,inspect})=>{
    const target=id('Service.file'),other=id('Service.other')
    assert(!f.accesses.some(a=>a.binding===target || a.binding===other))
    for(const name of ['Service.<init>','reset','replace']) {
      const result=await query(name,{kind:'write'})
      assert.deepEqual(result.items,[])
      assert.equal(result.truth,'false')
    }
    assert.deepEqual((await query('update',{kind:'write'})).items.map(x=>x.binding),[other])
    const pick=f=>inspect(f,'use').find(u=>u.reason.code==='VALUE_WRITE')
    const original=pick(f)
    const from=id('use')
    await sync({'invaria.bindings.json':{version:1,bindings:[{id:'file',from,target,kind:'write',
      expression:'Files.delete(file)',evidence:[from],complete:false,rationale:'Reviewed the path stored in this field.'}]}})
    const {generationId,reviewDigest}=await run('bindings preview')
    await run('bindings import',{generationId,reviewDigest})
    const changed=await sync({[file]:source.replace('this.file=null','this.file=Path.of("new")')})
    assert.notEqual(pick(changed.facts).evidence.flow.digest,original.evidence.flow.digest)
    assert(changed.stale.includes(original.id))
    assert.equal(changed.factsSha,(await sync({},true)).factsSha)
  })
})

test('Member classes invoke their lexical instance and typed receivers through open candidates',()=>{
  const source=`package p;
import java.io.File;
class Service {
  File local;
  private void expire() { local.delete(); }
  class Stage {
    void direct() { Service.this.expire(); }
    void implicit() { expire(); }
    void consume(Item input) { input.read(); }
    void masked() { class Item { void read() {} } new Item().read(); }
    void replaced(Item input) { input=unknown(); input.read(); }
    void allocated() { new Item().read(); }
    void uncertain(Item input) { input.work(1); }
    void nested() { var item = new Item(); item.read(); }
  }
  class Item {
    File payload;
    void read() { payload.exists(); }
    void work(int n) { payload.delete(); }
    void work(long n) { payload.exists(); }
  }
  static class Standalone { void illegal() { expire(); } }
  class Sub extends Base { void inherited() { expire(); } }
  class Generic<Item> { void erased(Item input) { input.read(); } }
}
class Base { void expire() {} }
class Item { void read() {} }
`
  return scan(source,async(f,{query,sync})=>{
    const hits=async name=>(await query(name)).items.filter(x=>x.location).map(x=>x.binding)
    for (const name of ['direct','implicit']) {
      assert.deepEqual(await hits(name),[id('Service.local::file')])
      assert(!(await query(name)).complete)
    }
    for (const name of ['consume','allocated','nested']) {
      assert.deepEqual(await hits(name),[id('Service.Item.payload::file')])
      assert(!(await query(name)).complete)
    }
    for (const name of ['masked','replaced','uncertain','illegal','inherited','erased']) assert.deepEqual(await hits(name),[])
    assert(!f.calls.some(c=>['direct','implicit','consume','allocated','nested'].includes(c.from.split('#')[1])))
    const change=await sync({[file]:source.replace('void read() { payload.exists(); }','void read() {}')})
    for (const name of ['consume','allocated','nested']) assert.deepEqual(await hits(name),[])
    assert.equal(change.factsSha,(await sync({},true)).factsSha)
  })
})

test('Java file factories project only the selected root and preserve separate sibling names',()=>{
  const source=`import java.io.*;
class Service {
  File root, other;
  private final Member member = new Member();
  class Member {
    String key;
    File child(int sequence) { return new File(root, key + sequence); }
    File sibling(int sequence) { return new File(root, key + sequence + "-v2"); }
    File explicit(int sequence) { return new File(Service.this.other, key + sequence); }
    File external(File root, String path) { return new File(root, path); }
  }
  void consume() { File name=member.child(0); name.delete(); }
  void inspect() { member.explicit(1).exists(); }
  void rename() { member.sibling(1).renameTo(member.child(1)); }
  void secondary() { member.sibling(1).exists(); }
  void one() { member.external(root, "a").delete(); }
  void two() { member.external(other, "b").delete(); }
  void opaque() { member.external(lookup(), "a").delete(); }
  InputStream open() throws Exception { return new FileInputStream(member.child(0)); }
  void create() throws Exception { new FileInputStream(member.child(0)).close(); }
  InputStream memory() { return new ByteArrayInputStream(new byte[0]); }
  class Mask extends Parent {
    File hidden(int seq) { return new File(root, String.valueOf(seq)); }
    void ambiguous() { hidden(1).delete(); }
  }
}
class Parent { File root; }
`
  return scan(source,async(f,{query,sync})=>{
    const hits=async name=>(await query(name)).items.filter(x=>x.location).map(x=>{
      assert.equal(x.truth,'unknown')
      return x.kind+' '+x.binding.split('#')[1]
    })
    for(const name of ['consume','rename','one']) assert.deepEqual(await hits(name),['write Service.root::directory'])
    assert.deepEqual(await hits('inspect'),['read Service.other::directory'])
    assert.deepEqual(await hits('two'),['write Service.other::directory'])
    assert.deepEqual(await hits('open'),['read Service.root::directory'])
    for(const name of ['secondary','opaque','create','memory','ambiguous']) assert.deepEqual(await hits(name),[])
    for(const name of ['secondary','opaque','ambiguous']) assert(!(await query(name)).complete)
    const change=await sync({[file]:source.replace('new File(root, key + sequence);','new File(other, key + sequence);')})
    assert.deepEqual(await hits('consume'),['write Service.other::directory'])
    assert.deepEqual(await hits('secondary'),['read Service.root::directory'])
    assert.equal(change.factsSha,(await sync({},true)).factsSha)
  })
})

test('Only submitting a known task to a known JDK pool yields an open execution candidate',()=>{
  const source=`package p;
import java.io.File;
import java.util.concurrent.*;
class Service {
  File target;
  final ExecutorService pool = new ThreadPoolExecutor(0,2,0,TimeUnit.SECONDS,new LinkedBlockingQueue<>());
  final ScheduledThreadPoolExecutor timer = new ScheduledThreadPoolExecutor(1);
  final Callable<Void> later = new Callable<Void>() {
    public Void call() { purge(); return null; }
  };
  final Runnable action = new Runnable() { public void run() { purge(); } };
  final ExecutorService wrapper = new ScheduledThreadPoolExecutor(1) {};
  ExecutorService changing = new ScheduledThreadPoolExecutor(1);
  void purge() { target.delete(); }
  Callable<Void> keep() { return later; }
  void register() { observe(later); }
  void invokeLater() { pool.submit(later); }
  void runNow() { pool.execute(action); }
  void lambda() { timer.schedule(() -> purge(),1, TimeUnit.SECONDS); }
  void storeOnly() { Runnable f=()->purge(); }
  void alias() { var executor=new ScheduledThreadPoolExecutor(1); executor.submit(action); }
  void custom() { var executor = new Other(); executor.submit(action); }
  void replace() { var executor=new ScheduledThreadPoolExecutor(1); executor=opaque(); executor.submit(action); }
  void unknown(ExecutorService pool) { pool.submit(later); }
  void changed() { changing.submit(later); wrapper.submit(later); }
  void wrong() { pool.execute(later); pool.submit(later, null); }
  void masked(Callable<Void> later) { pool.submit(later); }
}
class Other { void submit(Runnable request) {} }
`
  return scan(source,async(f,{query,sync,inspect})=>{
    const hits=async name=>(await query(name)).items.filter(x=>x.location)
    for(const name of ['invokeLater','runNow','lambda','alias']) {
      const [item]=await hits(name)
      assert.equal(item?.binding,id('Service.target::file'),name)
      assert.equal(item.truth,'unknown')
      const [u]=inspect(f,name).filter(x=>x.reason.summary.includes('Submitted task'))
      assert(u?.evidence.flow.open)
      assert.equal(u.evidence.candidateSetClosed,false)
      assert(!f.calls.some(c=>c.from===id(name)))
    }
    for (const name of ['keep','register','storeOnly','custom','replace','unknown','changed','wrong','masked'])
      assert.deepEqual(await hits(name),[],name)
    const change=await sync({'src/OtherType.java':'package p; class ThreadPoolExecutor {}'})
    assert.deepEqual(await hits('invokeLater'),[])
    assert.deepEqual(await hits('runNow'),[])
    assert.equal((await hits('lambda')).length,1)
    assert.equal(change.factsSha,(await sync({},true)).factsSha)
  })
})

test('Returned reader arrays require an unaliased private handoff from a real file',()=>{
  const source=`import java.io.*;
class Service {
  File first, second;
  private static class Reading {
    private final InputStream[] contents;
    private Reading(InputStream[] incoming) { this.contents=incoming; }
    InputStream select(int i) { return contents[i]; }
    InputStream absent() { return contents[1]; }
    int width() { return contents.length; }
  }
  Reading acquire() throws Exception {
    InputStream[] ports=new InputStream[2];
    ports[0]=new FileInputStream(first);
    return new Reading(ports);
  }
}
`
  return scan(source,async(f,{query,sync,inspect})=>{
    const hits=async name=>(await query(name)).items.filter(x=>x.location).map(x=>{
      assert.equal(x.truth,'unknown')
      return x.binding
    })
    for(const name of ['acquire','select']) assert.deepEqual(await hits(name),[id('Service.first::file')])
    for(const name of ['absent','width']) assert.deepEqual(await hits(name),[])
    const pick=f=>inspect(f,'select').find(u=>u.reason.code==='VALUE_READ')
    const changed=await sync({[file]:source.replace('FileInputStream(first)','FileInputStream(second)')})
    assert.deepEqual(await hits('select'),[id('Service.second::file')])
    assert.notEqual(pick(f).evidence.flow.digest,pick(changed.facts).evidence.flow.digest)
    assert.equal(changed.factsSha,(await sync({},true)).factsSha)
    const store='ports[0]=new FileInputStream(first);'
    const rejected=[
      source.replace(store,'ports[0]=new ByteArrayInputStream(new byte[1]);'),
      source.replace(store,store+' ports[1]=new ByteArrayInputStream(new byte[1]);'),
      source.replace(store,store+' escape(ports);'),
      source.replace(store,store+' ports=new InputStream[2];'),
      source.replace(store,'Runnable r=()->{'+store+'};'),
      source.replace('private final InputStream[]','private InputStream[]'),
      source.replace('private Reading(','public Reading('),
      source.replace('this.contents=incoming;','this.contents=incoming; escape(incoming);'),
      source.replace('int width()', 'void clear(){ contents[0]=null; } int width()'),
      source.replace('Reading acquire()', 'void outside(Reading r){ escape(r.contents); } Reading acquire()'),
      source.replace('Reading acquire()', 'Reading other(InputStream[] a){ return new Reading(a); } Reading acquire()'),
      source.replace('Reading acquire()', 'Reading other = new Reading(new InputStream[0]); Reading acquire()')
    ]
    for (const [index,text] of rejected.entries()) {
      const changed=await sync({[file]:text})
      for(const name of ['acquire','select']) assert.deepEqual(await hits(name),[],String(index))
      assert.equal((await query('select')).complete,false)
      assert.equal(changed.factsSha,(await sync({},true)).factsSha)
    }
  })
})

test('Literal Java booleans constrain only their own open method invocation',()=>{
  const source=`import java.io.File;
class Service {
  File first, second, always, guard;
  boolean inspect() { return guard.exists(); }
  private void choose(boolean allowed) {
    String label="🧭"; if (allowed) first.delete(); else second.delete(); always.exists();
    if (allowed && inspect()) first.exists();
    if (!allowed || inspect()) second.exists();
  }
  void yes() { choose(true); }
  void no() { choose((false)); }
  void both() { choose(true); choose(false); }
  void dynamic(boolean allowed) { choose(allowed); }
  void mutate(boolean b) { b=unknown(); if(b) first.delete(); else second.delete(); }
  void changed() { mutate(false); }
  void selected(boolean b) { boolean v = b != true ? first.delete() : second.delete(); }
  void ternary() { selected(false); }
  void computed() { choose(test()); }
  void maybe(Boolean b) { if(b) first.delete(); else second.delete(); }
  void boxed() { maybe(false); }
}`
  return scan(source,async(f,{query,run,sync,inspect})=>{
    const hits=async(name,kind='write')=>[...new Set((await query(name,{kind})).items.filter(i=>i.location)
      .map(i=>i.binding.split('.')[2].split('::')[0]))].sort()
    assert.deepEqual(await hits('yes'),['first'])
    assert.deepEqual(await hits('no'),['second'])
    assert.deepEqual(await hits('ternary'),['first'])
    assert.deepEqual(await hits('yes','read'),['always','first','guard','second'])
    assert.deepEqual(await hits('no','read'),['always','second'])
    for(const name of ['choose','both','dynamic','computed','changed','boxed']) assert.deepEqual(await hits(name),['first','second'],name)
    for(const name of ['dynamic','computed','changed','boxed'])
      assert(!inspect(f,name).some(u=>u.evidence.dispatchWindows))
    const [u]=inspect(f,'no').filter(u=>u.evidence.dispatchWindows)
    assert.equal(u.evidence.candidateSetClosed,false)
    const [{target,ranges}]=u.evidence.dispatchWindows
    assert.equal(target,id('choose'))
    const line=source.split('\n')[5]
    assert.equal(ranges[0].endColumn,line.indexOf('first.delete()')+1)
    assert.equal(ranges[1].column,line.indexOf('first.delete();')+1+'first.delete();'.length)
    assert.equal((await query('no')).complete,false)
    assert.equal((await query('no',{view:'confirmed'})).items.length,0)
    const rationale='Inspect only the reachable arm of this dispatch.'
    await assert.rejects(run('uncertainty resolve',{id:u.id,to:target,rationale,actor:'human'}),{code:'INVALID_RESOLUTION'})
    await assert.rejects(run('uncertainty dismiss',{id:u.id,rationale,actor:'ai'}),{code:'HUMAN_REQUIRED'})
    await sync({'invaria.bindings.json':{version:1,bindings:[{id:'dispatch',from:id('no'),target,kind:'call',
      uncertaintyId:u.id,evidence:[id('no')],complete:false,rationale}]}})
    const {generationId,reviewDigest}=await run('bindings preview')
    await run('bindings import',{generationId,reviewDigest})
    assert.deepEqual(await hits('no'),['second'])
    const change=await sync({[file]:source.replace('if (allowed)','if (!allowed)')})
    assert(change.stale.includes(u.id))
    assert.deepEqual(await hits('no'),['first'])
    assert.equal(change.factsSha,(await sync({},true)).factsSha)
  })
})

test('Java windows retain the target file and fall back conservatively beyond the range limit',()=>{
  const target='src/Peer.java'
  const source=`package p;
class Service {
  void select(Peer peer) { peer.route(false); }
  void overflow(Peer peer) { peer.limit(false); }
  void isolated(Peer peer) { peer.nested(false); }
  void staticCall() { exact(false); }
  static java.io.File direct;
  static void exact(boolean active) { if(active) direct.delete(); }
}`
  const body=`package p;
class Peer {
  java.io.File first, second;
  void route(boolean b) { if (b) first.delete(); else second.delete(); }
  void limit(boolean b) { ${'if (b) first.delete(); '.repeat(16)} second.delete(); }
  void nested(boolean b) { Runnable x = () -> { if (b) first.delete(); }; second.delete(); }
}`
  return scan(source,async (f,{query,inspect,sync})=>{
    const hits=async name=>(await query(name)).items.filter(i=>i.location).map(i=>i.binding).sort()
    const files=[target+'#Peer.first::file',target+'#Peer.second::file']
    assert.deepEqual(await hits('select'),files.slice(1))
    const issue=inspect(f,'select').find(u=>u.evidence.dispatchWindows)
    assert(issue.evidence.dispatchWindows[0].ranges.every(r=>r.file===target))
    assert.deepEqual(await hits('overflow'),files)
    for (const name of ['overflow','isolated','staticCall'])
      assert(!inspect(f,name).some(u=>u.evidence.dispatchWindows))
    assert(f.calls.some(c=>c.from===id('staticCall') && c.to===id('exact')))
    const change=await sync({[target]:body.replace('if (b)','if (!b)')})
    assert.deepEqual(await hits('select'),files.slice(0,1))
    assert.equal(change.factsSha,(await sync({},true)).factsSha)
  },{[target]:body})
})

test('Java member types are resolved at their declarations and captures do not impersonate fields',()=>{
  const source=`import java.io.*;
import java.util.concurrent.*;
class Service {
  File root;
  Link link = new Link();
  class Link { File intended; void erase(){ intended.delete(); } }
  class Method {
    class Link { File wrong; void erase(){ wrong.delete(); } }
    void implicit(){ link.erase(); }
    void explicit(){ Service.this.link.erase(); }
  }
  void nested(File root) {
    Callable<Void> task=new Callable<Void>(){
      public Void call(){
        new File(root,"child").exists();
        return null;
      }
    };
    task.call();
  }
}`
  return scan(source,async(f,{query,sync})=>{
    const hits=async name=>(await query(name)).items.filter(i=>i.location).map(i=>i.binding)
    for(const name of ['implicit','explicit']) assert.deepEqual(await hits(name),[id('Service.Link.intended::file')])
    assert.deepEqual(await hits('nested'),[])
    assert(!(await query('nested')).complete)
    const changed=await sync({[file]:source.replace('new File(root,','new File(Service.this.root,')})
    assert.deepEqual(await hits('nested'),[id('Service.root::directory')])
    assert.equal(changed.factsSha,(await sync({},true)).factsSha)
  })
})

test('A receiver allocation or replacement cannot invoke an overridden Java base implementation',()=>scan(`
import java.io.File;
class Service {
  final Local first = new Patch();
  Local second = new Local();
  final Local third = new Local() { @Override void edit(){ } };
  void fixed(){ first.edit(); }
  void changed(){ second=new Patch(); second.edit(); }
  void alias(){ var peer=this; peer.second=new Patch(); second.edit(); }
  void anonymous(){ third.edit(); }
  class Local { File original; void edit(){ original.delete(); } }
  class Patch extends Local { File replacement; @Override void edit(){ replacement.delete(); } }
}
`,async(f,{query})=>{
  const hits=async name=>(await query(name)).items.filter(i=>i.location).map(i=>i.binding)
  assert.deepEqual(await hits('fixed'),[id('Service.Patch.replacement::file')])
  for(const name of ['changed','alias','anonymous']) {
    assert.deepEqual(await hits(name),[])
    assert(!(await query(name)).complete)
  }
}))
