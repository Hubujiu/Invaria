import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const file='src/Action.java', client='src/main.ts'
const slot=name=>file+'#Action.'+name
const start=client+'#write'
const entity=(binding,...entries)=>({binding,bindingMode:'location',owner:'core',public:entries})
const red=entity(slot('red'),'first'), blue=entity(slot('blue'),'write')
const policy={modules:{core:'src'},entities:{red,blue}}
const files={
  [file]:'import java.nio.file.Path; class Action {Path red, blue; void first(){}}',
  [client]:"import fs from 'node:fs'; export function write(input:string){fs.writeFileSync(input,'text')}"
}
const run=(input,check)=>()=>fixture({'invaria.json':policy,...input},async(root,put)=>{
  const ask=(name,args={},actor='human')=>pool.run(()=>bus.dispatch(name,args,{root,actor}))
  const scan=async(changes={},args={})=>{put(changes); return ask('sync',args)}
  const model=async(variant='default')=>(await ask('model',{variant})).model
  const view=async(variant='default')=>(await ask('projection',{variant})).projection
  const writes=(binding,variant='default',view='confirmed')=>ask('effects',{start,binding,kind:'write',view,variant})
  const full=async(...variants)=>{
    const before=await Promise.all(variants.map(view))
    await scan({},{full:true})
    assert.deepEqual(await Promise.all(variants.map(view)),before)
  }
  await scan({},{initFromRepo:true})
  await check({ask,scan,model,view,writes,full})
})
const pending=(m,fn=start)=>m.uncertainties.find(u=>u.enclosing===fn && u.reason.code==='VALUE_WRITE')
const rule=(m,name='red',type='ENTRY_SCOPE')=>m.reasoning.rules.find(r=>r.rule===type && r.entity===name)
const truths=row=>[row.truth,row.staticTruth]
const rationale='Checked the target supplied to this entry.'
function blocked(u,...entities){
  assert.deepEqual(u.entities,entities)
  assert.deepEqual(u.entryScopeOnly,entities)
  assert.equal(u.scope,'CRITICAL_PROTECTED')
  assert.equal(u.action,'block')
}

test('A file slot is shared across runtimes without inventing an access or granting sibling authority',
  run(files,async({ask,model,view,writes,full})=>{
    const before=await model(), u=pending(before)
    const {facts}=await ask('facts')
    assert.equal(facts.symbols.find(s=>s.id===slot('red')).slot.kind,'file')
    assert.equal(u.evidence.flow.resourceKind,'file')
    assert.deepEqual(u.evidence.flow.targets,[])
    blocked(u,'red')
    assert.equal(before.verdict,'blocked')
    assert.deepEqual(truths(rule(before)),['unknown','unknown'])
    assert.deepEqual(rule(before).assumptions,[u.id])
    for(const type of ['OWNER_WRITE','PRIVATE_ENTRY']) assert.deepEqual(truths(rule(before,'red',type)),['true','true'])
    assert.deepEqual(truths(rule(before,'blue')),['true','true'])
    for(const kind of ['confirmed','possible']){
      const result=await writes('red','default',kind)
      assert.equal(result.complete,false)
      assert.deepEqual(truths(result),['unknown','unknown'])
      assert.deepEqual(result.items,[])
    }
    assert.deepEqual((await view()).reasoning,before.reasoning)
    const resolve=binding=>ask('uncertainty resolve',{id:u.id,binding,kind:'write',rationale})
    await resolve(slot('blue'))
    const reviewed=await model()
    assert.deepEqual(truths(rule(reviewed)),['true','unknown'])
    assert.deepEqual(rule(reviewed).assumptions,[u.id])
    assert.equal(reviewed.verdict,'pass')
    assert.deepEqual(truths(await writes('red')),['false','unknown'])
    assert.deepEqual(truths(await writes('blue')),['true','unknown'])
    const route=await ask('route',{entity:'blue',entry:'write'})
    assert.equal(route.connected,true)
    assert.deepEqual(truths(route),['true','unknown'])
    assert.deepEqual(route.assumptions,[u.id])
    await ask('uncertainty reopen',{id:u.id,rationale})
    blocked(pending(await model()),'red')
    await resolve(slot('red'))
    const violation=await model()
    assert.equal(violation.verdict,'blocked')
    assert.deepEqual(truths(rule(violation)),['false','unknown'])
    assert.deepEqual(violation.diagnostics.find(d=>d.rule==='ENTRY_SCOPE').assumptions,[u.id])
    assert.deepEqual(truths(await writes('red')),['true','unknown'])
    assert.deepEqual((await ask('facts')).facts,facts)
    await full('default')
  }))

