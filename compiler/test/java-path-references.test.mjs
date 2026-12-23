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

test('Static Java path returns preserve each caller, conversion and parent directory independently',()=>{
  const helper='src/PathsOnly.java'
  const declarations=`package example;
import java.io.File;
import java.nio.file.Path;
class PathsOnly {
  static Path identity(Path input) { return input; }
  static Path choose(Path a, Path b) { return b; }
  static Path fromFile(File input) { return input.toPath(); }
  static File fromPath(Path input) { return input.toFile(); }
  static Path child(Path root, String name) { return root.resolve(name); }
  static Path absolute(Path input) { return input.toAbsolutePath(); }
  static File beneath(File root, String name) { return new File(root,name); }
  static Path many(Path input) { return input; }
  static Path many(File input) { return input.toPath(); }
}`
  const source=`package example;
import java.io.File;
import java.nio.file.*;
class Location {
  Path left, right;
  File a, b;
  void one() throws Exception { Files.delete(PathsOnly.identity(left)); }
  void two() throws Exception { Files.delete(PathsOnly.identity(right)); }
  void first() throws Exception { Files.delete(PathsOnly.choose(right,left)); }
  void second() throws Exception { Files.delete(PathsOnly.choose(left,right)); }
  void conversion() throws Exception { Files.delete(PathsOnly.fromFile(a)); }
  void another() throws Exception { Files.delete(PathsOnly.fromFile(b)); }
  void asFile() { PathsOnly.fromPath(left).delete(); }
  void reverse() { PathsOnly.fromPath(right).delete(); }
  void inside() throws Exception { Files.delete(PathsOnly.child(left,"one")); }
  void outside() throws Exception { Files.delete(PathsOnly.child(right,"two")); }
  void deep() throws Exception { Files.delete(PathsOnly.absolute(left.resolve("one"))); }
  void doubleConversion() { PathsOnly.fromPath(b.toPath()).delete(); }
  void unknown() throws Exception { Files.delete(PathsOnly.identity(obtain())); }
  void ambiguous() throws Exception { Files.delete(PathsOnly.many(right)); }
  Path prepare() { return PathsOnly.fromFile(b); }
  File build() { return PathsOnly.beneath(a,"test"); }
  File direct() { return new File(b,"test"); }
  Object shadow() { class File { File(java.io.File parent,String leaf) {} } return new File(a,"test"); }
}`
  return inspect(source,async(f,{sync,run,query})=>{
    const writes=async method=>(await query(method,{kind:'write'})).items.map(row=>{
      assert.equal(row.truth,'unknown')
      return row.binding
    })
    for (const [target,methods] of [
      ['left',['one','first','asFile']],['right',['two','second','reverse']],
      ['a::file',['conversion']],['b::file',['another','doubleConversion']],
      ['left::directory',['inside','deep']],['right::directory',['outside']]
    ]) for (const method of methods) assert.deepEqual(await writes(method),[slot(target)],method)
    for (const name of ['unknown','ambiguous','prepare','build','direct','shadow'])
      assert.deepEqual(await writes(name),[],name)
    assert(!f.calls.some(c=>c.from===id('ambiguous')))
    for (const name of ['unknown','ambiguous']) assert.equal((await query(name)).complete,false)
    for (const [name,target] of [['prepare','b'],['build','a'],['direct','b']])
      assert.deepEqual(observations(f,name),[['read',slot(target)]])
    assert.deepEqual(observations(f,'shadow'),[])
    const u=issues(f,'first').find(u=>u.reason.code==='VALUE_WRITE')
    await run('uncertainty resolve',{id:u.id,actor:'human',kind:'write',binding:slot('left'),
      rationale:'Checked the second argument for this operation.'})
    const normalized=await sync({[helper]:declarations.replace('return b;','return b.normalize();')})
    assert.deepEqual(normalized.stale,[u.id])
    assert.deepEqual(await writes('first'),[slot('left')])
    assert.equal(normalized.factsSha,(await sync({},true)).factsSha)
    const moved=await sync({[helper]:declarations.replace('return b;','return a;')})
    assert.deepEqual(await writes('first'),[slot('right')])
    assert.deepEqual(await writes('second'),[slot('left')])
    assert.equal(moved.factsSha,(await sync({},true)).factsSha)
    const restored=await sync({[helper]:declarations})
    assert.equal(restored.factsSha,(await sync({},true)).factsSha)
    assert.equal((await run('uncertainty inspect',{id:u.id})).uncertainty.status,'stale')
  },{[helper]:declarations})
})

