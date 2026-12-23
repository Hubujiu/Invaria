import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const file = 'src/Storage.cs'
const id = name=>file+'#'+name
const inspect = (source,check,extra={})=>fixture({[file]:source,...extra},async(root,put)=>{
  const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  const scan = async(changes={},full=false)=>{
    put(changes)
    const sync = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,sync}
  }
  const effects = (name,view='possible')=>run('effects',{start:id(name),kind:'write',view})
  return check((await scan()).facts,{run,scan,effects})
})
const issues = (f,fn)=>f.uncertainties.filter(u=>u.enclosing===id(fn))
const uses = (f,fn)=>issues(f,fn).filter(u=>u.reason.code.startsWith('VALUE_'))
const operations = (f,fn)=>uses(f,fn).map(u=>{
  assert.equal(u.evidence.flow.open,true)
  assert.equal(u.evidence.candidateSetClosed,false)
  assert(u.evidence.argumentSite)
  return [u.reason.expression,u.subject.effectBound,...u.evidence.flow.targets]
})

test('C# handle replacement, assignment and disposal do not write the file slot',()=>inspect(`
using System.IO;
using Writer = System.IO.StreamWriter;
class Storage {
  string name;
  FileStream stream;
  static FileStream shared;
  Writer writer;
  StreamReader reader;
  public FileInfo Info {get; set;}
  Storage(FileStream initial) { stream=initial; this.stream=null; }
  void Reset() { stream=null; this.writer=null; reader=null; shared=null; Info=null; }
  void Swap(FileStream other, Storage owner) {
    stream=other; owner.stream=stream; shared ??= owner.stream;
    (stream, shared)=(shared, stream); Info=new FileInfo(name);
  }
  void Change(FileStream stream) { stream=null; this.stream=stream; }
  void Release() { stream?.Dispose(); stream=null; }
  void Escape() { Replace(ref stream); Populate(out writer); }
  void Read() { stream=File.OpenRead(name); }
  void Create() { shared=File.Create(name); }
  void Use() { stream.WriteByte(1); writer.WriteLine(); reader.ReadLine(); Info.Delete(); shared.WriteByte(2); }
}`,async(f,{effects})=>{
  assert.deepEqual(f.accesses,[])
  for (const fn of ['Storage.<init>','Reset','Swap','Change']) {
    const result = await effects(fn)
    assert.deepEqual(result.items,[],fn)
    assert.equal(result.truth,'false',fn)
  }
  assert.deepEqual(operations(f,'Release'),[])
  assert.equal(issues(f,'Release')[0].reason.code,'DYNAMIC_DISPATCH')
  assert.deepEqual(issues(f,'Escape').filter(u=>u.subject.effectBound==='may-escape')
    .map(u=>u.subject.targetSymbol),[id('Storage.stream'),id('Storage.writer')])
  const path = id('Storage.name::file')
  assert.deepEqual((await effects('Read')).items,[])
  assert.deepEqual(operations(f,'Read'),[['File.OpenRead(name)','may-read',path]])
  assert.deepEqual(operations(f,'Create'),[['File.Create(name)','may-write',path]])
  assert.deepEqual(operations(f,'Use'),[
    ['stream.WriteByte(1)','may-write',id('Storage.stream')],
    ['writer.WriteLine()','may-write',id('Storage.writer')],
    ['reader.ReadLine()','may-read',id('Storage.reader')],
    ['Info.Delete()','may-write',id('Storage.Info')],
    ['shared.WriteByte(2)','may-write',id('shared')]
  ])
  assert.deepEqual((await effects('Use','confirmed')).items,[])
  const possible = await effects('Use')
  assert.deepEqual(possible.items.map(item=>item.binding).sort(),
    ['Storage.stream','Storage.writer','Storage.Info','shared'].map(id).sort())
  assert(possible.items.every(item=>item.path[0].provenance==='candidate'))
}))