test('A directory, an in-memory field and another owner cannot stand in for a shared file slot',run({
  ...files,
  [file]:files[file].replace('void first()','int count; void local(){} void first()'),
  [client]:files[client]+`
const folder='out'
export function directory(){fs.mkdirSync(folder)}
export function mkdir(input:string){fs.mkdirSync(input)}`,
  'src/work.go':`package test
import "os"
func Remove(input string){os.Remove(input)}
func Save(input string){os.WriteFile(input,nil,0600)}
func Create(input string){os.Mkdir(input,0)}`,
  'src/worker.py':"def do_write(path): open(path,'w')",
  'src/Other.java':'import java.nio.file.Path; class Other {Path target; void remote(){}}',
  'invaria.json':{modules:{core:[file,client,'src/work.go','src/worker.py'],external:'src/Other.java'},entities:{
    red, blue:entity(slot('blue'),'write','mkdir','Remove','Save','Create','do_write'),
    count:entity(slot('count'),'local'),folder:entity(client+'#folder::directory','directory'),
    remote:{...entity('src/Other.java#Other.target','remote'),owner:'external'}
  }}
},async({model,view,full})=>{
  const m=await model()
  assert(!m.diagnostics.some(d=>['ENTRY_SCOPE','OWNER_WRITE','BINDING','ENTRY'].includes(d.rule)))
  for(const name of [start,'src/work.go#Save','src/worker.py#do_write']){
    const u=pending(m,name)
    blocked(u,'red')
    assert.equal(u.evidence.flow.resourceKind,'file')
    assert(rule(m,'red').assumptions.includes(u.id))
    for(const e of ['blue','count','folder','remote']) assert(!rule(m,e).assumptions.includes(u.id))
  }
  // os.Remove accepts a file or an empty directory (go.dev/pkg/os/#Remove).
  // Neither a memory field nor an unrelated owner is a compatible path.
  const remove=pending(m,'src/work.go#Remove')
  assert.deepEqual(remove.evidence.flow.operand,{object:'path',action:'node'})
  blocked(remove,'folder','red')
  for(const e of ['folder','red']) assert(rule(m,e).assumptions.includes(remove.id))
  for(const e of ['blue','count','remote']) assert(!rule(m,e).assumptions.includes(remove.id))
  for(const name of [client+'#mkdir','src/work.go#Create']){
    const u=pending(m,name)
    blocked(u,'folder')
    assert.equal(u.evidence.flow.resourceKind,'directory')
    assert(!rule(m,'red').assumptions.includes(u.id))
  }
  assert.deepEqual((await view()).reasoning,m.reasoning)
  await full('default')
}))

test('Approving one build never authorizes a sibling build and a withdrawn file approval does not revive',run({
  ...files,'invaria.analysis.json':{ecmascript:{variants:{alternate:{}}}}
},async({ask,model,scan,writes,full})=>{
  const base=await model(), alt=await model('alternate')
  const first=pending(base), second=pending(alt)
  assert.notEqual(first.id,second.id)
  for(const u of [first,second]) blocked(u,'red')
  const claim={version:1,bindings:[{id:'alternate-save',variant:'alternate',uncertaintyId:second.id,
    from:start,kind:'write',target:slot('blue'),complete:true,evidence:[file,client],rationale}]}
  const declarations='invaria.bindings.json'
  await scan({[declarations]:claim})
  const {generationId,reviewDigest,items}=await ask('bindings preview')
  assert.equal(items.length,1)
  assert.equal(items[0].humanRequired,true)
  await assert.rejects(ask('bindings import',{generationId,reviewDigest},'ai'),{code:'HUMAN_REQUIRED'})
  await ask('bindings import',{generationId,reviewDigest})
  assert.deepEqual(await model(),base)
  const accepted=await model('alternate')
  assert.equal(accepted.verdict,'pass')
  assert.equal(pending(accepted).status,'resolved')
  assert.deepEqual(truths(rule(accepted)),['true','unknown'])
  assert.deepEqual(truths(await writes('blue','alternate')),['true','unknown'])
  assert.deepEqual(truths(await writes('blue')),['unknown','unknown'])
  const removed=await scan({[declarations]:null})
  assert.deepEqual(removed.stale,[second.id])
  for(const restore of [false,true]){
    if(restore) await scan({[declarations]:claim})
    assert.deepEqual(await model(),base)
    const after=await model('alternate'), stale=pending(after)
    assert.equal(stale.status,'stale')
    assert.equal(stale.action,'block')
    assert(stale.entities.includes('red'))
    assert.deepEqual(truths(rule(after)),['unknown','unknown'])
    assert.equal((await writes('blue','alternate')).total,0)
    assert.deepEqual(truths(await writes('blue','alternate')),['unknown','unknown'])
    assert.equal((await ask('route',{entity:'blue',entry:'write',variant:'alternate'})).connected,false)
    await full('default','alternate')
  }
}))

