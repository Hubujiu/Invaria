import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file = 'src/Disk.java'
const id = name=>file+'#'+name
const inspect = (source,check,extra={})=>fixture({[file]:source,...extra},async(root,put)=>{
  const run = (name,args={})=>bus.dispatch(name,args,{root})
  const sync = async(changes={},full=false)=>{
    put(changes)
    await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return facts
  }
  const query = (name,args={})=>run('effects',{start:id(name),view:'possible',...args})
  const hits = async name=>(await query(name)).items.filter(r=>r.location).map(r=>{
    assert.equal(r.truth,'unknown')
    assert.equal(r.location.via+'::'+r.location.kind,r.binding)
    return r.kind+' '+r.binding.split('#')[1]
  }).sort()
  return check(await sync(),{sync,hits,query})
})

test('Java handle protocols separate channel direction, metadata and field assignment',()=>inspect(`import java.io.*;
import java.nio.channels.FileChannel;
class Disk {
  RandomAccessFile handle;
  FileChannel out;
  File root;
  void copy() throws Exception { var src = this.handle.getChannel(); src.transferTo(0, 4, out); }
  void restore() throws Exception { handle.getChannel().transferFrom(out, 0, 4); }
  void edit() throws Exception { handle.setLength(5); handle.readFully(new byte[5]); }
  void position() throws Exception { handle.seek(0); out.position(2); handle.close(); }
  void replace(RandomAccessFile replacement) { handle = replacement; }
  File path() { return root; }
  void list() { root.listFiles(); root.mkdirs(); }
}`,async(f,{hits})=>{
  assert.deepEqual(await hits('copy'),['read Disk.handle::file','write Disk.out::file'])
  assert.deepEqual(await hits('restore'),['read Disk.out::file','write Disk.handle::file'])
  assert.deepEqual(await hits('edit'),['read Disk.handle::file','write Disk.handle::file'])
  assert.deepEqual(await hits('list'),['read Disk.root::directory','write Disk.root::directory'])
  for (const name of ['position','replace','path']) assert.deepEqual(await hits(name),[])
  assert(f.accesses.some(a=>a.from===id('replace') && a.binding===id('Disk.handle') && a.kind==='write'))
  assert(!f.accesses.some(a=>a.binding.includes('::')))
}))

test('Java file factories preserve the actual path and do not conflate temporary files',()=>inspect(`import java.io.*;
class Disk {
  File source, destination;
  static RandomAccessFile open(File path) throws Exception { return new RandomAccessFile(path,"rw"); }
  void load() throws Exception { open(source).readLong(); }
  void save() throws Exception { var handle=open(destination); handle.writeLong(1); }
  void publish() throws Exception {
    var tmp = new File(destination.getPath() + ".partial");
    open(tmp).writeLong(3);
    tmp.renameTo(destination);
  }
  void write() throws Exception { new DataOutputStream(new BufferedOutputStream(new FileOutputStream(destination))).writeInt(5); }
  void reset() throws Exception { var alias=open(source); alias=opaque(); alias.writeInt(2); }
}`,async(f,{hits,query})=>{
  assert.deepEqual(await hits('load'),['read Disk.source::file'])
  for (const name of ['save','write','publish']) assert.deepEqual(await hits(name),['write Disk.destination::file'])
  const edge = (await query('publish')).items.find(r=>r.location).path.at(-1)
  assert.equal(edge.line,10)
  assert.equal(edge.argumentSite.line,10)
  assert.equal(edge.argumentSite.column,18)
  assert.deepEqual(await hits('reset'),[])
  assert.equal((await query('reset')).complete,false)
}))

test('Java iterator returns open a deferred boundary without invoking the consumer',()=>inspect(`import java.util.Iterator;
class Disk {
  java.io.File path;
  Iterator<Integer> later() { return new Cursor(); }
  Iterator<Integer> absent() { return null; }
  class Cursor implements Iterator<Integer> {
    public Integer next() { return 1; }
    public void remove() { path.delete(); }
  }
  class Shadow<Iterator> { Iterator fake() { return stored; } }
}`,async(f,{query})=>{
  assert(!f.calls.some(c=>c.from===id('later')))
  assert(f.uncertainties.some(u=>u.enclosing===id('later') && u.kind==='unmodeled-boundary'))
  for (const kind of ['read','write']) {
    const answer = await query('later',{kind})
    assert.equal(answer.complete,false)
    assert.equal(answer.truth,'unknown')
    assert.deepEqual(answer.items,[])
  }
  for (const name of ['absent','fake']) assert.equal((await query(name)).complete,true)
}))

