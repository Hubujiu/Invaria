import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/Location.java'
const id = name=>file+'#'+name
const slot = name=>id('Location.'+name)
const memory = name=>slot(name+'.<reference>')
const observations = (facts,name)=>facts.accesses.filter(a=>a.from===id(name)).map(a=>[a.kind,a.binding])
const issues = (facts,name)=>facts.uncertainties.filter(u=>u.enclosing===id(name))
const inspect = (source,check,extra={})=>fixture({[file]:source,...extra},async(root,put)=>{
  const run = (name,options={})=>bus.dispatch(name,options,{root})
  const sync = async(changes={},full=false)=>{
    put(changes)
    const {factsSha,stale} = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {factsSha,stale,facts}
  }
  const query = (name,args={})=>run('effects',{start:id(name),view:'possible',...args})
  return check((await sync()).facts,{run,sync,query})
})

test('A Java path comparison, return or reassignment observes only the reference',()=>inspect(`import java.io.File;
import java.nio.file.Path;
class Location {
  File active, reserve;
  Path first, second;
  Location(File active, Path first) { this.active=active; this.first=first; }
  boolean missing() { return null == (this.active); }
  boolean same() { return first == this.second; }
  File chosen(boolean flag) { return flag ? active : reserve; }
  Path remembered() { return ((this.first)); }
  File copy() { var local=this.active; local=null; return local; }
  Path viaAlias() { Path local=first; return local; }
  void swap(boolean flag) { if (flag) this.active=reserve; }
  void reset() { this.first=second; }
  String label() { return active.getPath(); }
  Path child() { return first.resolve("name"); }
  java.util.function.Supplier<Path> later() { return () -> first; }
}`,async(f,{query})=>{
  assert.deepEqual(f.resources,[])
  assert(!f.uncertainties.some(u=>u.reason.code.startsWith('VALUE_')))
  assert.deepEqual(observations(f,'Location.<init>'),[])
  for (const name of ['missing','copy','label'])
    assert.deepEqual(observations(f,name),[['read',slot('active')]],name)
  for (const name of ['remembered','viaAlias','child','later.<lambda>@1'])
    assert.deepEqual(observations(f,name),[['read',memory('first')]],name)
  assert.deepEqual(observations(f,'later'),[])
  assert.deepEqual(observations(f,'same'),[['read',memory('first')],['read',memory('second')]])
  assert.deepEqual(observations(f,'chosen'),[['read',slot('active')],['read',slot('reserve')]])
  assert.deepEqual(observations(f,'swap'),[['write',slot('active')],['read',slot('reserve')]])
  assert.deepEqual(observations(f,'reset'),[['read',memory('second')]])
  for (const name of ['first','second']) {
    const path=f.symbols.find(s=>s.id===slot(name)), ref=f.symbols.find(s=>s.id===memory(name))
    assert.equal(path.slot.kind,'file')
    assert.deepEqual(ref.slot,{...path.slot,kind:'value'})
    for (const key of ['file','line','column','end','astDigest']) assert.equal(ref[key],path[key])
    assert(!Object.values(f.exports).includes(ref.id))
    assert(!f.accesses.some(a=>a.binding===path.id))
  }
  assert.equal((await query('remembered',{binding:memory('first'),kind:'read'})).truth,'true')
  assert.equal((await query('remembered',{binding:slot('first'),kind:'read'})).truth,'false')
}))

test('Nested owners, local shadowing and receiver aliases do not exchange file declarations',()=>inspect(`
import java.io.File;
import java.nio.file.Path;
class Location {
  File file;
  Path path;
  File argument(File file) { return file; }
  Path local(Path source) { Path path=source; return path; }
  File alias() { var self=this; return self.file; }
  Path detached(Location other) { var self=this; self=other; return self.path; }
  Path explicit(Path path) { return this.path; }
  class Child {
    File file;
    Child(File input) { Location.this.file=input; }
    File inner() { return file; }
    File enclosing() { return Location.this.file; }
    Path implicit() { return path; }
  }
  java.util.function.Supplier<Path> task(Path path) {
    return new java.util.function.Supplier<Path>() {
      public Path get() { return Location.this.path; }
      Path captured() { return path; }
    };
  }
  class Hidden extends Parent {
    Path inherited() { return path; }
    Path qualified() { return Location.this.path; }
  }
  static class Shield<Path,File> {
    Path path;
    File file;
    Path masked() { return path; }
    File other() { return file; }
  }
}
class Parent { Path path; }
`,async(f,{query})=>{
  assert.deepEqual(f.resources,[])
  for (const name of ['argument','local','detached','inherited','masked','other','captured']) {
    assert.deepEqual(observations(f,name),[],name)
    assert.deepEqual((await query(name)).items,[],name)
  }
  assert.deepEqual(observations(f,'inner'),[['read',slot('Child.file')]])
  assert.deepEqual(observations(f,'Location.Child.<init>'),[['write',slot('file')]])
  assert.deepEqual(observations(f,'enclosing'),[['read',slot('file')]])
  for (const name of ['implicit','explicit','qualified','get'])
    assert.deepEqual(observations(f,name),[['read',memory('path')]],name)
  assert.deepEqual(observations(f,'alias'),[])
  const [item] = (await query('alias',{kind:'read'})).items
  assert.equal(item.binding,slot('file'))
  assert.equal(item.truth,'unknown')
  assert.equal(item.location,undefined)
}))