const java=`import java.nio.file.*;
class Action {
  Path red, blue;
  void first() {}
  void direct(Path value) throws Exception {Files.delete(value);}
  static void remove(Path value) throws Exception {Files.delete(value);}
  void relay(Path value,String... tags) throws Exception {remove(value);}
  void write(Path input) throws Exception {relay(input,"x");}
  static final class Change {
    Change(Path value) throws Exception {this(value,0);}
    Change(Path value,int count) throws Exception {Files.delete(value);}
  }
  void make(Path input) throws Exception {new Change(input);}
}`
test('A delegated Java operation still requires review after the duplicate JDK boundary is dismissed',run({
  [file]:java,'invaria.json':{modules:{core:'src'},entities:{red,blue:entity(slot('blue'),'direct','write','make')}}
},async({model,ask,full})=>{
  const before=await model()
  const operations=before.uncertainties.filter(u=>u.reason.code==='VALUE_WRITE')
  assert.equal(operations.length,3)
  const boundaries=before.uncertainties.filter(u=>u.reason.code==='UNMODELED_BOUNDARY')
  assert.equal(boundaries.length,3)
  for(const u of boundaries) await ask('uncertainty dismiss',{id:u.id,rationale:'The independent file operation is still open.'})
  const after=await model()
  for(const u of operations){
    blocked(u,'red')
    const active=after.uncertainties.find(v=>v.id===u.id)
    blocked(active,'red')
    assert.equal(active.status,'pending')
    assert(rule(after).assumptions.includes(u.id))
  }
  assert.deepEqual(truths(rule(after)),['unknown','unknown'])
  assert.equal(after.verdict,'blocked')
  for(const entry of ['direct','write','make']){
    const effect=await ask('effects',{start:file+'#'+entry,kind:'write',binding:'red',view:'possible'})
    assert.equal(effect.complete,false)
    assert.deepEqual(truths(effect),['unknown','unknown'])
    assert.deepEqual(effect.items,[])
  }
  await full('default')
}))

const shared=`import java.nio.file.*;
class Action {
  Path red, blue;
  void first() {}
  static void erase(Path target) throws Exception {Files.delete(target);}
  void forward(Path path,String... labels) throws Exception {erase(path);}
  void write() throws Exception {forward(blue);}
  void external(Path input) throws Exception {forward(input,"external");}
}`
test('A known argument of a shared helper never closes another entry with an external input',run({
  [file]:shared,'invaria.json':{modules:{core:'src'},entities:{red,blue:entity(slot('blue'),'write','external')}}
},async({model,ask,scan,full})=>{
  const verify=async input=>{
    const m=await model(), u=pending(m,file+'#erase')
    assert.deepEqual(u.evidence.flow.targets,[slot('blue')])
    assert.deepEqual(u.evidence.flow.parameter,{owner:file+'#erase',index:0})
    assert.deepEqual(u.entities,input?['blue','red']:['blue'])
    assert.deepEqual(u.entryScopeOnly,input?['red']:undefined)
    assert.equal(rule(m).assumptions.includes(u.id),input)
    for(const entry of ['write','external']){
      const result=await ask('effects',{start:file+'#'+entry,kind:'write',view:'possible'})
      assert.equal(result.complete,false)
      assert.deepEqual(result.items.map(i=>i.binding),[slot('blue')])
      assert(result.items.every(i=>i.truth==='unknown'))
      assert(!m.calls.some(c=>c.from===file+'#'+entry))
    }
    await full('default')
  }
  await verify(true)
  await scan({[file]:shared.replace('forward(input,','forward(blue,')})
  await verify(false)
  await scan({[file]:shared})
  await verify(true)
}))