test('Only uniquely shaped Java calls propagate a file candidate through lexical owners',()=>inspect(`import java.io.File;
class Disk {
  File local;
  void amend() { amend(1); }
  void amend(int count) { local.delete(); }
  void choose(int count) { local.delete(); }
  void choose(long count) { local.exists(); }
  void ambiguous() { choose(1); }
  void send(long n) { local.delete(); }
  void send(int... values) { local.exists(); }
  void spread() { send(1); }
  static void finish(File target) { target.createNewFile(); }
  static class Stage {
    File dst;
    void commit() { finish(dst); }
  }
  static class Mask extends Custom {
    File dst;
    void bypass() { finish(dst); }
  }
}
class Custom { void finish(File target) {} }
`,async(f,{hits,query})=>{
  assert.deepEqual(await hits('amend@1'),['write Disk.local::file'])
  assert.deepEqual(await hits('commit'),['write Disk.Stage.dst::file'])
  for (const fn of ['amend@1','commit','ambiguous','spread','bypass']) {
    assert(!f.calls.some(c=>c.from===id(fn)))
    assert.equal((await query(fn)).complete,false)
  }
  for (const fn of ['ambiguous','spread','bypass']) assert.deepEqual(await hits(fn),[])
  const path = (await query('commit')).items.find(i=>i.location).path
  assert.deepEqual(path.map(step=>step.line),[15,12])
}))

test('Custom Java classes, wrappers, wrong arity and shadowed handles are not file protocols',()=>inspect(`package shadow;
import java.io.*;
import java.nio.channels.*;
class Disk {
  File local;
  FileChannel fake;
  java.io.File actual;
  InputStream input;
  OutputStream output;
  void same() { local.delete(); fake.transferTo(1,2,fake); }
  void generic() throws Exception { input.transferTo(output); }
  void shape() { actual.delete(1); actual.renameTo(); }
  void replaced() throws Exception { var file = actual; file = opaque(); file.delete(); }
  void masked(File actual) { actual.renameTo(local); }
  void nested() { class FileInputStream {} new FileInputStream(actual).read(); }
  class Shield<RandomAccessFile> {
    RandomAccessFile data;
    void ignore() { data.readInt(); }
  }
}`,async(f,{hits})=>{
  assert.deepEqual(f.resources,[])
  for (const name of ['same','generic','shape','replaced','masked','nested','ignore'])
    assert.deepEqual(await hits(name),[])
},{'src/Other.java':'package shadow; class File {} class FileChannel {}'}))

test('File directory construction, NIO conversions and paired streams use their actual operands',()=>inspect(`import java.io.*;
import java.nio.channels.FileChannel;
import java.nio.file.Files;
class Disk {
  File root;
  FileInputStream input;
  FileOutputStream output;
  void copy() throws Exception { input.transferTo(output); }
  void subfile(String leaf) throws Exception { new File(root, leaf).delete(); }
  void roundtrip() throws Exception { new File(root.getPath()).length(); }
  void nio() throws Exception { FileChannel.open(root.toPath()).size(); }
  void child() throws Exception { Files.delete(root.toPath().resolve("cache")); }
  void opaque() throws Exception {
    var unknown = new File(makePath());
    Files.delete(unknown.toPath().resolve("cache"));
    new File(unknown, "leaf").delete();
  }
}`,async(f,{hits})=>{
  assert.deepEqual(await hits('copy'),['read Disk.input::file','write Disk.output::file'])
  for (const name of ['subfile','child']) assert.deepEqual(await hits(name),['write Disk.root::directory'])
  for (const name of ['roundtrip','nio']) assert.deepEqual(await hits(name),['read Disk.root::file'])
  assert.deepEqual(await hits('opaque'),[])
}))

