import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const rationale='Reviewed the entry at each supplied argument.'
const invalid={code:'INVALID_RESOLUTION'}
const entity=(binding,...grants)=>({binding,bindingMode:'location',owner:'core',public:grants})
const owner=model=>model.reasoning.rules.find(r=>r.rule==='OWNER_WRITE' && r.entity==='tree')
const node=[`import fs from 'node:fs'
import {Forward} from './Helper'
const root="tree"
export function Folder(){fs.readdirSync(root);Forward(root)}
export function Document(){fs.readFileSync(root)}
export function External(input){}`,
`import fs from 'node:fs'
const backup="archive"
export function Forward(input){Operate(input)}
function Operate(path){fs.renameSync(path,backup)}`]
const examples={
  js:node,ts:node,
  py:[`import os
from Helper import Forward
root="tree"
def Folder():os.listdir(root);Forward(root)
def Document():open(root,"r")
def External(input):pass`,
`import os
backup="archive"
def Forward(input):Operate(input)
def Operate(path):os.rename(path,backup)`],
  go:[`package routes
import "os"
var root="tree"
func Folder(){os.ReadDir(root);Forward(root)}
func Document(){os.ReadFile(root)}
func External(input string){}`,
`package routes
import "os"
var backup="archive"
func Forward(input string){Operate(input)}
func Operate(path string){os.Rename(path,backup)}`],
  java:[`import java.nio.file.*;
class Port{
 static Path root=Path.of("tree");
 public static void Folder()throws Exception {Files.list(root);Helper.Forward(root);}
 public static void Document()throws Exception {Files.readString(root);}
 public static void External(Path input)throws Exception {}
}`,
`import java.nio.file.*;
class Helper{
 static Path backup=Path.of("archive");
 static void Forward(Path input)throws Exception {Operate(input);}
 static void Operate(Path path)throws Exception {Files.move(path,backup);}
}`],
  cs:[`using System.IO;
class Port {
 static string root="tree";
 public static void Folder(){Directory.GetFiles(root);Helper.Forward(root);}
 public static void Document(){File.ReadAllText(root);}
 public static void External(string input){}
}`,
`using System.IO;
class Helper {
 public static void Forward(string input){Operate(input);}
 static void Operate(string path){File.SetAttributes(path,FileAttributes.Hidden);}
}`]
}

for (const [ext,[start,helper]] of Object.entries(examples)){
  test('A generic path operation keeps each caller’s own entry type through a relay in '+ext,async()=>{
    const app='src/Port.'+ext,lib='src/Helper.'+ext,control='src/Actions.java'
    const tree=app+'#root::directory',file=app+'#root::file',backup=lib+'#backup'
    const move=ext!=='cs'
    const forward=['java','cs'].includes(ext)?'Helper.Forward':'Forward'
    const add=(name,value)=>line=>line.includes(name+'(')?
      line.replace(/(?:;?}|$)/,end=>(line.endsWith('{}')?'':';')+forward+'('+value+')'+
        (end && ['java','cs'].includes(ext)?';}':end)):line
    const second=start.split('\n').map(add('Document','root')).join('\n')
    const unknown=second.split('\n').map(add('External','input')).join('\n')
    const policy={modules:{core:[app,control],aux:lib},entities:{
      tree:entity(tree,'Folder'),task:entity(control+'#Actions.count','Document','External')
    }}
    await fixture({[app]:start,[lib]:helper,[control]:'class Actions {int count;}','invaria.json':policy},async(root,put)=>{
      const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
      const scan=async(text,args={})=>{
        put({[app]:text})
        const change=await ask('sync',args),{facts}=await ask('facts')
        assert.deepEqual(facts.parseErrors,[])
        const {model}=await ask('model')
        assert.deepEqual(model.diagnostics.filter(d=>d.rule!=='UNCERTAINTY'),[])
        const ops=model.uncertainties.filter(u=>u.enclosing===lib+'#Operate' && u.reason.code==='VALUE_WRITE')
        assert.equal(ops.length,move?2:1)
        const source=ops.find(u=>u.evidence.flow.operand.role!=='destination')
        return {change,source,destination:ops.find(u=>u!==source)}
      }
      const bind=(u,...targets)=>ask('uncertainty resolve',{id:u.id,rationale,supplementalFacts:{
        accesses:targets.map(binding=>({from:u.enclosing,kind:'write',binding}))
      }})
      const writes=async(name,view='possible')=>(await ask('effects',{start:app+'#'+name,kind:'write',view}))
        .items.filter(i=>i.binding.startsWith(app+'#')).map(i=>i.binding)
      const first=await scan(start,{initFromRepo:true}),u=first.source
      assert.deepEqual(u.evidence.flow.targets,[tree])
      assert.deepEqual(u.evidence.flow.pathUses.map(s=>s.from),[app+'#Folder'])
      assert(u.entities.includes('tree'))
      if(move) assert.deepEqual(first.destination.evidence.flow.targets,[backup+'::directory'])
      await assert.rejects(bind(u,file),invalid)
      await bind(u,tree)
      assert.equal(owner((await ask('model')).model).truth,'false')
      const both=await scan(second)
      assert(both.change.stale.includes(u.id))
      assert.deepEqual(await writes('Folder','confirmed'),[])
      assert.deepEqual(both.source.evidence.flow.targets,[tree,file].sort())
      assert.deepEqual(await writes('Folder'),[tree])
      assert.deepEqual(await writes('Document'),[file])
      if(move){
        const targets=[backup+'::directory',backup+'::file']
        assert.deepEqual(both.destination.evidence.flow.targets,targets)
        await assert.rejects(bind(both.destination,...targets),invalid)
      }
      await assert.rejects(bind(both.source,tree),invalid)
      await bind(both.source,tree,file)
      assert.deepEqual(await writes('Folder','confirmed'),[tree])
      assert.deepEqual(await writes('Document','confirmed'),[file])
      const missing=await scan(unknown)
      assert(missing.change.stale.includes(u.id))
      assert.equal(missing.source.evidence.flow.unboundInputs,true)
      await assert.rejects(bind(missing.source,tree,file),invalid)
      assert.deepEqual(await writes('External'),[])
      assert.deepEqual(await writes('Folder'),[tree])
      assert.deepEqual(await writes('Document'),[file])
      const full=await scan(unknown,{full:true})
      assert.equal(full.change.factsSha,missing.change.factsSha)
      const restored=await scan(start)
      assert.equal(restored.change.factsSha,first.change.factsSha)
      assert.deepEqual(await writes('Folder','confirmed'),[])
    })
  })
}

