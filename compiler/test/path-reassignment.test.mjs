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

test('Replacing a path withdraws prior type evidence on both endpoints, reading the value keeps it',async()=>{
  const pool=new WorkerPool(),clean=sources(false)
  try {
    await fixture(clean,async(root,put)=>{
      const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
      const scan=async(files,options={})=>{
        put(files)
        const change=await ask('sync',options)
        const {facts}=await ask('facts')
        assert.deepEqual(facts.parseErrors,[])
        const writes=name=>facts.uncertainties.filter(u=>u.enclosing===name && u.reason.code==='VALUE_WRITE' &&
          u.evidence.flow.operand?.object==='path')
        return {change,writes}
      }
      const initial=await scan({})
      const rationale='Verified the directory at this path operation.'
      const ids=[]
      for(const file of Object.keys(clean)){
        const rows=initial.writes(file+'#Run')
        assert.equal(rows.length,file.endsWith('.cs')?1:2,file)
        for(const u of rows){
          const flow=u.evidence.flow
          const binding=file+(flow.operand.role==='destination'?'#backup':'#root')+'::directory'
          assert.deepEqual(flow.targets,[binding],file)
          await ask('uncertainty resolve',{id:u.id,kind:'write',binding,rationale})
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
  } finally {pool.close()}
})
