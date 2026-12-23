import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file='src/Service.java'
const id=name=>file+'#'+name
const parent=id('Service.root::directory'), sibling=id('variant.<path>::file'), loose=id('Service.other::file')
const source=`import java.io.File;
class Service {
  final File root, other;
  final Folders folders = new Folders();
  Service(File root, File other) { this.root=root; this.other=other; }
  final class Folders {
    final String key="x";
    File main(int seq) { return new File(root, key+"/"+seq); }
    File variant(int seq) { return new File(root, key+"/"+seq+"__2"); }
  }
  static void touch(File target) { if (target.exists()) target.delete(); }
  void direct() { touch(folders.main(13)); }
  void indirect() { File staged=folders.variant(13); touch(staged); }
  void live() { touch(other); }
  void merged(boolean flag) {
    File path=folders.main(0);
    if (flag) path=folders.variant(0);
    touch(path);
  }
  void dynamic() { touch(unknown()); }
}`
const inspect=(source,check,extras={})=>fixture({[file]:source,...extras},async(root,put)=>{
  const run=(name,args={})=>bus.dispatch(name,args,{root})
  const sync=async(changes={},full=false)=>{
    put(changes)
    const {factsSha,stale}=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,factsSha,stale}
  }
  const query=(name,args={})=>run('effects',{start:id(name),view:'possible',...args})
  const issued=facts=>facts.uncertainties.find(u=>u.enclosing===id('touch') && u.reason.code==='VALUE_WRITE')
  const hits=async name=>{
    const r=await query(name)
    assert.equal(r.complete,false)
    assert.equal(r.truth,'unknown')
    return r.items.filter(i=>i.location).map(i=>{
      assert.equal(i.truth,'unknown')
      return i.kind+' '+i.binding
    }).sort()
  }
  const approve=async(u,target)=>{
    await sync({'invaria.bindings.json':{version:1,bindings:[{id:'review',uncertaintyId:u.id,from:id('touch'),
      target,kind:'write',complete:false,evidence:[id('touch')],rationale:'Inspect this candidate file input.'}]}})
    const {generationId,reviewDigest}=await run('bindings preview')
    const {change}=await run('bindings import',{generationId,reviewDigest})
    assert.deepEqual(change.imported,[u.id])
  }
  return check((await sync()).facts,{run,sync,query,hits,issued,approve})
})

const operations=(...bindings)=>bindings.flatMap(b=>['read '+b,'write '+b]).sort()

test('Static Java helpers retain the selected file operand across fixed factories and aliases',()=>inspect(source,
  async(f,{hits,query,issued,run})=>{
    assert.deepEqual(await hits('direct'),operations(parent))
    assert.deepEqual(await hits('indirect'),operations(sibling))
    assert.deepEqual(await hits('live'),operations(loose))
    assert.deepEqual(await hits('merged'),operations(parent,sibling))
    assert.deepEqual(await hits('touch'),operations(parent,sibling,loose))
    // All six alternatives remain visible at the helper. An unknown
    // argument has no witness connecting it to another caller's path.
    assert.deepEqual(await hits('dynamic'),[])
    const review=await query('dynamic',{view:'frontiers'})
    assert.equal(review.staticTruth,'unknown')
    const open=review.items.filter(row=>row.from===id('touch') && ['may-read','may-write'].includes(row.effectBound))
    assert.deepEqual(open.map(row=>row.effectBound).sort(),['may-read','may-write'])
    assert.deepEqual(open.flatMap(row=>row.candidates.map(target=>row.effectBound.slice(4)+' '+target)).sort(),
      operations(parent,sibling,loose))
    for (const row of open) {
      assert.equal(row.candidateCount,3)
      assert.equal(row.candidateSetClosed,false)
      assert.equal(row.unboundInputs,true)
      assert(row.inputGaps.some(g=>g.kind==='argument' && g.from===id('dynamic') && g.owner===id('touch') &&
        g.index===0 && g.line===20 && g.column===20))
      const accesses=row.candidates.map(binding=>({from:id('touch'),binding,kind:row.effectBound.slice(4)}))
      await assert.rejects(run('uncertainty resolve',{id:row.id,supplementalFacts:{accesses},
        rationale:'These are the inputs of the other callers.'}),{code:'INVALID_RESOLUTION'})
    }
    const confirmed=await query('dynamic',{view:'confirmed'})
    assert.equal(confirmed.truth,'unknown')
    assert.deepEqual(confirmed.items,[])
    assert.deepEqual((await query('indirect',{binding:parent})).items,[])
    const projection=f.symbols.find(s=>s.id===id('variant.<path>'))
    assert.equal(projection.kind,'value')
    assert.equal(projection.slot,undefined)
    const lines=source.split('\n'), index=lines.findIndex(line=>line.includes('File variant('))
    assert.equal(projection.line,index+1)
    assert.equal(projection.column,lines[index].indexOf('new File')+1)
    assert(!Object.values(f.exports).includes(projection.id))
    assert.deepEqual(issued(f).evidence.flow.parameter,{owner:id('touch'),index:0})
    assert(!f.calls.some(c=>[id('variant'),id('main')].includes(c.to)))
  }))

