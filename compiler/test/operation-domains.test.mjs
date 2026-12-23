import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {accountsForOperation} from '../core/approval.mjs'
import {makeDecision,targets} from '../core/overlay.mjs'
import {transaction} from '../core/store.mjs'
import {fixture} from './helpers.mjs'

const file='src/Source.java'
const id=name=>file+'#'+name
const source=`import java.io.File;
import java.nio.file.*;
import java.util.List;
class Source {
  File item;
  Path folder;
  List<String> names;
  File inspect() { Source self=this; return self.item; }
  Path holder() { Source self=this; return self.folder; }
  void rebind(File next) { Source self=this; self.item=next; }
  boolean present() { return item.exists(); }
  void delete() { item.delete(); }
  boolean scan() { return Files.isDirectory(folder); }
  void create() throws Exception { Files.createDirectory(folder); }
  boolean regular() { return Files.exists(folder); }
  int count() { return names.size(); }
  void empty() { names.clear(); }
}`
const rationale='Independently reviewed the receiver and operation.'
const invalid={code:'INVALID_RESOLUTION'}
const carrier=id('Source.item'), disk=carrier+'::file'
const path=id('Source.folder'), ref=path+'.<reference>', directory=path+'::directory'
const names=id('Source.names')
const cases=[
  ['inspect','read',carrier,disk], ['rebind','write',carrier,disk],
  ['holder','read',ref,path], ['count','read',names,directory], ['empty','write',names,path],
  ['present','read',disk,carrier], ['delete','write',disk,carrier],
  ['scan','read',directory,ref], ['create','write',directory,ref], ['regular','read',path,ref]
]
const access=(u,binding,kind)=>({accesses:[{from:u.enclosing,kind,binding}]})
const scenario=check=>()=>fixture({[file]:source},async(root,put)=>{
  const run=(name,args={},actor='human')=>bus.dispatch(name,args,{root,actor})
  const start=await run('sync')
  const {facts}=await run('facts')
  assert.deepEqual(facts.parseErrors,[])
  const issue=(name,kind)=>facts.uncertainties.find(u=>u.enclosing===id(name) &&
    u.reason.code==='VALUE_'+kind.toUpperCase())
  await check({root,put,run,issue,facts,start,symbols:targets(facts)})
})

test('Complete receiver reviews retain the observed operation on memory, files and directories',scenario(
  async({run,put,issue,symbols,facts})=>{
    const rules=[]
    for (const [name,kind,correct,wrong] of cases) {
      const u=issue(name,kind)
      assert.deepEqual(u.evidence.flow.targets,[correct],name)
      const request={id:u.id,kind,rationale}
      assert(!accountsForOperation(u,'resolved',access(u,wrong,kind),symbols),name)
      assert(accountsForOperation(u,'partial',access(u,wrong,kind),symbols),name)
      assert(accountsForOperation(u,'resolved',access(u,correct,kind),symbols),name)
      const valid=access(u,correct,kind).accesses[0]
      const other=kind==='read'?'write':'read'
      assert(!accountsForOperation(u,'partial',access(u,correct,other),symbols),name)
      for (const invalid of [access(u,wrong,kind).accesses[0],{...valid,kind:other}])
        assert(!accountsForOperation(u,'resolved',{accesses:[valid,invalid]},symbols),name)
      assert(!accountsForOperation(u,'resolved',{accesses:[valid],calls:[{from:u.enclosing,to:id('inspect')}]},symbols),name)
      await assert.rejects(run('uncertainty resolve',{...request,binding:wrong}),invalid)
      await assert.rejects(run('uncertainty resolve',{...request,binding:correct},'ai'),{code:'HUMAN_REQUIRED'})
      const rule={id:name,from:u.enclosing,uncertaintyId:u.id,kind,target:correct,complete:true,evidence:[file],rationale}
      put({'invaria.bindings.json':{version:1,bindings:[{...rule,target:wrong}]}})
      await assert.rejects(run('bindings preview'),invalid)
      rules.push(rule)
    }
    put({'invaria.bindings.json':{version:1,bindings:rules}})
    const {generationId,reviewDigest,items}=await run('bindings preview')
    assert.equal(items.length,cases.length)
    assert(items.every(item=>item.humanRequired))
    await assert.rejects(run('bindings import',{generationId,reviewDigest},'ai'),{code:'HUMAN_REQUIRED'})
    const {change}=await run('bindings import',{generationId,reviewDigest})
    assert.equal(change.resolved,cases.length)
    const added=(await run('model')).model.accesses.filter(a=>a.uncertaintyId)
    for (const [name,kind,correct] of cases)
      assert.deepEqual(added.filter(a=>a.from===id(name)).map(a=>[a.kind,a.binding]),[[kind,correct]])
    assert.deepEqual((await run('facts')).facts,facts)
  }))

