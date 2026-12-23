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
    const {factsSha}=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {factsSha,facts}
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