test('A changed Java path factory or argument invalidates the review even with the same root',async()=>{
  const initial=source
    .replace(/^    File variant.*\n/m,'')
    .replace(/^  void indirect.*\n/m,'')
    .replace(/  void merged[^}]*}\n/,'')
  for(const edit of [initial.replace('key+"/"+seq','key+"_"+seq'),initial.replace('main(13)','main(14)')]) {
    await inspect(initial,async(f,{issued,approve,sync,hits,run})=>{
      const u=issued(f)
      assert.deepEqual(await hits('direct'),operations(parent))
      await approve(u,parent)
      const changed=await sync({[file]:edit})
      assert.notEqual(issued(changed.facts).evidence.flow.digest,u.evidence.flow.digest)
      assert.deepEqual(changed.stale,[u.id])
      assert.deepEqual(await hits('direct'),operations(parent))
      assert.equal(changed.factsSha,(await sync({},true)).factsSha)
      const restored=await sync({[file]:initial})
      assert.equal(issued(restored.facts).evidence.flow.digest,u.evidence.flow.digest)
      const state=(await run('projection')).projection.uncertainties.find(x=>x.id===u.id)
      assert.equal(state.status,'stale')
      assert.equal(restored.factsSha,(await sync({},true)).factsSha)
    })
  }
})

test('Only immutable Java receiver roots and non-overridable factories supply a path projection',async()=>{
  const edits=[
    source.replace('final class Folders','class Folders'),
    source.replace('final File root, other;','File root, other;'),
    source.replaceAll('new File(root,','new File(resolve(),'),
    source.replace('key+"/"+seq+"__2"','key+"/"+seq+extension()'),
    source.replace('File variant(int seq) {','File variant(int seq) { if (missing()) return null;'),
    source.replace('final class Folders','class Folders<File>')
  ]
  for(const text of edits) await inspect(text,async(f,{query})=>{
    assert(!f.symbols.some(s=>s.id===id('variant.<path>')))
    assert(!f.resources.some(s=>s.id===sibling))
    const r=await query('indirect')
    assert.equal(r.complete,false)
    assert.equal(r.truth,'unknown')
    assert(r.items.every(i=>i.binding!==sibling))
  })
})

test('Editing a distinct Java path invalidates forwarding evidence; restoring it does not revive old decisions',()=>
  inspect(source,async(f,{sync,approve,issued,hits,run})=>{
    const u=issued(f)
    await approve(u,sibling)
    const edited=await sync({[file]:source.replace('"__2"','"-copy"')})
    assert.deepEqual(edited.stale,[u.id])
    assert.notEqual(issued(edited.facts).evidence.flow.digest,u.evidence.flow.digest)
    assert.deepEqual(await hits('indirect'),operations(sibling))
    assert.equal(edited.factsSha,(await sync({},true)).factsSha)
    const detached=await sync({[file]:source.replace('final File root, other;','File root, other;')})
    assert(!detached.facts.resources.some(s=>s.id===sibling))
    assert.equal(detached.factsSha,(await sync({},true)).factsSha)
    const restored=await sync({[file]:source})
    assert.equal(issued(restored.facts).evidence.flow.digest,u.evidence.flow.digest)
    assert.equal((await run('projection')).projection.uncertainties.find(x=>x.id===u.id).status,'stale')
  }))

test('A human decision on a helper retains the file factory inputs after projection',async()=>{
  const initial=`import java.io.File;
class Service {
  final File root;
  final String prefix="key";
  final int current=7;
  Service(File root){ this.root=root; }
  static int unrelated(){ return 17; }
  static String encode(int value){ return Integer.toString(value); }
  private File child(int index){ return new File(root, prefix+"/"+encode(index)); }
  static void touch(File value){ value.delete(); }
  void enter(){ touch(child(current)); }
}`
  const harmless=initial.replace('return 17','return 18')
  for(const edit of [
    harmless.replace('"key"','"group"'),
    harmless.replace('Integer.toString(value)','Integer.toString(-value)'),
    harmless.replace('current=7','current=9')
  ]) await inspect(initial,async(f,{issued,run,sync,query})=>{
    const u=issued(f)
    await run('uncertainty resolve',{actor:'human',id:u.id,binding:parent,kind:'write',
      rationale:'The helper is only called with a path below this root.'})
    const unchanged=await sync({[file]:harmless})
    assert.deepEqual(unchanged.stale,[])
    assert.equal(issued(unchanged.facts).evidence.flow.digest,u.evidence.flow.digest)
    assert.equal((await query('enter',{view:'confirmed',binding:parent,kind:'write'})).total,1)
    const changed=await sync({[file]:edit})
    assert.deepEqual(changed.stale,[u.id])
    assert.notEqual(issued(changed.facts).evidence.flow.digest,u.evidence.flow.digest)
    assert.equal((await query('enter',{view:'confirmed',binding:parent,kind:'write'})).total,0)
    assert.equal(changed.factsSha,(await sync({},true)).factsSha)
    const restored=await sync({[file]:initial})
    assert.equal(issued(restored.facts).evidence.flow.digest,u.evidence.flow.digest)
    assert.equal((await query('enter',{view:'confirmed',binding:parent,kind:'write'})).total,0)
  })
})

test('a shared declaration retains its domain at each call and across a forwarding helper',()=>inspect(`import java.io.File;
class Service {
  final File root;
  Service(File value){ root=value; }
  private File child(String token){ return new File(root,token); }
  static void touch(File path){ if(path.exists()) path.delete(); }
  static void forward(File path){ touch(path); }
  void plain(){ touch(root); }
  void nested(){ touch(child("item")); }
  void raw(){ forward(root); }
  void derived(){ forward(child("archive")); }
  void unknown(File input){ forward(input); }
}`,async(f,{hits,issued})=>{
  const direct=id('Service.root::file')
  for (const name of ['plain','raw']) assert.deepEqual(await hits(name),operations(direct))
  for (const name of ['nested','derived']) assert.deepEqual(await hits(name),operations(parent))
  for (const name of ['unknown','forward','touch']) assert.deepEqual(await hits(name),operations(direct,parent))
  assert(issued(f).evidence.flow.steps.some(s=>s.resourceKind==='directory'))
}))