test('Old human approvals crossing storage domains expire without a source edit or a digest change',scenario(
  async({root,put,run,start,issue,symbols})=>{
    const rows=cases.slice(0,5).map(([name,kind,,wrong])=>{
      const u=issue(name,kind)
      return makeDecision(u,symbols,access(u,wrong,kind),{status:'resolved',rationale,actor:'human'})
    })
    put({'old.json':{schema:3,resolutions:rows}})
    await assert.rejects(run('resolutions import',{file:'old.json'}),{code:'STALE_RESOLUTION'})
    await transaction(root,'write',({write})=>{ for (const row of rows) write.resolution(row) })
    const changed=await run('sync')
    assert.equal(changed.factsSha,start.factsSha)
    assert.deepEqual(changed.stale.sort(),rows.map(r=>r.uncertaintyId).sort())
    const {model}=await run('model')
    assert(!model.accesses.some(a=>a.uncertaintyId))
    for (const row of rows) {
      const u=model.uncertainties.find(u=>u.id===row.uncertaintyId)
      assert.equal(u.status,'stale')
      assert.equal(u.resolution.staleReason,'evidence-changed')
    }
    assert.equal((await run('sync',{full:true})).factsSha,changed.factsSha)
    assert(!(await run('model')).model.accesses.some(a=>a.uncertaintyId))
  }))

test('A mixed or unknown alias cannot establish that an operation is confined to memory',scenario(
  async({issue,symbols})=>{
    const observed=issue('inspect','read'), flow=observed.evidence.flow
    const proposed=access(observed,disk,'read')
    const accepted=(targets,extra={})=>accountsForOperation(
      {...observed,evidence:{...observed.evidence,flow:{...flow,targets,...extra}}},
      'resolved',proposed,symbols)
    symbols.set('unspecified',{kind:'state'})
    symbols.set('uncertain',{kind:'state',slot:{kind:'collection',provisional:true}})
    assert(!accepted([carrier,names]))
    assert(accepted([carrier,'unspecified']))
    assert(accepted([carrier,'uncertain']))
    assert(accepted([carrier,disk]))
    assert(accepted([]))
    assert(accepted([carrier],{truncated:true}))
    assert(!accepted([carrier],{truncated:true,previewOnly:true}))
    assert(accepted([],{resourceKind:'file'}))
    assert(!accepted([],{resourceKind:'directory'}))
    assert(!accepted([carrier,'unspecified'],{unboundInputs:true}))
  }))

test('A method-guarded lookup keeps its file operation separate from the container and the stored value',()=>
  fixture({'src/routes.ts':`import fs from 'node:fs'
class Depot {
  source='record'
  paths=new Map()
  fill(){this.paths.set('x',this.source)}
  read(){return fs.readFileSync(this.paths.get('x'))}
  direct(){return fs.readFileSync(this.source)}
}`},async(root,put)=>{
    const run=(name,args={})=>bus.dispatch(name,args,{root})
    const data='src/routes.ts#Depot.source', table='src/routes.ts#Depot.paths', location=data+'::file'
    for (const method of [null,'get','set']) {
      if (method) put({'src/replace.ts':'Map.prototype.'+method+' = external'})
      const change=await run('sync')
      const {facts}=await run('facts'), symbols=targets(facts)
      const observed=facts.uncertainties.find(u=>u.enclosing==='src/routes.ts#read@1' && u.reason.code==='VALUE_READ')
      assert.deepEqual(observed.evidence.flow.targets,method?[]:[location])
      assert.equal(observed.evidence.flow.resourceKind,'file')
      assert(accountsForOperation(observed,'resolved',access(observed,location,'read'),symbols))
      for (const wrong of [table,data])
        assert(!accountsForOperation(observed,'resolved',access(observed,wrong,'read'),symbols))
      const read=facts.uncertainties.find(u=>u.enclosing==='src/routes.ts#fill@1' && u.reason.code==='VALUE_READ')
      assert.deepEqual(read.evidence.flow.targets,[data])
      assert(!accountsForOperation(read,'resolved',access(read,location,'read'),symbols))
      assert.equal(change.factsSha,(await run('sync',{full:true})).factsSha)
    }
  }))
