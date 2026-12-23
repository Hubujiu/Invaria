import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const node=`import fs from 'node:fs'
const root='box',backup='backup'
export function Inspect(){fs.readdirSync(root)}
export function Erase(){fs.rmSync(root)}
export function Other(){fs.rmSync(backup)}
export function Move(){fs.renameSync(backup,root)}`
const probes={
  js:node,ts:node,
  go:`package ports
import "os"
var root="box"
var backup="backup"
func Inspect(){os.ReadDir(root)}
func Erase(){os.Remove(root)}
func Other(){os.Remove(backup)}
func Move(){os.Rename(backup,root)}`,
  java:`import java.nio.file.*;
class Port {
static Path root=Path.of("box"), backup=Path.of("backup");
static void Inspect()throws Exception{Files.list(root);}
static void Erase()throws Exception{Files.delete(root);}
static void Other()throws Exception{Files.delete(backup);}
static void Move()throws Exception{Files.move(backup,root);}
}`,
  cs:`using System.IO;
class Port {
 static string root="box", backup="backup";
 public static void Inspect(){Directory.GetFiles(root);}
 public static void Erase(){File.SetAttributes(root,FileAttributes.Hidden);}
 public static void Other(){File.SetAttributes(backup,FileAttributes.Hidden);}
}`,
  py:`import os
root="box"
backup="backup"
def Inspect(): os.listdir(root)
def Erase(): os.rename(root,"d")
def Other(): os.rename(backup,"a")
def Move(): os.rename(backup,root)`
}
const rationale='Reviewed this particular resource and argument.'
const invalid={code:'INVALID_RESOLUTION'}
const writes=(snapshot,id)=>snapshot.uncertainties.filter(u=>u.enclosing===id && u.reason.code==='VALUE_WRITE')
function run(files,body) {
  return fixture(files,async(root,put)=>{
    const ask=(op,args={},actor='human')=>pool.run(()=>bus.dispatch(op,args,{root,actor}))
    const sync=async(changes)=>{
      if (changes) put(changes)
      const r=await ask('sync',changes?{}:{initFromRepo:!!files['invaria.json']})
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      if (changes) assert.equal(r.factsSha,(await ask('sync',{full:true})).factsSha)
      return {...r,facts}
    }
    const bind=(u,binding,actor)=>ask('uncertainty resolve',{id:u.id,kind:'write',binding,rationale},actor)
    await body({ask,sync,bind,...await sync()})
  })
}

for (const [ext,code] of Object.entries(probes)) {
  const file='src/Port.'+ext, id=name=>file+'#'+name
  const tree=id('root::directory')
  const policy={modules:{core:'src'},entities:{
    tree:{binding:tree,bindingMode:'location',owner:'core',public:['Inspect']}}}
  test('another scope using the same path can require review but cannot supply its type in '+ext,()=>
    run({[file]:code,'invaria.json':policy},async({ask,facts,bind})=>{
      const [u]=writes(facts,id('Erase'))
      const {flow}=u.evidence
      assert.deepEqual(flow.pathReview,[tree])
      assert(!flow.targets.includes(tree))
      assert(!flow.pathUses)
      assert(!writes(facts,id('Other')).some(s=>s.evidence.flow.pathReview))
      const {model}=await ask('model')
      const pending=model.uncertainties.find(s=>s.id===u.id)
      assert.deepEqual(pending.entities,['tree'])
      assert.equal(pending.action,'block')
      assert.equal(model.verdict,'blocked')
      assert(!(await ask('effects',{view:'possible',start:id('Erase')})).items.some(e=>e.binding===tree))
      const boundaries=await ask('effects',{view:'frontiers',start:id('Erase')})
      assert.deepEqual(boundaries.items.find(e=>e.id===u.id).pathReview,[tree])
      const {context}=(await ask('bindings context',{ids:[u.id]})).items[0]
      assert.deepEqual(context.issue.evidence.flow.pathReview,[tree])
      assert(context.symbols.some(s=>s.id===tree))
      for(const binding of [...flow.targets,tree]) {
        await assert.rejects(bind(u,binding,'ai'),{code:'HUMAN_REQUIRED'})
        await assert.rejects(bind(u,binding),invalid)
      }
      if (ext==='cs') return
      const move=writes(facts,id('Move'))
      const at=role=>move.find(u=>u.evidence.flow.operand.role===role).evidence.flow
      assert(!at('source').pathReview)
      assert.deepEqual(at('destination').pathReview,[tree])
    }))
}

test('only the affected declaration loses approval when an independent path use appears or disappears',()=>{
  const file='src/Port.ts',other='src/review.ts',id=name=>file+'#'+name
  const base=node.replace('const root','export const root').replace('fs.readdirSync(root)','return')
  const inspect="import fs from 'node:fs'; import {root} from './Port'; export function review() {fs.readdirSync(root)}"
  return run({[file]:base},async({facts,ask,sync,bind})=>{
    const [a,b]=['Erase','Other'].map(name=>writes(facts,id(name))[0])
    for (const u of [a,b]) await bind(u,u.evidence.flow.targets[0])
    const changed=await sync({[other]:inspect})
    assert.deepEqual(changed.stale,[a.id])
    assert.deepEqual(writes(changed.facts,id('Erase'))[0].evidence.flow.pathReview,[id('root::directory')])
    const restored=await sync({[other]:null})
    assert(!writes(restored.facts,id('Erase'))[0].evidence.flow.pathReview)
    const status=async u=>(await ask('uncertainty inspect',{id:u.id})).uncertainty.status
    assert.equal(await status(a),'stale')
    assert.equal(await status(b),'resolved')
  })
})

test('two untyped arguments to a shared operation cannot be reviewed as one unrelated resource',()=>{
  const file='src/main.py', helper='src/helper.py'
  return run({[file]:`import os
from helper import move
a='one'
b='two'
other='elsewhere'
def left(): move(a)
def right(): move(b)
def read(): os.listdir(other)`,
    [helper]:"import os\ndef move(item): os.rename(item,'old')"},async({facts,bind})=>{
    const [from,to]=writes(facts,helper+'#move')
    const flow=from.evidence.flow
    assert.deepEqual(flow.targets,[])
    assert.deepEqual(flow.inputGaps.map(g=>g.from).sort(),[file+'#left',file+'#right'])
    assert.equal(flow.unboundInputs,true)
    assert(!flow.pathReview)
    await assert.rejects(bind(from,file+'#other::directory'),invalid)
    assert(!to.evidence.flow.unboundInputs)
  })
})
