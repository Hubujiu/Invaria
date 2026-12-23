import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {effects} from '../model/navigation.mjs'
import {fixture} from './helpers.mjs'

// One nominal directory, several ways of constructing the operand. Include
// an unknown suffix and a lexical escape, even when another call is known.
const cs=`using System.IO;
class Port{
 static string root="box";
 static void Ensure(string p){Directory.CreateDirectory(p);}
 public static void Direct(){Ensure(root);}
 public static void Nested(){Ensure(Path.Combine(root,"child"));}
 public static void Escape(){Ensure(Path.Combine(root,"../escape"));}
 public static void Reset(){Ensure(Path.Combine(root,"/elsewhere"));}
 public static void Variable(string leaf){Ensure(Path.Combine(root,leaf));}
}`
const go=`package routes
import "os"
import p "path/filepath"
var root="box"
func Ensure(path string){os.Mkdir(path,0700)}
func Direct(){Ensure(root)}
func Nested(){Ensure(p.Join(root,"child"))}
func Escape(){Ensure(p.Join(root,"../escape"))}
func Reset(){Ensure(p.Join(root,"/elsewhere"))}
func Variable(leaf string){Ensure(p.Join(root,leaf))}`
const java=`import java.nio.file.Path;
import java.nio.file.Files;
class Port {
 static final Path root=Path.of("box");
 static void Ensure(Path p) throws Exception {Files.createDirectory(p);}
 static void Direct() throws Exception {Ensure(root);}
 static void Nested() throws Exception {Ensure(root.resolve("child"));}
 static void Escape() throws Exception {Ensure(root.resolve("../escape"));}
 static void Reset() throws Exception {Ensure(root.resolve("/elsewhere"));}
 static void Variable(String leaf) throws Exception {Ensure(root.resolve(leaf));}
}`
const js=`import fs from 'node:fs'
import {join,resolve} from 'node:path'
const root='box'
function Ensure(p){fs.mkdirSync(p)}
export function Direct(){Ensure(root)}
export function Nested(){Ensure(join(root,'child'))}
export function Escape(){Ensure(join(root,'../escape'))}
export function Reset(){Ensure(resolve(root,'/elsewhere'))}
export function Variable(leaf){Ensure(join(root,leaf))}`
const py=`import os
from pathlib import Path
root=Path('box')
def Ensure(p): os.mkdir(p)
def Direct(): Ensure(root)
def Nested(): Ensure(root/'child')
def Escape(): Ensure(root/'../escape')
def Reset(): Ensure(root/'/elsewhere')
def Variable(leaf): Ensure(root/leaf)`
const files=Object.fromEntries(Object.entries({js,ts:js,py,go,java,cs}).map(([ext,code])=>['src/Port.'+ext,code]))

const clean=Object.fromEntries(Object.entries(files).map(([file,source])=>
  [file,source.split('\n').filter(line=>!line.includes('Escape(') && !line.includes('Reset(')).join('\n')]))
const rationale='Review all arguments supplied to the directory operation.'

test('each call site retains its own lexical root, including in confirmed and projected effects',()=>
  fixture(clean,async(root,put)=>{
    const run=(op,args={})=>bus.dispatch(op,args,{root})
    const sync=async(changes,options={})=>{
      if (changes) put(changes)
      const change=await run('sync',options)
      assert.deepEqual((await run('facts')).facts.parseErrors,[])
      return change
    }
    const first=await sync(), reviewed=[]
    const pick=async()=> (await run('model')).model.uncertainties.filter(u=>
      u.enclosing.endsWith('#Ensure') && u.reason.code==='VALUE_WRITE')
    const query=async(file,entry,view)=>{
      const q={start:file+'#'+entry,view,kind:'write',groupBy:'operation'}
      const {generationId,variant,...result}=await run('effects',q)
      assert.deepEqual(result,effects((await run('projection')).projection,q))
      return result.items.filter(i=>i.location)
    }
    const initial=await pick()
    assert.equal(initial.length,6)
    for (const u of initial) {
      const {file}=u.site, binding=file+'#root::directory', flow=u.evidence.flow
      const operand={object:'directory',action:file.endsWith('.cs')?'ancestors':'node'}
      assert.deepEqual(flow.operand,operand,file)
      assert.deepEqual(flow.paths.map(p=>p.relation).sort(),['child','derived','self'],file)
      assert.deepEqual(flow.targets,[binding])
      for(const view of ['possible','confirmed']) {
        if(view==='confirmed'){
          await run('uncertainty resolve',{id:u.id,kind:'write',binding,rationale})
          reviewed.push(u.id)
        }
        for(const [name,relation] of [['Direct','self'],['Nested','child'],['Variable','derived']]){
          const items=await query(file,name,view)
          assert.equal(items.length,1,file+' '+name+' '+view)
          const [item]=items, edge=item.path.at(-1)
          assert.deepEqual(item.operands,[{...operand,pathRelation:relation}],file+' '+name+' '+view)
          assert.deepEqual(edge.operand,operand)
          assert.deepEqual(edge.pathRelations,[relation])
          assert.deepEqual(edge.argumentSite,u.evidence.argumentSite)
          assert.equal(item.binding,binding)
          assert.equal(item.staticTruth,'unknown')
        }
      }
    }
    const changed=await sync(files)
    assert.deepEqual(changed.stale.sort(),reviewed.sort())
    for (const u of await pick()) {
      const {file}=u.site, flow=u.evidence.flow
      assert.equal(u.status,'stale')
      assert.equal(flow.unboundInputs,true)
      assert.deepEqual(flow.inputGaps.map(g=>g.kind),file.endsWith('.go')?['path']:['path','path'],file)
      assert.deepEqual(await query(file,'Escape','possible'),[])
      assert.deepEqual(await query(file,'Direct','confirmed'),[])
      // Go Join retains the prefix even for a leading slash in a later component.
      assert.equal((await query(file,'Reset','possible')).length,Number(file.endsWith('.go')))
      assert.equal((await query(file,'Direct','possible')).length,1)
      await assert.rejects(run('uncertainty resolve',{id:u.id,kind:'write',binding:flow.targets[0],rationale}),
        {code:'INVALID_RESOLUTION'})
    }
    const restored=await sync(clean)
    assert.equal(restored.factsSha,first.factsSha)
    assert((await pick()).every(u=>u.status==='stale'))
    assert.equal((await sync(null,{full:true})).factsSha,first.factsSha)
    for (const file of Object.keys(clean)) assert.deepEqual(await query(file,'Nested','confirmed'),[])
  }))
