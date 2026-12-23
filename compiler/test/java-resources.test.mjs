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
