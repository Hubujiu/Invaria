import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'
import {WorkerPool} from '../plugins/worker.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const file='src/Updates.java', data='src/Cell.java', outer='src/foreign/Cell.java'
const id=name=>file+'#'+name, cell=field=>data+'#Cell.'+field
const fields=`package local;
public class Cell {
  public int n;
  int[] rows;
  java.util.Map<String,Integer> values;
  java.io.File source;
  java.nio.file.Path path;
  private int hidden;
  Cell(Cell other){other.n=0;this.n=other.n;}
}`
const run=(source,check,extra={})=>()=>fixture({[file]:source,[data]:fields,...extra},async(root,put)=>{
  const ask=(name,args={},actor='human')=>pool.run(()=>bus.dispatch(name,args,{root,actor}))
  const scan=async(changes={},args={})=>{
    put(changes)
    const result=await ask('sync',args)
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const issues=start=>facts.uncertainties.filter(u=>u.enclosing===start&&u.subject.kind==='access')
    return {...result,facts,issues}
  }
  const query=(start,view='possible',extra={})=>ask('effects',{start,view,...extra})
  await check(await scan({},{initFromRepo:!!extra['invaria.json']}),{ask,scan,query})
})

const source=`package local;
class Updates {
  int n;
  void add(Cell c) { c.n += 3; }
  void increment(Cell c) { ++c.n; }
  void decrement(Cell c) { (c).n--; }
  void alias(Cell c) { var a=c; Cell b=a; b.n |= 1; }
  void copy(Cell c) { c.n=0; }
  int read(Cell c) {return c.n;}
  void indexed(Cell c,int i) { c.rows[i] ^= 3; }
  void clear(Cell c) {c.values.clear();}
  void both(Cell c) {this.n=c.n;}
  Runnable later(Cell c){return ()->c.n++;}
}`
test('The declared field of a Java parameter supplies open evidence for both halves of an update',run(source,
  async({facts,issues},{query})=>{
    for(const [name,operand,key] of [['add','c.n'],['increment','c.n'],['decrement','(c).n'],['alias','b.n'],
        ['indexed','c.rows[i]','rows'],['later.<lambda>@1','c.n']]){
      const start=id(name), binding=cell(key??'n'), gaps=issues(start)
      assert.equal(gaps.length,2,name)
      const read=gaps.find(u=>u.reason.code==='UPDATE_INPUT'),write=gaps.find(u=>u.reason.code==='VALUE_WRITE')
      assert.equal(read.reason.expression,operand)
      assert.notEqual(read.id,write.id)
      assert.equal(read.evidence.implicit,'previous-value')
      for(const u of gaps){
        assert.equal(u.evidence.flow.open,true)
        assert.equal(u.evidence.flow.declared,true)
        assert.deepEqual(u.evidence.flow.targets,[binding])
      }
      assert.deepEqual(facts.accesses.filter(a=>a.from===start),[])
      assert.deepEqual((await query(start,'confirmed')).items,[])
      const possible=await query(start)
      assert.deepEqual(possible.items.map(i=>i.kind).sort(),['read','write'])
      assert(possible.items.every(i=>i.binding===binding && i.truth==='unknown'))
      assert.equal(possible.items.find(i=>i.kind==='read').path.at(-1).implicit,'previous-value')
    }
    assert.deepEqual((await query(id('later'))).items,[])
    assert.deepEqual(issues(id('copy')).map(u=>u.reason.code),['VALUE_WRITE'])
    assert.deepEqual(issues(id('read')).map(u=>u.reason.code),['VALUE_READ'])
    assert.deepEqual(issues(id('clear')).map(u=>u.evidence.flow.targets),[[cell('values')]])
    assert.deepEqual(issues(id('both')).map(u=>u.evidence.flow.targets),[[cell('n')]])
    assert.deepEqual(facts.accesses.filter(a=>a.from===id('both')).map(a=>a.binding),[id('Updates.n')])
    const ctor=data+'#Cell.<init>'
    assert.deepEqual(issues(ctor).map(u=>u.reason.code).sort(),['VALUE_READ','VALUE_WRITE'])
    assert.deepEqual(facts.accesses.filter(a=>a.from===ctor),[])
  }))