test('A disputed path stays open only at the affected input, apart from a typed sibling operation',()=>fixture({
  'src/port.js':`import fs from 'node:fs'
const folder='dir',report='file'
function Erase(path){fs.readFileSync(path);fs.rmSync(path)}
function Move(source,dest){fs.renameSync(source,dest)}
function Replaced(path){path=report;fs.rmSync(path)}
export function Folder(){fs.readdirSync(folder);Erase(folder)}
export function Document(){fs.readFileSync(report);Erase(report)}
export function Mismatch(){fs.readdirSync(folder);fs.readFileSync(report);Move(folder,report)}
export function Reset(){fs.readdirSync(folder);Replaced(folder)}`
},async root=>{
  const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
  await ask('sync')
  const {facts}=await ask('facts'),id=name=>'src/port.js#'+name
  assert.deepEqual(facts.parseErrors,[])
  const ops=name=>facts.uncertainties.filter(u=>u.enclosing===id(name) && u.evidence.flow?.operand)
  const writes=async name=>(await ask('effects',{start:id(name),kind:'write',view:'possible'}))
    .items.map(i=>i.binding).sort()
  const bind=u=>ask('uncertainty resolve',{id:u.id,rationale,supplementalFacts:{
    accesses:u.evidence.flow.targets.map(binding=>({from:u.enclosing,kind:'write',binding}))
  }})
  const tree=id('folder::directory'),file=id('folder::file'),report=id('report::file')
  const erase=ops('Erase'),read=erase.find(u=>u.reason.code==='VALUE_READ')
  assert.deepEqual(read.evidence.flow.targets,[file,report])
  assert(!read.evidence.flow.pathUses)
  const remove=erase.find(u=>u.reason.code==='VALUE_WRITE')
  assert.equal(remove.evidence.flow.unboundInputs,true)
  await assert.rejects(bind(remove),invalid)
  assert.deepEqual(await writes('Folder'),[tree,file])
  assert.deepEqual(await writes('Document'),[report])
  const move=ops('Move')
  assert.equal(move.length,2)
  for (const u of move) {
    assert.equal(u.evidence.flow.unboundInputs,true)
    await assert.rejects(bind(u),invalid)
  }
  const [replaced]=ops('Replaced')
  assert(!replaced.evidence.flow.parameter)
  assert(!replaced.evidence.flow.pathUses)
  assert.deepEqual(await writes('Reset'),[report])
}))

test('Changing the caller’s path before handing it over revokes the old type and the approval',()=>fixture({
  'src/main.go':`package routes
import "os"
var root="dir"
func Run(next string){os.ReadDir(root);Swap(next);Erase(root)}
func Erase(path string){os.Remove(path)}`,
  'src/swap.go':'package routes\nfunc Swap(next string){}'
},async(root,put)=>{
  const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
  const scan=async()=>{
    const change=await ask('sync')
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const u=facts.uncertainties.find(u=>u.enclosing==='src/main.go#Erase' && u.reason.code==='VALUE_WRITE')
    return {change,u}
  }
  const bind=u=>ask('uncertainty resolve',{id:u.id,rationale,kind:'write',binding:u.evidence.flow.targets[0]})
  const {u}=await scan()
  assert.deepEqual(u.evidence.flow.targets,['src/main.go#root::directory'])
  await bind(u)
  put({'src/swap.go':'package routes\nfunc Swap(next string){root=next}'})
  const changed=await scan()
  assert.deepEqual(changed.change.stale,[u.id])
  assert(!changed.u.evidence.flow.pathUses)
  assert.equal(changed.u.evidence.flow.unboundInputs,true)
  await assert.rejects(bind(changed.u),invalid)
}))
