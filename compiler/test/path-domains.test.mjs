import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const cs='src/core/Root.cs',java='src/core/Store.java',remote='src/aux/Archive.cs'
const entries={
  RunCs:cs,RunJava:java,RunGo:'src/core/store.go',RunJs:'src/core/view.js',RunTs:'src/core/load.ts',RunPy:'src/core/save.py'
}
const tree=cs+'#tree::directory',file=cs+'#tree::file',other=remote+'#foreign::directory'
const report=java+'#Store.report',task=cs+'#Root.count'
const entity=(binding,owner,...grants)=>({binding,bindingMode:'location',owner,public:grants})
const policy={
  modules:{core:'src/core',aux:'src/aux'},
  entities:{
    tree:entity(tree,'core','InspectTree'),
    other:entity(other,'aux','ViewRemote','OtherSelf','OtherChild'),
    report:entity(report,'core','View'),
    task:entity(task,'core',...Object.keys(entries),'FileCs','FolderCs','Self','Child','FileSelf','Supply')
  }
}
const files={
  'invaria.json':policy,
  [remote]:`using System.IO;
class Archive {
 static string foreign = "bucket";
 public static void ViewRemote(){Directory.GetFiles(foreign);}
 public static void OtherSelf(){Directory.CreateDirectory(foreign);}
 public static void OtherChild(){File.WriteAllText(Path.Combine(foreign,"item"),"data");}
}`,
  [cs]:`using System.IO;
class Root {
 static string tree = "bucket";
 int count;
 static void Make(string path){Directory.CreateDirectory(path);}
 static void Write(string path){File.WriteAllText(path,"item");}
 public static void Supply(){Make(tree);Write(Path.Combine(tree,"item"));}
 public static void InspectTree(){Directory.GetFiles(tree);}
 public static void Self(){Directory.CreateDirectory(tree);}
 public static void Child(){File.WriteAllText(Path.Combine(tree,"item"),"data");}
 public static void FileSelf(){File.WriteAllText(tree,"data");}
 public static void RunCs(string input){File.WriteAllText(Path.Combine(input,"item"),"value");}
 public static void FileCs(string input){File.WriteAllText(input,"value");}
 public static void FolderCs(string input){Directory.CreateDirectory(input);}
}`,
  [java]:`import java.nio.file.Path;
import java.nio.file.Files;
class Store {
 Path report;
 void View(){}
 public static void RunJava(Path input) throws Exception{Files.writeString(input.resolve("item"),"value");}
}`,
  [entries.RunGo]:`package core
import "os"
import "path/filepath"
func RunGo(input string){os.WriteFile(filepath.Join(input,"item"),nil,0600)}`,
  [entries.RunJs]:`import fs from 'node:fs'
import path from 'node:path'
export function RunJs(input){fs.writeFileSync(path.join(input,'item'),'value')}`,
  [entries.RunTs]:`import fs from 'node:fs'
import path from 'node:path'
export function RunTs(input:string){fs.writeFileSync(path.join(input,'item'),'value')}`,
  [entries.RunPy]:`from os.path import join
def RunPy(input): open(join(input,'item'),'w')`
}
const rationale='Reviewed the resource supplied to this write.'
const invalid={code:'INVALID_RESOLUTION'}
const rule=(model,entity,rule='ENTRY_SCOPE')=>model.reasoning.rules.find(r=>r.entity===entity && r.rule===rule)
const write=(model,entry)=>model.uncertainties.find(u=>u.enclosing===entry && u.reason.code==='VALUE_WRITE')
const scenario=verify=>()=>fixture(files,async(root,put)=>{
  const run=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
  const scan=async(changes={},options={})=>{put(changes);return run('sync',options)}
  const model=async()=>{
    const {model}=await run('model'),{projection}=await run('projection')
    assert.deepEqual(model.reasoning,projection.reasoning)
    assert.deepEqual(model.accesses,projection.accesses)
    return model
  }
  const bind=(u,binding)=>run('uncertainty resolve',{id:u.id,kind:'write',binding,rationale})
  const bindAll=(u,...bindings)=>run('uncertainty resolve',{id:u.id,rationale,supplementalFacts:{
    accesses:bindings.map(binding=>({kind:'write',binding,from:u.enclosing}))
  }})
  const confirmed=async u=>(await run('effects',{start:u.enclosing,kind:'write',view:'confirmed'}))
    .items.map(i=>i.binding)
  const start=await scan({},{initFromRepo:true}),base=await model()
  assert.deepEqual((await run('facts')).facts.parseErrors,[])
  assert.deepEqual(base.diagnostics.filter(d=>d.rule!=='UNCERTAINTY'),[])
  await verify({run,scan,model,base,start,bind,bindAll,confirmed})
})

