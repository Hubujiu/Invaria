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
  assert((await effects('Use')).items.every(item=>item.path[0].provenance==='candidate'))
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