test('C# partial class handle reassignment invalidates a reviewed consumer across files',()=>{
  const setup = 'src/Setup.cs'
  const source = `using System.IO;
partial class Storage {
  FileStream current, spare;
  void Replace() { current=spare; }
  void Other() { spare=null; }
}`
  const from=id('Save'), target=setup+'#Storage.current'
  const rule={id:'save',from,target,expression:'current.WriteByte(4)',kind:'write',complete:true,
    evidence:[from],rationale:'The fixture supplies the assigned stream.'}
  return inspect('partial class Storage { void Save(){ current.WriteByte(4); } }',async(f,{run,scan,effects})=>{
    const pick = f=>uses(f,'Save')[0]
    const original = pick(f)
    assert.deepEqual(original.evidence.flow.targets,[target])
    assert.deepEqual(f.accesses,[])
    const status = async()=>(await run('uncertainty inspect',{id:original.id})).uncertainty.status
    const {generationId,reviewDigest} = await run('bindings preview')
    await run('bindings import',{generationId,reviewDigest})
    assert.equal(await status(),'resolved')
    const reviewed = await effects('Save','confirmed')
    assert.equal(reviewed.truth,'true')
    assert.equal(reviewed.staticTruth,'unknown')
    assert.deepEqual((await scan({[setup]:'\n'+source.replace('current=spare','current /* alias */ = spare')})).sync.stale,[])
    const edited = await scan({[setup]:source.replace('current=spare','this.current=null')})
    assert.deepEqual(edited.sync.stale,[original.id])
    assert.equal(await status(),'stale')
    assert.equal(pick(edited.facts).id,original.id)
    assert.notEqual(pick(edited.facts).evidence.flow.digest,original.evidence.flow.digest)
    assert.deepEqual(edited.facts.accesses,[])
    assert.deepEqual((await effects('Save','confirmed')).items,[])
    assert.equal(edited.sync.factsSha,(await scan({},true)).sync.factsSha)
    const restored = await scan({[setup]:source})
    assert.equal(pick(restored.facts).evidence.flow.digest,original.evidence.flow.digest)
    assert.equal(await status(),'stale')
    assert.deepEqual((await effects('Save','confirmed')).items,[])
    assert.equal(restored.sync.factsSha,(await scan({},true)).sync.factsSha)
  },{[setup]:source,'invaria.bindings.json':{version:1,bindings:[rule]}})
})

test('C# opening a path, constructing metadata and wrapping a stream have distinct effects',()=>inspect(`
using System.IO;
using Mode = System.IO.FileMode;
using Writer = System.IO.StreamWriter;
class Storage {
  string input, output;
  FileStream stream;
  Writer writer;
  FileInfo info;
  void Init() {
    stream=new FileStream(mode:Mode.Open, path:input);
    writer=new(append:true, path:output);
    info=new FileInfo(fileName:input);
  }
  void Wrap() {
    StreamReader reader = new(stream);
    var copy = new Writer(leaveOpen:true, stream:stream);
    reader.ReadLine();
    copy.WriteLine();
  }
  void Paths() {
    var reader=new StreamReader(input);
    reader.ReadToEnd();
    StreamWriter log=new(output);
    log.Write("ok");
    var fd=File.Open(mode:Mode.CreateNew,path:output);
    fd.WriteByte(1);
  }
  void FromDescriptor(){
    var data=new FileInfo(input).OpenRead();
    data.ReadByte();
    var log=info.AppendText();
    log.WriteLine();
    var opened=info.Open(global::System.IO.FileMode.Truncate);
    opened.SetLength(2);
  }
  void Inline(){new Writer(output).WriteLine();}
}`,f=>{
  assert.deepEqual(f.accesses,[])
  const input=id('Storage.input::file'), output=id('Storage.output::file')
  const stream=id('Storage.stream'), info=id('Storage.info')
  assert.deepEqual(operations(f,'Init'),[
    ['new FileStream(mode:Mode.Open, path:input)','may-read',input],
    ['new(append:true, path:output)','may-write',output]
  ])
  assert.deepEqual(operations(f,'Wrap'),[
    ['reader.ReadLine()','may-read',stream],['copy.WriteLine()','may-write',stream]
  ])
  assert.deepEqual(operations(f,'Paths'),[
    ['new StreamReader(input)','may-read',input],['reader.ReadToEnd()','may-read',input],
    ['new(output)','may-write',output],['log.Write("ok")','may-write',output],
    ['File.Open(mode:Mode.CreateNew,path:output)','may-write',output],['fd.WriteByte(1)','may-write',output]
  ])
  assert.deepEqual(operations(f,'FromDescriptor'),[
    ['new FileInfo(input).OpenRead()','may-read',input],['data.ReadByte()','may-read',input],
    ['info.AppendText()','may-write',info],['log.WriteLine()','may-write',info],
    ['info.Open(global::System.IO.FileMode.Truncate)','may-write',info],['opened.SetLength(2)','may-write',info]
  ])
  assert.deepEqual(operations(f,'Inline').sort(),[
    ['new Writer(output)','may-write',output],['new Writer(output).WriteLine()','may-write',output]
  ])
  assert.equal(new Set(issues(f,'Inline').map(u=>u.id)).size,2)
}))