test('Inherited Java member types invalidate wildcard file evidence across incremental builds',()=>{
  const base = 'src/contracts/Base.java'
  const visible = 'package contracts; public class Base {}'
  const hidden = 'package contracts; public class Base { public static class File {} }'
  const source = `package storage;
import java.io.*;
import contracts.Base;
class Disk extends Base {
  File target;
  static File cached;
  java.io.File qualified;
  void clear() { target.delete(); }
  void staticClear() { cached.delete(); }
  void explicit() { qualified.delete(); }
  class Nested {
    File shadow;
    void nestedClear() { shadow.delete(); }
  }
}`
  return inspect(source,async(first,{sync,hits})=>{
    const visibleIds = ['Disk.Nested.shadow','Disk.qualified','Disk.target','cached'].map(name=>id(name+'::file'))
    const resources = facts=>facts.resources.map(r=>r.id).sort()
    assert.deepEqual(resources(first),visibleIds)
    const changed = await sync({[base]:hidden})
    assert.deepEqual(resources(changed),[id('Disk.qualified::file')])
    for (const name of ['clear','staticClear','nestedClear']) assert.deepEqual(await hits(name),[])
    assert.deepEqual(await hits('explicit'),['write Disk.qualified::file'])
    const cold = await sync({},true)
    assert.deepEqual(cold.resources,changed.resources)
    assert.deepEqual(resources(await sync({[base]:visible})),visibleIds)
  },{[base]:visible})
})

test('Editing a Java factory invalidates its caller even when the selected path is unchanged',()=>{
  const helper = 'src/Factory.java'
  const factory = (arg='a',mode='r')=>`package storage;
import java.io.File;
import java.io.RandomAccessFile;
class Factory {
  static RandomAccessFile open(File a, File b) throws Exception {
    return new RandomAccessFile(${arg}, "${mode}");
  }
}`
  return inspect(`package storage;
import java.io.File;
class Disk {
  File first, second;
  void pick() throws Exception { Factory.open(first,second).readLong(); }
}`,async(initial,{sync,hits})=>{
    const read = f=>f.uncertainties.find(u=>u.enclosing===id('pick') && u.reason.code==='VALUE_READ')
    assert.deepEqual(await hits('pick'),['read Disk.first::file'])
    const changed = await sync({[helper]:factory('a','rw')})
    assert.equal(read(changed).id,read(initial).id)
    assert.notEqual(read(changed).dependencyDigest,read(initial).dependencyDigest)
    assert.deepEqual(await hits('pick'),['read Disk.first::file'])
    const moved = await sync({[helper]:factory('b')})
    assert.deepEqual(await hits('pick'),['read Disk.second::file'])
    assert.deepEqual(read(await sync({},true)),read(moved))
    const dynamic = await sync({[helper]:factory('unknown()')})
    assert.equal(read(dynamic),undefined)
    assert.deepEqual(await hits('pick'),[])
  },{[helper]:factory()})
})

test('A dynamic Java pathname in one arm cannot erase or impersonate the other source',()=>inspect(`import java.io.File;
import java.nio.file.Files;
class Disk {
  File root, alternate;
  void dynamicFirst(boolean choose) {
    var a = new File(unknown());
    if (choose) a = root;
    a.delete();
  }
  void dynamicLast(boolean choose) throws Exception {
    var a = root;
    if (choose) a = new File(unknown());
    new File(a, "child").delete();
    Files.delete(a.toPath().resolve("leaf"));
  }
  void sibling(boolean choose) {
    var a = root;
    if (choose) a = alternate;
    else a.delete();
  }
}`,async(f,{hits,query})=>{
  assert.deepEqual(await hits('dynamicFirst'),['write Disk.root::file'])
  assert.deepEqual(await hits('dynamicLast'),['write Disk.root::directory'])
  assert.deepEqual(await hits('sibling'),['write Disk.root::file'])
  for (const fn of ['dynamicFirst','dynamicLast','sibling']) assert.equal((await query(fn)).complete,false)
}))
