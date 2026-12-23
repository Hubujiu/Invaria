import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture} from './helpers.mjs'
import {bus} from '../commands/index.mjs'
const go='src/ports/io.go',decl='src/ports/types.go',cs='src/Port.cs',client='src/run.ts'
const files={
 [go]:`package ports
import "os"
import "io"
import route "path/filepath"
import mock "example.org/os"
type Other *os.File
var input *os.File
var output Channel
var folder string
var fake *mock.File
var alternate Other
func Setup(){output,_=os.Create(route.Join(folder,"item"))}
func Save(){output.WriteString("data")}
func Copy(){io.Copy(output,input)}
func Probe(){output.ReadDir(-1)}
func Get()*os.File{return output}
func Release(){output.Close();output=nil}
func Skip(){fake.WriteString("x");alternate.WriteString("x")}
func Loose(output *os.File){output.WriteString("text")}`,
 [decl]:'package ports\nimport disk "os"\ntype Channel = *disk.File',
 [cs]:`using System.IO;
using Handle = System.IO.FileStream;
class Port {
 static Handle source, sink;
 static string path;
 int count;
 static void Setup(){sink=File.OpenWrite(path);}
 static void Copy(){source.CopyTo(sink);}
 static void Loose(FileStream sink){sink.WriteByte(1);}
 static void Close(){sink.Dispose(); sink=null;}
 static FileStream Get()=>sink;
}`,
 [client]:`import fs from 'node:fs'
export function save(input:string){fs.writeFileSync(input,'data')}`
}
const input=go+'#input',output=go+'#output',folder=go+'#folder::directory'
const source=cs+'#source',sink=cs+'#sink',count=cs+'#Port.count'
const rationale='The reviewed operation runs on these open handles.'
const check=verify=>fixture(files,async(root,put)=>{
  const run=(op,args={})=>bus.dispatch(op,args,{root})
  const scan=async(changes={})=>{
    put(changes)
    const sync=await run('sync')
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,sync}
  }
  const operations=(f,fn)=>f.uncertainties.filter(u=>u.enclosing===fn&&u.reason.code.startsWith('VALUE_'))
  const approve=(u,kind,...targets)=>run('uncertainty resolve',{id:u.id,rationale,supplementalFacts:{
    accesses:targets.map(binding=>({from:u.enclosing,kind,binding}))
  }})
  const writes=async start=>(await run('effects',{start,view:'confirmed',kind:'write'})).items.map(i=>i.binding).sort()
  return verify((await scan()).facts,{run,scan,operations,approve,writes})
})
const invalid={code:'INVALID_RESOLUTION'}

test('Static and package handles have file slots, while opening paths and directory listings retain their own identities',
  ()=>check(async(f,{run,operations,approve,writes})=>{
    const slot=id=>f.symbols.find(s=>s.id===id).slot
    for (const id of [input,output,source,sink]) assert.equal(slot(id).kind,'file')
    assert.equal(slot(count).kind,'value')
    for (const name of ['fake','alternate']) assert.equal(slot(go+'#'+name),undefined)
    assert.deepEqual(operations(f,go+'#Skip'),[])
    // Join evaluates the string operand by value. Neither the handle nor
    // the directory it names gets a static access from that evaluation.
    const carrier=go+'#folder'
    assert.equal(f.symbols.find(s=>s.id===carrier).kind,'state')
    assert.deepEqual(f.accesses.map(a=>[a.from,a.kind,a.binding,a.provenance,a.contract]),[
      [go+'#Setup','read',carrier,'static',{basis:'field',role:'receiver'}]
    ])
    const [arg]=f.accesses
    assert.equal(files[go].split('\n')[arg.line-1].slice(arg.column-1,arg.column+5),'folder')
    assert.deepEqual(await writes(go+'#Setup'),[])
    for(const binding of [folder,output]) {
      const r=await run('effects',{start:go+'#Setup',binding,view:'confirmed'})
      assert.equal(r.counts.static,0)
    }
    const targets=fn=>operations(f,fn).flatMap(u=>u.evidence.flow.targets).sort()
    assert.deepEqual(targets(cs+'#Setup'),[cs+'#path::file'])
    assert.deepEqual(targets(go+'#Setup'),[folder])
    assert.deepEqual(targets(go+'#Probe'),[folder,output+'::directory'])
    for(const fn of [cs+'#Close',cs+'#Get',go+'#Release',go+'#Get']) assert.deepEqual(targets(fn),[])
    for(const [file,from,to] of [[cs,source,sink],[go,input,output]]) {
      const copy=operations(f,file+'#Copy')
      const [read,write]=[from,to].map(id=>copy.find(u=>u.evidence.flow.targets.includes(id)))
      assert.deepEqual([read.subject.effectBound,write.subject.effectBound],['may-read','may-write'])
      assert.notEqual(read.evidence.argumentSite.column,write.evidence.argumentSite.column)
      for(const [u,kind,target] of [[read,'read',from],[write,'write',to]]) {
        await assert.rejects(approve(u,kind,count),invalid)
        await assert.rejects(approve(u,kind,target,count),invalid)
        await assert.rejects(approve(u,kind,target,folder),invalid)
      }
      const [loose]=operations(f,file+'#Loose')
      assert.deepEqual(loose.evidence.flow.targets,[])
      assert.equal(loose.evidence.flow.resourceKind,'file')
      await assert.rejects(approve(loose,'write',count),invalid)
      await approve(write,'write',to)
      assert.deepEqual(await writes(write.enclosing),[to])
      assert.equal((await run('uncertainty inspect',{id:read.id})).uncertainty.status,'pending')
    }
    const [external]=operations(f,client+'#save')
    await approve(external,'write',output,sink)
    assert.deepEqual(await writes(external.enclosing),[sink,output].sort())
    const {model}=await run('model'),{projection}=await run('projection')
    assert.deepEqual(model.accesses,projection.accesses)
    assert.deepEqual((await run('facts')).facts,f)
  }))

test('A package handle replacement withdraws its opening path and expires both reviews without writing a file',
  ()=>check(async(f,{run,scan,operations,approve,writes})=>{
    const start=go+'#Save'
    const updates=operations(f,start)
    assert.deepEqual(updates.flatMap(u=>u.evidence.flow.targets).sort(),[folder,output])
    for (const u of updates) {
      const [target]=u.evidence.flow.targets
      await assert.rejects(approve(u,'write',target===folder?output:folder),invalid)
      await approve(u,'write',target)
    }
    assert.deepEqual(await writes(start),[folder,output])
    const replacement='src/ports/reset.go'
    const changed=await scan({[replacement]:'package ports\nfunc Replace(next Channel){output=next}'})
    assert.deepEqual(operations(changed.facts,start).flatMap(u=>u.evidence.flow.targets),[output])
    assert.deepEqual(await writes(replacement+'#Replace'),[])
    assert.deepEqual(await writes(start),[])
    assert.deepEqual([...changed.sync.stale,...changed.sync.archived].sort(),updates.map(u=>u.id).sort())
    assert.equal((await run('sync',{full:true})).factsSha,changed.sync.factsSha)
    const restored=await scan({[replacement]:null})
    assert.deepEqual(restored.facts,f)
    assert.deepEqual(await writes(start),[])
  }))