test('C# dynamic modes keep the open unresolved while a later consumer can retain its origin',()=>inspect(`
using System.IO;
class Storage {
  string name;
  FileInfo info;
  void Runtime(FileMode mode) {
    var fd = File.Open(name, mode);
    fd.WriteByte(1);
    var stream = new FileStream(name, mode);
    stream.ReadByte();
    info.Open(mode);
  }
  void Access(){
    var a=File.Open(name,FileMode.Open,FileAccess.Write);
    a.WriteByte(4);
    new FileStream(name,FileMode.Open,FileAccess.Read,FileShare.None,4096,FileOptions.DeleteOnClose);
    File.Open(name,FileMode.Open,FileAccess.Read);
  }
  void Hidden(Fake FileMode) { File.Open(name, FileMode.Open); new FileStream(name, FileMode.Create); }
  void Invalid(){
    new StreamWriter(stream:name).WriteLine();
    new FileStream(name).WriteByte(1);
    File.OpenRead(ref name).ReadByte();
    File.Open(path:name,path:name).ReadByte();
    info.OpenRead(name).ReadByte();
    new FileInfo(name,name).Delete();
  }
}
namespace FakeApp {
  class StreamWriter { public StreamWriter(string name){} public void WriteLine(){} }
  class Store {
    StreamWriter value;
    string path;
    void Custom(){value = new StreamWriter(path); value.WriteLine();}
  }
}`,f=>{
  const path=id('Storage.name::file')
  assert.deepEqual(operations(f,'Runtime'),[
    ['fd.WriteByte(1)','may-write',path],['stream.ReadByte()','may-read',path]
  ])
  assert.equal(issues(f,'Runtime').filter(u=>u.reason.code==='DYNAMIC_DISPATCH').length,3)
  assert.deepEqual(operations(f,'Access'),[
    ['a.WriteByte(4)','may-write',path],['File.Open(name,FileMode.Open,FileAccess.Read)','may-read',path]
  ])
  assert.equal(issues(f,'Access').filter(u=>u.reason.code==='DYNAMIC_DISPATCH').length,2)
  for (const fn of ['Hidden','Invalid','Custom']) assert.deepEqual(operations(f,fn),[],fn)
  assert.equal(f.symbols.find(s=>s.id===id('Store.value')).slot.kind,'value')
  assert.deepEqual(f.accesses.map(a=>[a.from,a.binding]),[[id('Custom'),id('Store.value')]])
}))

test('C# each branch keeps its original file, directory or unnamed handle',()=>inspect(`
using System.IO;
class Storage {
  string root, exact;
  FileStream handle;
  void Pick(bool first) {
    var path = first ? Path.Combine(root,"child") : exact;
    var writer = new StreamWriter(path);
    writer.Flush();
    var sink = first ? handle : File.OpenWrite("spare");
    sink.WriteByte(1);
  }
}`,f=>{
  const root=id('Storage.root::directory'), file=id('Storage.exact::file')
  assert.deepEqual(operations(f,'Pick').sort(),[
    ['new StreamWriter(path)','may-write',root],['new StreamWriter(path)','may-write',file],
    ['writer.Flush()','may-write',root],['writer.Flush()','may-write',file],
    ['File.OpenWrite("spare")','may-write'],
    ['sink.WriteByte(1)','may-write',id('Storage.handle')],['sink.WriteByte(1)','may-write']
  ].sort())
  assert.deepEqual(f.resources.map(r=>r.id).sort(),[root,file].sort())
}))