test('Alias loss, local shadowing and inaccessible members cannot supply a parameter field',run(`package local;
class Updates {
  int n;
  void add(Cell c) { c.n += 1; }
  void remote(foreign.Cell value) { value.n += 2; }
  void wrong(foreign.Cell value) { value.unavailable++; }
  void hidden(Cell c) { c.hidden++; }
  void local(){class Cell{int n;} Cell c=new Cell(); c.n++;}
  <Cell> void generic(Cell c) { c.n++; }
  void unknown(Missing c){ c.n++; }
  void masked(Cell c){ {var alias=c; alias=unavailable(); alias.n++;} }
  void replaced(Cell c){ c=unavailable(); c.n++; }
  void branch(Cell c,boolean ok){ if(ok)c=unavailable(); c.n++; }
  void array(Cell c[]){ c.n++; }
}`,async({issues,facts},{scan})=>{
  for(const [name,binding] of [['add',cell('n')],['remote',outer+'#Cell.n']]){
    assert.deepEqual(issues(id(name)).map(u=>u.evidence.flow.targets),[[binding],[binding]],name)
  }
  for(const name of ['wrong','hidden','local','generic','unknown','masked','replaced','branch','array']){
    assert.deepEqual(issues(id(name)),[],name)
    assert(!facts.accesses.some(a=>a.from===id(name)),name)
  }
  const duplicate=await scan({'src/duplicate.java':'package local; class Cell {int n;}'})
  assert.deepEqual(duplicate.issues(id('add')),[])
  assert.equal(duplicate.issues(id('remote')).length,2)
  assert.equal(duplicate.factsSha,(await scan({},{full:true})).factsSha)
},{[outer]:'package foreign; public class Cell {public int n; int unavailable;}' }))

test('A path field of an external parameter retains separate reference, file and directory identities',run(`package local;
import java.nio.file.*;
class Updates {
  Path path;
  Path lookup(Cell c) {return c.path;}
  boolean absent(Cell c) {return c.source==null;}
  void file(Cell c) throws Exception {Files.delete(c.path);}
  void child(Cell c) throws Exception {Files.delete(c.path.resolve("item"));}
  void delete(Cell c) {c.source.delete();}
  void set(Cell c,Path value) {c.path=value;}
}`,async({facts},{query})=>{
  const memory=cell('path.<reference>')
  assert.equal(facts.symbols.find(x=>x.id===memory).slot.kind,'value')
  for(const [name,kind,key] of [['lookup','read',memory],['absent','read',cell('source')],
    ['file','write',cell('path')],['child','write',cell('path::directory')],['delete','write',cell('source::file')]]) {
    const candidate=await query(id(name),'possible',{kind})
    assert.deepEqual(candidate.items.map(i=>i.binding),[key],name)
    assert.equal(candidate.items[0].truth,'unknown')
    assert.deepEqual((await query(id(name),'confirmed',{kind})).items,[],name)
  }
  assert.deepEqual((await query(id('set'),'possible',{kind:'write'})).items,[])
}))

test('Old-value and write approvals remain independent and expire with the external field declaration',run(
  'package local; class Updates {void change(Cell c){c.n+=3;}}',async({issues,facts},{query,ask,scan})=>{
    const start=id('change'), binding=cell('n')
    const rows=issues(start), write=rows.find(u=>u.reason.code==='VALUE_WRITE')
    const read=rows.find(u=>u.reason.code==='UPDATE_INPUT')
    const state=async u=>(await ask('uncertainty inspect',{id:u.id})).uncertainty.status
    const check=async(u,kind)=>{
      const input={id:u.id,rationale:'Checked the external field used by this update.',kind,binding}
      await assert.rejects(ask('uncertainty resolve',input,'ai'),{code:'HUMAN_REQUIRED'})
      await ask('uncertainty resolve',input)
      const confirmed=await query(start,'confirmed',{kind})
      assert.equal(confirmed.staticTruth,'unknown')
      assert.deepEqual(confirmed.items[0].assumptions,[u.id])
    }
    await check(write,'write')
    assert.equal(await state(read),'pending')
    assert.equal((await query(start,'confirmed',{kind:'read'})).truth,'unknown')
    await check(read,'read')
    assert.deepEqual((await ask('facts')).facts,facts)
    const changed=await scan({[data]:fields.replace('public int n;', 'public long n;')})
    assert.deepEqual(changed.stale.sort(),rows.map(u=>u.id).sort())
    assert.equal(changed.factsSha,(await scan({},{full:true})).factsSha)
    await scan({[data]:fields})
    assert.deepEqual((await query(start,'confirmed')).items,[])
    for(const u of rows) assert.equal(await state(u),'stale')
  }))