test('An unknown directory feeding a child file write has the same review domain across six languages',
  scenario(async({base,model,bind,confirmed})=>{
    const rows=[]
    for (const [name,source] of Object.entries({...entries,FileCs:cs,FolderCs:cs})) {
      const u=write(base,source+'#'+name), direct=name==='FileCs'
      const entity=direct ? 'report' : 'tree', target=direct ? report : tree
      const flow=u.evidence.flow
      assert.equal(flow.resourceKind,direct ? 'file' : 'directory',name)
      assert.deepEqual(flow.targets,[],name)
      assert.deepEqual(u.entryScopeOnly,[entity],name)
      assert.deepEqual(u.entities,[entity],name)
      assert.equal(u.action,'block',name)
      for(const key of ['tree','report','other'])
        assert.equal(rule(base,key).assumptions.includes(u.id),key===entity,name+' '+key)
      await assert.rejects(bind(u,direct ? tree : report),invalid)
      await assert.rejects(bind(u,task),invalid)
      assert.deepEqual(await confirmed(u),[])
      await bind(u,target)
      rows.push([u,target])
    }
    const after=await model()
    for (const [u,target] of rows) {
      assert.equal(write(after,u.enclosing).status,'resolved')
      assert.deepEqual(await confirmed(u),[target])
    }
  }))

test('A helper cannot trade a proven self or child input for another owner’s same-named directory',
  scenario(async({base,bind,bindAll,confirmed})=>{
    for (const [name,relation] of [['Make','self'],['Write','child']]) {
      const u=write(base,cs+'#'+name),flow=u.evidence.flow
      assert.equal(flow.parameter.index,0)
      assert.deepEqual(flow.targets,[tree])
      assert.deepEqual(flow.paths,[{target:tree,relation}])
      await assert.rejects(bind(u,other),invalid)
      await assert.rejects(bindAll(u,tree,other),invalid)
      await assert.rejects(bindAll(u,tree,file),invalid)
      await bind(u,tree)
      assert.deepEqual(await confirmed(u),[tree])
    }
  }))

test('A directory and its child keep their lexical relationship under each owner',
  scenario(async({base,bind,bindAll,confirmed})=>{
    for (const [source,prefix,root] of [[cs,'',tree],[remote,'Other',other]]) {
      for (const [name,relation] of [['Self','self'],['Child','child']]) {
        const u=write(base,source+'#'+prefix+name),flow=u.evidence.flow
        assert.deepEqual(flow.targets,[root])
        assert.deepEqual(flow.paths,[{target:root,relation}])
        assert.deepEqual(flow.operand,name==='Self' ?
          {object:'directory',action:'ancestors'} : {object:'file',action:'contents'})
        const swapped=root===tree?other:tree
        await assert.rejects(bind(u,swapped),invalid)
        await assert.rejects(bindAll(u,root,swapped),invalid)
        await assert.rejects(bind(u,file),invalid)
        await assert.rejects(bindAll(u,root,file),invalid)
        await bind(u,root)
        assert.deepEqual(await confirmed(u),[root])
      }
    }
    const self=write(base,cs+'#FileSelf')
    assert.deepEqual(self.evidence.flow.paths,[{target:file,relation:'self'}])
    await assert.rejects(bind(self,tree),invalid)
    await bind(self,file)
    assert.deepEqual(await confirmed(self),[file])
  }))

test('A manual directory binding cannot confer ownership or survive a changed and restored path',
  scenario(async({run,scan,model,base,start,bind,confirmed})=>{
    const u=write(base,cs+'#RunCs')
    await bind(u,other)
    const crossed=await model()
    assert.equal(rule(crossed,'other','OWNER_WRITE').truth,'false')
    assert.deepEqual(await confirmed(u),[other])
    await run('uncertainty reopen',{id:u.id,rationale})
    assert.deepEqual(await confirmed(u),[])
    await bind(u,tree)
    assert.deepEqual(await confirmed(u),[tree])
    const changed=files[cs].replace('Path.Combine(input,"item")','input')
    for (const [code,domain] of [[changed,'file'],[files[cs],'directory']]) {
      const sync=await scan({[cs]:code})
      if (domain==='file') assert.deepEqual(sync.stale,[u.id])
      else assert.equal(sync.factsSha,start.factsSha)
      const current=write(await model(),u.enclosing)
      assert.equal(current.id,u.id)
      assert.equal(current.status,'stale')
      assert.equal(current.evidence.flow.resourceKind,domain)
      assert.deepEqual(await confirmed(u),[])
    }
    const incremental=await model()
    await scan({},{full:true})
    assert.deepEqual(await model(),incremental)
  }))