test('C# changing a path behind an unchanged initializer or assignment expires consumer evidence',()=>{
  const paths = 'src/Paths.cs'
  const source='partial class Storage { static readonly string Name = "disk"; }'
  const bindings=['info','assigned'].map(name=>({
    id:name,from:id('Delete'),target:id('Storage.'+name),expression:name+'.Delete()',kind:'write',complete:false,
    evidence:[id('Delete')],rationale:'The descriptor is one observed candidate.'
  }))
  return inspect(`
    using System.IO;
    partial class Storage {
      readonly FileInfo info = new(Name);
      FileInfo assigned;
      void Setup(){ assigned = new FileInfo(Name); }
      void Delete(){info.Delete(); assigned.Delete();}
    }`,async(f,{run,scan,effects})=>{
    assert.deepEqual(operations(f,'<module>'),[])
    assert.deepEqual(operations(f,'Setup'),[])
    const before = uses(f,'Delete')
    assert.equal(before.length,2)
    const {generationId,reviewDigest} = await run('bindings preview')
    await run('bindings import',{generationId,reviewDigest})
    const status = async u=>(await run('uncertainty inspect',{id:u.id})).uncertainty.status
    for (const u of before) assert.equal(await status(u),'partial')
    assert.deepEqual((await effects('Delete','confirmed')).items,[])
    const changed=await scan({[paths]:source.replace('"disk"','"other"')})
    assert.deepEqual(changed.sync.stale.sort(),before.map(u=>u.id).sort())
    for (const u of before) {
      const next=uses(changed.facts,'Delete').find(row=>row.id===u.id)
      assert.notEqual(next.evidence.flow.digest,u.evidence.flow.digest)
      assert.equal(await status(u),'stale')
    }
    assert.equal(changed.sync.factsSha,(await scan({},true)).sync.factsSha)
  },{[paths]:source,'invaria.bindings.json':{version:1,bindings}})
})

test('C# stream and descriptor copies keep argument roles and the returned destination separate',()=>inspect(`
using System.IO;
class Storage {
  string origin, target;
  FileStream source, output;
  FileInfo descriptor;
  void Copy(){
    source.CopyTo(output);
    source.CopyToAsync(bufferSize:4096,destination:output);
    var info = new FileInfo(origin);
    var copied = info.CopyTo(overwrite:true,destFileName:target);
    copied.Delete();
    var log = descriptor.OpenText();
    log.ReadAsync(new char[2],0,2);
  }
  void Bad(Fake source) {
    source.CopyTo(output);
    this.source.CopyTo(target);
    this.source.CopyTo(output,output,output);
    this.source.CopyTo(ref output);
    descriptor.CopyTo(output);
    descriptor.CopyTo(to:target);
  }
}`,f=>{
  const source = id('Storage.source'), output = id('Storage.output')
  const origin = id('Storage.origin::file'), target = id('Storage.target::file')
  const info = id('Storage.descriptor')
  assert.deepEqual(f.accesses,[])
  assert.deepEqual(operations(f,'Copy').sort(),[
    ['source.CopyTo(output)','may-read',source],['source.CopyTo(output)','may-write',output],
    ['source.CopyToAsync(bufferSize:4096,destination:output)','may-read',source],
    ['source.CopyToAsync(bufferSize:4096,destination:output)','may-write',output],
    ['info.CopyTo(overwrite:true,destFileName:target)','may-read',origin],
    ['info.CopyTo(overwrite:true,destFileName:target)','may-write',target],
    ['copied.Delete()','may-write',target],['descriptor.OpenText()','may-read',info],
    ['log.ReadAsync(new char[2],0,2)','may-read',info]
  ].sort())
  for (const u of uses(f,'Copy').filter(u=>u.reason.expression.includes('.CopyTo'))) {
    assert.equal(u.evidence.argumentSite.column===u.site.column,u.subject.effectBound==='may-read')
  }
  assert.deepEqual(operations(f,'Bad'),[])
}))
