import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const entity=(binding,...grants)=>({binding,bindingMode:'location',owner:'core',public:grants})
const rationale='Reviewed the object and the argument at this site.'
const invalid={code:'INVALID_RESOLUTION'}
const scope=(model,entity)=>model.reasoning.rules.find(r=>r.rule==='ENTRY_SCOPE' && r.entity===entity)
const writes=(model,start)=>model.uncertainties.filter(u=>u.enclosing===start && u.reason.code==='VALUE_WRITE')
const scenario=(files,entities,check)=>fixture({...files,'invaria.json':{modules:{core:'src'},entities}},async root=>{
  const run=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
  await run('sync',{initFromRepo:true})
  assert.deepEqual((await run('facts')).facts.parseErrors,[])
  const model=async()=>{
    const {model}=await run('model'),{projection}=await run('projection')
    assert.deepEqual(model.accesses,projection.accesses)
    assert.deepEqual(model.reasoning,projection.reasoning)
    return model
  }
  const effects=async(start,view='confirmed')=>(await run('effects',{start,kind:'write',view}))
    .items.map(i=>i.binding).sort()
  const bind=(u,binding)=>run('uncertainty resolve',{id:u.id,kind:'write',binding,rationale})
  const reopen=u=>run('uncertainty reopen',{id:u.id,rationale})
  const base=await model()
  assert.deepEqual(base.diagnostics.filter(d=>d.rule!=='UNCERTAINTY'),[])
  await check({base,model,effects,bind,reopen})
})

test('An unbound path write can affect files or directories but cannot write a plain field',async()=>{
  const node=name=>`import fs from 'node:fs'
export function ${name}(p){fs.renameSync(p,"new")}`
  const cases={
    RunJs:['js',node('RunJs')],RunTs:['ts',node('RunTs')],
    RunPy:['py','import os\ndef RunPy(p): os.rename(p,"new")'],
    RunGo:['go','package routes\nimport "os"\nfunc RunGo(p string){os.Rename(p,"new")}'],
    RunJava:['java',`import java.nio.file.*;
class App {public static void RunJava(Path p) throws Exception{Files.delete(p);}}`],
    RunCs:['cs',`using System.IO;
class App {public static void RunCs(string p){File.SetAttributes(p,FileAttributes.Hidden);}}`]
  }
  const tree='src/Tree.cs#path::directory',report='src/Report.java#Report.path',count='src/Tree.cs#Tree.count'
  const files={
    'src/Tree.cs':`using System.IO;
class Tree {
  static string path="box";
  int count;
  public static void Inspect(){Directory.GetFiles(path);}
}`,
    'src/Report.java':'import java.nio.file.Path; class Report {Path path; public static void ReadReport(){}}'
  }
  for(const [ext,code] of Object.values(cases)) files['src/App.'+ext]=code
  await scenario(files,{
    tree:entity(tree,'Inspect'),report:entity(report,'ReadReport'),actions:entity(count,...Object.keys(cases))
  },async({base,model,effects,bind,reopen})=>{
    const rows=[]
    for(const [name,[ext]] of Object.entries(cases)){
      const start='src/App.'+ext+'#'+name
      const issues=writes(base,start)
      const roles=issues.map(u=>u.evidence.flow.operand.role).sort()
      assert.deepEqual(roles,['cs','java'].includes(ext) ? [undefined] : ['destination','source'],name)
      for(const u of issues){
        const flow=u.evidence.flow
        assert.equal(flow.operand.object,'path',name)
        assert.deepEqual(flow.targets,[],name)
        assert.equal(u.action,'block',name)
        assert.deepEqual(u.entities,['report','tree'],name)
        assert.deepEqual(u.entryScopeOnly,['report','tree'],name)
        for(const key of ['report','tree']) assert(scope(base,key).assumptions.includes(u.id),name)
      }
      const u=issues.find(u=>u.evidence.flow.operand.role!=='destination')
      await assert.rejects(bind(u,count),invalid)
      await bind(u,report)
      assert.deepEqual(await effects(start),[report],name)
      rows.push(u)
    }
    const fileReviews=await model()
    assert.equal(scope(fileReviews,'report').truth,'false')
    assert.equal(scope(fileReviews,'tree').truth,'unknown')
    for(const u of rows){
      await reopen(u)
      assert.deepEqual(await effects(u.enclosing),[])
      await bind(u,tree)
      assert.deepEqual(await effects(u.enclosing),[tree])
    }
    const reviewed=await model()
    assert.equal(scope(reviewed,'tree').truth,'false')
    assert.equal(scope(reviewed,'report').truth,'unknown')
  })
})

