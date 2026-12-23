import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file='src/Paths.java', id=name=>file+'#'+name
const directory=id('Paths.folder::directory'), standalone=id('Paths.record::file')
const policy={modules:{app:'src'},entities:{
  root:{owner:'app',binding:directory,bindingMode:'location',public:['known']},
  item:{owner:'app',binding:standalone,bindingMode:'location',public:['direct','external','alias','stream','string','pair','nio','forward']}
}}
const source=`import java.io.*;
import java.nio.file.Path;
class Paths {
  File folder, record;
  void known() {new File(folder,"child").delete();}
  void direct() {record.delete();}
  void external(File parent){new File(parent,"child").delete();}
  void string(String parent){new java.io.File(parent,"child").delete();}
  void alias(File input){File candidate=new File(input,"child");candidate.delete();}
  boolean read(File input) {return new File(input,"child").exists();}
  void stream(File home) throws Exception {new FileOutputStream(new File(home,"name")).write(1);}
  void pair(File a,File b){new File(a,"x").renameTo(new File(b,"y"));}
  void rename(File a,File b){new File(a,"x").renameTo(b);}
  void nio(Path input){input.resolve("x").toFile().delete();}
  static File child(File base){return new File(base,"x");}
  void forward(File input){child(input).delete();}
  void earlier(boolean v){File x=record;if(v)x=new File(folder,"a");x.delete();}
  void later(boolean v){File x=new File(folder,"a");if(v)x=record;x.delete();}
  void opaque(File input){File x=new File(input,"name");x=record;x.delete();}
  void unknown(File input){input.delete();}
}`
const run=check=>()=>fixture({[file]:source,'invaria.json':policy},async(root,put)=>{
  const ask=(name,args={})=>bus.dispatch(name,args,{root,actor:'human'})
  const scan=async(changes={},args={})=>{
    put(changes)
    const result=await ask('sync',args)
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const {model}=await ask('model')
    const issues=name=>model.uncertainties.filter(u=>u.enclosing===id(name)&&u.reason.code.startsWith('VALUE_'))
    return {...result,facts,model,issues}
  }
  const effects=(name,view='possible')=>ask('effects',{start:id(name),kind:'write',view})
  await check(await scan({},{initFromRepo:true}),{ask,scan,effects})
})

test('A Java child path retains its directory domain through conversions and handles with no supplied root',
  run(async({issues,model},{effects})=>{
    for(const name of ['external','string','alias','stream','pair','nio','forward','read']){
      const operations=issues(name)
      assert.equal(operations.length,name==='pair'?2:1,name)
      for(const u of operations){
        assert.equal(u.reason.code,name==='read'?'VALUE_READ':'VALUE_WRITE',name)
        assert.equal(u.evidence.flow.resourceKind,'directory',name)
        assert.deepEqual(u.evidence.flow.targets,[],name)
        if(name!=='read'){
          assert.deepEqual(u.entities,['root'],name)
          assert.equal(u.action,'block',name)
        }
      }
      assert.deepEqual((await effects(name)).items,[],name)
    }
    assert.equal(issues('unknown')[0].evidence.flow.resourceKind,'file')
    assert.deepEqual(issues('rename').map(u=>u.evidence.flow.resourceKind).sort(),['directory','file'])
    assert(!model.accesses.some(a=>[directory,standalone].includes(a.binding)))
  }))

test('A path merge retains a separate file and directory operation and a replacement kills the old root',
  run(async({issues},{effects})=>{
    for(const name of ['earlier','later']){
      const domains=issues(name).map(u=>[u.evidence.flow.resourceKind,u.evidence.flow.targets]).sort()
      assert.deepEqual(domains,[['directory',[directory]],['file',[standalone]]],name)
      assert.deepEqual((await effects(name)).items.map(i=>i.binding).sort(),[directory,standalone],name)
      assert.deepEqual((await effects(name,'confirmed')).items,[])
    }
    for(const [name,kind,binding] of [['opaque','file',standalone],['direct','file',standalone],['known','directory',directory]]){
      const [u]=issues(name)
      assert.equal(u.evidence.flow.resourceKind,kind)
      assert.deepEqual(u.evidence.flow.targets,[binding])
    }
  }))

test('A directory review cannot be completed with a file and expires when the operand becomes a plain file',
  run(async({issues},{ask,scan,effects})=>{
    const [u]=issues('external'), rationale='Reviewed the independent parent path supplied here.'
    const resolve=binding=>ask('uncertainty resolve',{id:u.id,kind:'write',binding,rationale})
    await assert.rejects(resolve(standalone),{code:'INVALID_RESOLUTION'})
    await resolve(directory)
    assert.deepEqual((await effects('external','confirmed')).items.map(i=>i.binding),[directory])
    const update=await scan({[file]:source.replace('new File(parent,"child").delete()', 'parent.delete()')})
    assert(update.stale.includes(u.id))
    assert.equal(update.issues('external')[0].evidence.flow.resourceKind,'file')
    assert.deepEqual((await effects('external','confirmed')).items,[])
    assert.deepEqual((await scan({},{full:true})).model,update.model)
    await scan({[file]:source})
    assert.equal((await ask('uncertainty inspect',{id:u.id})).uncertainty.status,'stale')
    assert.deepEqual((await effects('external','confirmed')).items,[])
  }))