test('Java File to Path forwarding never changes the file operation into a write to memory',()=>inspect(`
import java.io.File;
import java.nio.file.*;
class Location {
  File source;
  Path path;
  String name;
  static void erase(Path target) throws Exception { Files.delete(target); }
  static void relay(Path target) throws Exception { erase(target); }
  static Path converted(File file) { return file.toPath(); }
  void viaFile() throws Exception { erase(source.toPath()); }
  void viaAlias() throws Exception { var alias=source.toPath(); relay(alias); }
  void viaFactory() throws Exception { relay(converted(source)); }
  void literal() throws Exception { erase(path); }
  void computed() throws Exception { erase(Path.of(name)); }
  void nested() throws Exception { relay(source.toPath().resolve("child")); }
}`,async(f,{query})=>{
  for (const [name,target] of [['viaFile','source::file'],['viaAlias','source::file'],['viaFactory','source::file'],
    ['literal','path'],['computed','name::file'],['nested','source::directory']]) {
    const result=await query(name,{kind:'write'})
    assert.deepEqual(result.items.map(x=>x.binding),[slot(target)],name)
    assert.equal(result.truth,'unknown')
    assert.deepEqual((await query(name,{kind:'write',view:'confirmed'})).items,[])
  }
  const operation=issues(f,'erase').find(u=>u.reason.code==='VALUE_WRITE')
  assert.deepEqual(operation.evidence.flow.targets,[slot('path'),slot('source::file'),
    slot('source::directory'),slot('name::file')].sort())
  assert.deepEqual(operation.evidence.flow.parameter,{owner:id('erase'),index:0})
}))

test('Joining a computed Java directory path and a direct file retains both roles in either order',()=>inspect(`
import java.nio.file.*;
class Location {
  Path root, item;
  static Path child(Path folder,String name) { return folder.resolve(name); }
  void early(boolean change) throws Exception {
    Path path=root.resolve("a"); if(change) path=item; Files.delete(path);
  }
  void late(boolean change) throws Exception {
    Path path=item; if(change) path=root.resolve("a"); Files.delete(path);
  }
  void first(boolean change) throws Exception {
    Path path=child(root,"a"); if(change) path=item; Files.delete(path);
  }
  void second(boolean change) throws Exception {
    Path path=item; if(change) path=child(root,"a"); Files.delete(path);
  }
  void replaced() throws Exception { Path path=root.resolve("a"); path=item; Files.delete(path); }
}`,async(f,{query})=>{
  for (const method of ['early','late','first','second']) {
    const answer=await query(method,{kind:'write'})
    assert.deepEqual(answer.items.map(x=>x.binding).sort(),[slot('item'),slot('root::directory')],method)
    assert(answer.items.every(i=>i.truth==='unknown'))
  }
  assert.deepEqual((await query('replaced',{kind:'write'})).items.map(x=>x.binding),[slot('item')])
  assert.deepEqual(f.resources.map(r=>r.id),[slot('root::directory')])
}))

test('A Java path helper must come from the visible package without inventing a wildcard match',()=>{
  const local='src/Chooser.java', remote='src/remote/Chooser.java', anonymous='src/unnamed/Chooser.java'
  const named=`package sample;
public class Chooser {
  public static java.nio.file.Path pick(java.nio.file.Path first,java.nio.file.Path second) { return first; }
}`
  const other=named.replace('package sample;','package remote;').replace('return first;','return second;')
  const source=(imports='import remote.*;')=>`package sample;
${imports}
class Location {
  java.nio.file.Path left, right;
  void run() throws Exception { java.nio.file.Files.delete(Chooser.pick(left,right)); }
  <Chooser> void masked() throws Exception { java.nio.file.Files.delete(Chooser.pick(left,right)); }
}`
  return inspect(source(),async(f,{sync,query})=>{
    const verify=async(facts,provider,target)=>{
      assert.deepEqual(facts.calls.filter(c=>c.from===id('run')).map(c=>c.to),provider?[provider+'#pick']:[])
      assert(!facts.calls.some(c=>c.from===id('masked')))
      for (const name of ['run','masked']) {
        const answer=await query(name,{kind:'write'})
        assert.equal(answer.complete,false)
        assert.deepEqual(answer.items.map(i=>i.binding),name==='run' && target?[slot(target)]:[],name)
      }
    }
    await verify(f,local,'left')
    for (const [changes,provider,target] of [
      [{[file]:source('import remote.*; import missing.*;')},local,'left'],
      [{[local]:null}],
      [{[file]:source('')}],
      [{[file]:source()},remote,'right'],
      [{[local]:'package sample; class Chooser {}'}],
      [{[local]:named,'src/duplicate.java':'package sample; class Chooser {}'}],
      [{'src/duplicate.java':null,[file]:source('import remote.Chooser;')},remote,'right'],
      [{[file]:source()},local,'left']
    ]) {
      const changed=await sync(changes)
      await verify(changed.facts,provider,target)
      assert.equal(changed.factsSha,(await sync({},true)).factsSha)
    }
  },{[local]:named,[remote]:other,[anonymous]:named.replace('package sample;','')})
})
