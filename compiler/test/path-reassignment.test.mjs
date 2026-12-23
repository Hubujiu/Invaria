import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

function sources(write){
  const node=`import fs from 'node:fs'
${write?'let':'const'} root='dir'
const other='file',backup='old'
export function Run(){
 fs.readdirSync(root)
 ${write?'root=other':'const snapshot=root'}
 fs.renameSync(root,backup)
}`
  const py=`import os
root='dir'
other='file'
backup='old'
def Run():
 ${write?'global root':''}
 os.listdir(root)
 ${write?'root=other':'snapshot=root'}
 os.rename(root,backup)`
  const go=`package routes
import "os"
var root="dir"
var other="file"
var backup="old"
func Run(){os.ReadDir(root);${write?'root=other':'_=root'};os.Rename(root,backup)}
func Control(){os.ReadDir(backup);os.Rename(root,backup)}`
  const java=`import java.nio.file.*;
class Port {
 static Path root=Path.of("dir"),other=Path.of("file"),backup=Path.of("old");
 static void Run() throws Exception {Files.list(root);${write?'root=other':'Path snapshot=root'};Files.move(root,backup);}
 static void Control() throws Exception {Files.list(backup);Files.move(root,backup);}
}`
  const cs=`using System.IO;
class Port {
 static string root="dir",other="file";
 static void Run() {
  Directory.GetFiles(root);
  ${write?'root=other':'var snapshot=root'};
  File.SetAttributes(root,FileAttributes.Hidden);
 }
}`
  return Object.fromEntries(Object.entries({js:node,ts:node,py,go,java,cs}).map(([ext,code])=>['src/Port.'+ext,code]))
}

const pool=new WorkerPool()
test.after(()=>pool.close())
const scenario=(files,verify)=>fixture(files,async(root,put)=>{
  const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
  const scan=async(files,options={})=>{
    put(files)
    const change=await ask('sync',options)
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const writes=name=>facts.uncertainties.filter(u=>u.enclosing===name &&
      u.reason.code==='VALUE_WRITE' && u.evidence.flow.operand?.object==='path')
      .sort((a,b)=>a.evidence.argumentSite.column-b.evidence.argumentSite.column)
    return {change,writes}
  }
  const bind=u=>ask('uncertainty resolve',{id:u.id,kind:'write',binding:u.evidence.flow.targets[0],
    rationale:'Reviewed the transfer at this operand.'})
  await verify({ask,scan,bind})
})

test('Replacing a path withdraws prior type evidence on both endpoints, reading the value keeps it',async()=>{
  const clean=sources(false)
  await scenario(clean,async({scan,bind})=>{
    const initial=await scan({})
    const ids=[]
    for(const file of Object.keys(clean)){
      const rows=initial.writes(file+'#Run')
      assert.equal(rows.length,file.endsWith('.cs')?1:2,file)
      for(const u of rows){
        const flow=u.evidence.flow
        const binding=file+(flow.operand.role==='destination'?'#backup':'#root')+'::directory'
        assert.deepEqual(flow.targets,[binding],file)
        await bind(u)
        ids.push(u.id)
      }
    }
    const replaced=await scan(sources(true))
    for(const file of Object.keys(clean)){
      const rows=replaced.writes(file+'#Run')
      assert.equal(rows.length,file.endsWith('.cs')?1:2,file)
      for(const u of rows){
        const flow=u.evidence.flow
        assert(!flow.pathUses,file)
        assert(!flow.targets.some(id=>id.endsWith('::directory')),file)
        if (['.go','.java','.cs'].some(ext=>file.endsWith(ext))) {
          const changed=flow.operand.role!=='destination'
          assert.equal(!!flow.unboundInputs,changed,file)
          if (changed) await assert.rejects(bind(u),{code:'INVALID_RESOLUTION'})
        }
        assert.notEqual(u.status,'resolved',file)
      }
      if(file.endsWith('.java') || file.endsWith('.go')){
        const control=replaced.writes(file+'#Control')
        assert.equal(control.length,2)
        for(const u of control) assert.equal(u.evidence.flow.resourceKind,'directory')
      }
    }
    const restored=await scan(clean)
    assert.equal(restored.change.factsSha,initial.change.factsSha)
    for(const file of Object.keys(clean)) for(const u of restored.writes(file+'#Run')){
      assert(ids.includes(u.id))
      assert.notEqual(u.status,'resolved')
    }
  })
})

test('A remote path replacement invalidates both reviews and leaves only its own operand unbound',async()=>{
  const entry='src/entry.go',helper='src/helper.go'
  const files={
    [entry]:`package routes
import "os"
var root="dir"
var backup="old"
func Run(next string){os.ReadDir(root);Forward(next);os.Rename(root,backup)}
func Safe(){os.ReadDir(root);os.Rename(root,backup)}`,
    [helper]:`package routes
func Forward(next string){Swap(next)}
func Swap(next string){if next==""{Forward("fallback");return};_=next}`
  }
  await scenario(files,async({scan,bind,ask})=>{
    const initial=await scan({}),before=initial.writes(entry+'#Run')
    assert.equal(before.length,2)
    for (const u of before) {
      assert.equal(u.evidence.flow.resourceKind,'directory')
      await bind(u)
    }
    const after=await scan({[helper]:files[helper].replace('_=next','root=next')})
    assert.deepEqual(after.change.stale.sort(),before.map(u=>u.id).sort())
    const [source,destination]=after.writes(entry+'#Run')
    assert.equal(source.evidence.flow.unboundInputs,true)
    assert(!source.evidence.flow.pathUses)
    assert(!destination.evidence.flow.unboundInputs)
    assert(!destination.evidence.flow.pathUses)
    for (const u of after.writes(entry+'#Safe')) assert.equal(u.evidence.flow.resourceKind,'directory')
    await assert.rejects(bind(source),{code:'INVALID_RESOLUTION'})
    await bind(destination)
    // The direct assignment to the variable is independent of the path write.
    const expected=[entry+'#root',...destination.evidence.flow.targets].sort()
    const confirm=async()=>(await ask('effects',{start:entry+'#Run',kind:'write',view:'confirmed'}))
      .items.map(i=>i.binding).sort()
    assert.deepEqual(await confirm(),expected)
    const full=await scan({},{full:true})
    assert.equal(full.change.factsSha,after.change.factsSha)
    assert.deepEqual(await confirm(),expected)
    const restored=await scan({[helper]:files[helper]})
    assert.equal(restored.change.factsSha,initial.change.factsSha)
    assert.deepEqual(await confirm(),[])
  })
})