const node=`import fs from 'node:fs'
const root='box',backup='backup'
export function Run(){fs.readdirSync(root);fs.renameSync(root,backup)}`
const moves=[
  ['js',node],['ts',node],
  ['py',`import os
root='box'
backup='backup'
def Run():
 os.listdir(root)
 os.rename(root,backup)`],
  ['go',`package routes
import "os"
var root="box"
var backup="backup"
func Run(){os.ReadDir(root);os.Rename(root,backup)}`],
  ['java',`import java.nio.file.*;
class Port {
 static final Path root=Path.of("box"),backup=Path.of("backup");
 static void Run() throws Exception {Files.list(root);Files.move(root,backup);}
}`,'NIO'],
  ['java',`import java.io.File;
class Port {
 static File root=new File("box"),backup=new File("backup");
 static void Run(){root.list();root.renameTo(backup);}
}`,'File'],
  ['cs',`using System.IO;
class Port {
 static string root="box",backup="backup";
 public static void Run(){Directory.GetFiles(root);Directory.Move(destDirName:backup,sourceDirName:root);}
}`]
]
for(const [ext,code,api=''] of moves){
  test(`Directory evidence covers both move arguments and keeps the entry policy active in ${ext} ${api}`.trim(),()=>{
    const file='src/Port.'+ext,start=file+'#Run',tree=file+'#root::directory',backup=file+'#backup::directory'
    return scenario({
      [file]:code,'src/Actions.java':'class Actions {int count; public static void Inspect(){}}'
    },{
      tree:entity(tree,'Inspect'),actions:entity('src/Actions.java#Actions.count','Run')
    },async({base,model,effects,bind})=>{
      const list=base.uncertainties.find(u=>u.enclosing===start && u.reason.code==='VALUE_READ')
      assert.deepEqual(list.evidence.flow.targets,[tree])
      const operations=writes(base,start)
      assert.deepEqual(operations.map(u=>u.evidence.flow.operand.role).sort(),['destination','source'])
      assert.equal(scope(base,'tree').truth,'unknown')
      assert.deepEqual(await effects(start,'possible'),[tree,backup].sort())
      assert.deepEqual(await effects(start),[])
      for(const u of operations){
        const flow=u.evidence.flow,target=flow.operand.role==='source'?tree:backup
        assert.equal(flow.operand.action,'node')
        assert.deepEqual(flow.targets,[target])
        assert.deepEqual(flow.paths,[{target,relation:'self'}])
        await assert.rejects(bind(u,target===tree ? backup : tree),invalid)
        await bind(u,target)
      }
      const reviewed=await model()
      // Leave the listing pending so the policy violation must come from the move itself.
      assert.equal(reviewed.uncertainties.find(u=>u.id===list.id).status,'pending')
      assert.equal(scope(reviewed,'tree').truth,'false')
      assert.equal(reviewed.verdict,'blocked')
      assert.deepEqual(await effects(start),[tree,backup].sort())
      assert.deepEqual(await effects(start,'possible'),[])
      for(const u of operations){
        const edge=reviewed.accesses.find(a=>a.from===start && a.kind==='write' && a.binding===u.evidence.flow.targets[0])
        assert.deepEqual(edge.operand,u.evidence.flow.operand)
        assert.deepEqual(edge.argumentSite,u.evidence.argumentSite)
      }
    })
  })
}