test('Forwarded Java reference reads use only the selected field at each static call site',()=>{
  const helper='src/Helpers.java'
  const source=`package paths;
import java.io.File;
import java.nio.file.Path;
class Location {
  File one, two;
  Path left, right;
  boolean testLeft() { return Helpers.forward(right, left); }
  boolean testRight() { return Helpers.forward(left, right); }
  File output() { return Helpers.echo(one); }
  File second() { return Helpers.echo(two); }
  boolean ambiguous() { return Helpers.inspect(one); }
  boolean opaque(Helpers h) { return h.check(left); }
  boolean chained() { return Helpers.pick(left).check(right); }
  void store() throws Exception { Helpers.erase(right); }
  void ignored() { Helpers.ignore(left); }
}`
  const helpers=`package paths;
import java.io.File;
import java.nio.file.*;
class Helpers {
  static boolean forward(Path a, Path b) { return missing(b); }
  static boolean missing(Path input) { return input == null; }
  static File echo(File input) { return input; }
  static boolean inspect(File input) { return input == null; }
  static boolean inspect(Path input) { return input != null; }
  static Helpers pick(Path input) { return input == null ? null : new Helpers(); }
  boolean check(Path input) { return input == null; }
  static void erase(Path input) throws Exception { Files.delete(input); }
  static void ignore(Path input) { input=null; }
}`
  return inspect(source,async(f,{sync,query})=>{
    for (const [method,target] of [['testLeft',memory('left')],['testRight',memory('right')],
      ['output',slot('one')],['second',slot('two')]]) {
      assert.deepEqual(observations(f,method),[['read',target]],method)
      const [item]=(await query(method,{kind:'read',view:'confirmed'})).items
      assert.equal(item.binding,target)
      assert.equal(item.truth,'true')
      assert.deepEqual((await query(method,{kind:'read'})).items,[])
    }
    assert(!f.accesses.some(a=>a.file===helper))
    for (const name of ['ambiguous','opaque']) {
      assert(!f.calls.some(c=>c.from===id(name)))
      assert.deepEqual(observations(f,name),[])
      assert.equal((await query(name)).complete,false)
    }
    for (const name of ['store','ignored']) assert.deepEqual(observations(f,name),[])
    assert.deepEqual(observations(f,'chained'),[['read',memory('left')]])
    assert.deepEqual(f.calls.filter(c=>c.from===id('chained')).map(c=>c.to),[helper+'#pick'])
    const [write]=(await query('store',{kind:'write'})).items
    assert.equal(write.binding,slot('right'))
    assert.equal(write.truth,'unknown')
    const swapped=await sync({[helper]:helpers.replace('missing(b)','missing(a)')})
    assert.deepEqual(observations(swapped.facts,'testLeft'),[['read',memory('right')]])
    assert.deepEqual(observations(swapped.facts,'testRight'),[['read',memory('left')]])
    assert.equal(swapped.factsSha,(await sync({},true)).factsSha)
    const removed=await sync({[helper]:helpers.replace('input == null','false')})
    assert.deepEqual(observations(removed.facts,'testLeft'),[])
    assert.deepEqual(observations(removed.facts,'testRight'),[])
    assert.equal(removed.factsSha,(await sync({},true)).factsSha)
  },{[helper]:helpers})
})

test('A Java file review cannot select its reference or survive a change to a path writer',async()=>{
  const source=`import java.io.File;
import java.nio.file.*;
class Location {
  File work;
  Path log;
  void rotate() { log=Path.of("first"); }
  Path selected() { return log; }
  File current() { return work; }
  void clean() throws Exception { Files.delete(selected()); }
  void truncate() { current().delete(); }
  void create() throws Exception { Files.createDirectories(log); }
  void child() throws Exception { Files.delete(log.resolve("temp")); }
  void split() { new File(work,"segment").delete(); }
}`
  return inspect(source,async(f,{sync,run,query})=>{
    const operation=(facts,name)=>issues(facts,name).find(u=>u.reason.code==='VALUE_WRITE')
    assert.deepEqual(observations(f,'selected'),[['read',memory('log')]])
    assert.deepEqual(observations(f,'current'),[['read',slot('work')]])
    for (const [name,target] of [['clean',slot('log')],['truncate',slot('work::file')],
      ['create',slot('log::directory')],['child',slot('log::directory')],['split',slot('work::directory')]]) {
      assert.deepEqual(operation(f,name).evidence.flow.targets,[target])
      assert.deepEqual((await query(name,{view:'confirmed',kind:'write'})).items,[])
    }
    for (const [name,target] of [['clean',memory('log')],['truncate',slot('work')]]) {
      assert(!f.calls.some(c=>c.from===id(name)))
      const [item]=(await query(name,{kind:'read',binding:target})).items
      assert.equal(item.truth,'unknown')
      await assert.rejects(run('uncertainty resolve',{actor:'human',id:operation(f,name).id,
        kind:'write',binding:target,rationale:'Choose the in-memory reference.'}),{code:'INVALID_RESOLUTION'})
    }
    const original=operation(f,'clean')
    await run('uncertainty resolve',{actor:'human',id:original.id,kind:'write',binding:slot('log'),
      rationale:'Check the current filesystem operation on the selected path.'})
    const confirmed=()=>query('clean',{binding:slot('log'),kind:'write',view:'confirmed'})
    assert.equal((await confirmed()).total,1)
    const changed=await sync({[file]:source.replace('"first"','"second"')})
    assert.deepEqual(changed.stale,[original.id])
    assert.equal((await confirmed()).total,0)
    assert.equal(changed.factsSha,(await sync({},true)).factsSha)
    const restored=await sync({[file]:source})
    assert.equal(restored.factsSha,(await sync({},true)).factsSha)
    assert.equal((await confirmed()).total,0)
    const issue=(await run('projection')).projection.uncertainties.find(u=>u.id===original.id)
    assert.equal(issue.status,'stale')
  })
})
