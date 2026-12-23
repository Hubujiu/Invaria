import assert from 'node:assert/strict'
import test from 'node:test'
import {WorkerPool} from '../plugins/worker.mjs'
import {bus} from '../commands/index.mjs'
import {effects} from '../model/navigation.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const review='Inspect the root selected by this invocation.'
const cases={
  js:`import {copyFileSync} from 'node:fs'
import {join} from 'node:path'
const left = 'prev', right = 'curr'
function child(root){ return join(root,'part') }
export function through(){copyFileSync(child(left),child(right))}
export function inner(x,y){copyFileSync(child(x),child(y))}
export function via(){inner(left,right)}
export function swapped(){inner(right,left)}`,
  py:`from shutil import copyfile
from os.path import join
left = 'prev'
right = 'curr'
def child(root): return join(root,'part')
def through(): copyfile(child(left),child(right))
def inner(x,y): copyfile(child(x),child(y))
def via(): inner(left,right)
def swapped(): inner(right,left)`,
  cs:`using System.IO;
class Port {
 static string left="prev",right="curr";
 static string child(string root)=>Path.Combine(root,"part");
 static void through(){File.Copy(child(left),child(right));}
 static void inner(string x,string y){File.Copy(child(x),child(y));}
 static void via(){inner(left,right);}
 static void swapped(){inner(right,left);}
}`,
  java:`import java.nio.file.Path;
import java.nio.file.Files;
class Port {
 static Path left=Path.of("prev"),right=Path.of("curr");
 static Path child(Path root){return root.resolve("part");}
 static void through() throws Exception {Files.copy(child(left),child(right));}
 static void inner(Path x,Path y) throws Exception {Files.copy(child(x),child(y));}
 static void via() throws Exception {inner(left,right);}
 static void swapped() throws Exception {inner(right,left);}
}`,
  go:`package sample
import "os"
import "path/filepath"
var left="prev"
var right="curr"
func child(root string)string{return filepath.Join(root,"part")}
func through(){os.Rename(child(left),child(right))}
func inner(x,y string){os.Rename(child(x),child(y))}
func via(){inner(left,right)}
func swapped(){inner(right,left)}`
}
cases.ts=cases.js.replace('child(root)','child(root:string)').replace('inner(x,y)','inner(x:string,y:string)')

function scenario(ext,code,body) {
  const file='src/Port.'+ext, id=name=>file+'#'+name
  return ()=>fixture({[file]:code},async(root,put)=>{
    const ask=(name,args={},actor='human')=>pool.run(()=>bus.dispatch(name,args,{root,actor}))
    const read=async(next)=>{
      if (next) put({[file]:next})
      const change=await ask('sync')
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      const pick=name=>facts.uncertainties.filter(u=>u.enclosing===id(name) && u.evidence.flow?.resourceKind)
        .sort((a,b)=>a.evidence.argumentSite.column-b.evidence.argumentSite.column)
      return {change,facts,pick}
    }
    const decide=(u,targets,actor)=>ask('uncertainty resolve',{id:u.id,rationale:review,
      supplementalFacts:{accesses:targets.map(binding=>({binding,kind:u.subject.effectBound.slice(4),from:u.enclosing}))}},actor)
    const view=async(name,mode)=>{
      const q={start:id(name),view:mode}
      const {generationId,variant,...result}=await ask('effects',q)
      assert.deepEqual(result,effects((await ask('projection')).projection,q))
      return result.items.filter(i=>i.location).map(i=>i.kind+':'+i.binding).sort()
    }
    const initial=await read()
    await body({...initial,read,id,ask,view,decide,file})
  })
}

for (const [lang,code] of Object.entries(cases))
  test(lang+' keeps the actual supplied to each root factory separate before and after review',scenario(lang,code,
    async({ask,pick,view,decide,id,facts})=>{
      const dirs=['left','right'].map(n=>id(n+'::directory'))
      const source=lang==='go'?'write':'read' // rename mutates both names
      const expected=flip=>[source+':'+dirs[+flip],'write:'+dirs[+!flip]].sort()
      const direct=pick('through'), forwarded=pick('inner')
      assert.equal(direct.length,2)
      assert.equal(forwarded.length,2)
      for (const [i,u] of direct.entries()) {
        const flow=u.evidence.flow
        assert.deepEqual(flow.targets,[dirs[i]])
        assert(!flow.unboundInputs)
        if (!['java','go'].includes(lang)) {
          const call=flow.steps.find(s=>s.viaResult && s.kind==='argument')
          assert.equal(call.column,u.evidence.argumentSite.column)
          assert.equal(call.to,id('child'))
          assert.equal(call.source,dirs[i].split('::')[0])
          await assert.rejects(decide(u,[dirs[1-i]]),{code:'INVALID_RESOLUTION'})
        }
        await assert.rejects(decide(u,[dirs[i]],'ai'),{code:'HUMAN_REQUIRED'})
      }
      for (const [i,u] of forwarded.entries()) {
        const flow=u.evidence.flow
        assert.deepEqual(flow.targets,dirs)
        assert.deepEqual(flow.parameter,{owner:id('inner'),index:i,resourceKind:'directory'})
        await assert.rejects(decide(u,[dirs[i]]),{code:'INVALID_RESOLUTION'})
      }
      for (const mode of ['possible','confirmed']) {
        if (mode==='confirmed') {
          for (const [i,u] of direct.entries()) await decide(u,[dirs[i]])
          for (const u of forwarded) await decide(u,dirs)
          assert.deepEqual((await ask('facts')).facts,facts)
          const before=(await ask('projection')).projection
          await ask('sync',{full:true})
          assert.deepEqual((await ask('projection')).projection,before)
        } else assert.deepEqual(await view('via','confirmed'),[])
        for (const name of ['through','via','swapped'])
          assert.deepEqual(await view(name,mode),expected(name==='swapped'),name)
      }
    }))

test('a contradictory or missing producer cannot authorize the other operand',async()=>{
  const {parse,manifest}=await import('../plugins/builtin/languages/ecmascript/index.mjs')
  const {normalize,sourceIndex,emptyFacts}=await import('../core/facts.mjs')
  const {bindValueFlow}=await import('../core/value-flow.mjs')
  const file='src/Port.js',files={[file]:cases.js},owner=file+'#through'
  const unit=parse({files,paths:[file],options:{},virtualStubs:{}}).byFile[file]
  const plugin={id:manifest.id,manifest}
  for (const change of ['different','missing','outside','duplicate']) {
    const raw=structuredClone(unit)
    const [read,write]=raw.syntax.flow.filter(s=>s.from===owner && s.operation)
    const call=raw.calls.find(e=>e.from===owner && e.column===write.operation.argumentSite.column)
    if (change==='different') write.producerSite=read.operation.argumentSite
    if (change==='missing') raw.calls=raw.calls.filter(e=>e!==call)
    if (change==='outside') write.operation.argumentSite.column++
    if (change==='duplicate') raw.calls.push({...call})
    const ir=normalize(plugin,raw,sourceIndex(files),new Map(raw.symbols.map(s=>[s.id,s])),'demo')
    const facts={...emptyFacts('demo'),symbols:ir.symbols,calls:ir.calls,anchors:ir.anchors,files:[{file,hash:'a'.repeat(64)}]}
    const observed=[]
    bindValueFlow(facts,new Map([[file,{ir,plugin:plugin.id}]]),()=>undefined,(row,_,flow)=>{
      if (row.from===owner) observed.push(flow)
    })
    assert.deepEqual(observed[0].targets,[file+'#left::directory'])
    assert(observed[1].unboundInputs,change)
    assert(observed[1].inputGaps.some(g=>g.kind==='result' && g.owner===file+'#child'))
    assert(!observed[1].steps.some(s=>s.viaResult))
  }
})

for (const [lang,pair] of Object.entries({
  js:'const a=child(x),b=child(y);copyFileSync(a,b)',
  ts:'const a=child(x),b=child(y);copyFileSync(a,b)',
  py:'a=child(x); b=child(y); copyfile(a,b)',
  cs:'var a=child(x);var b=child(y);File.Copy(a,b)'
})) {
  const code=cases[lang].replace(/(?:copyFileSync|copyfile|File\.Copy)\(child\(x\),child\(y\)\)/,pair)
  test(lang+' aliases retain the original call sites independently of their use',scenario(lang,code,
    async({pick,view,read,decide,id})=>{
      const [a,b]=pick('inner')
      const dirs=['left','right'].map(n=>id(n+'::directory'))
      for (const u of [a,b]) {
        const arg=u.evidence.flow.steps.find(s=>s.viaResult && s.kind==='argument')
        assert(arg.column<u.evidence.argumentSite.column)
        await decide(u,dirs)
      }
      const query=()=>view('via','confirmed')
      assert.deepEqual(await query(),['read:'+dirs[0],'write:'+dirs[1]])
      const moved=await read('\n'+code)
      assert.deepEqual(moved.change.stale,[])
      assert.deepEqual(await query(),['read:'+dirs[0],'write:'+dirs[1]])
      const edit=await read(code.replace('child(x)','child(y)').replace('a,b)','b,a)'))
      assert(edit.change.stale.includes(a.id))
      assert.deepEqual(await query(),[])
      assert.deepEqual((await read(code)).change.stale,[])
      assert.deepEqual(await query(),[])
    }))
}

for (const lang of ['ts','js','py','cs']) {
  const nested=cases[lang].replace('child(left),child(right)','child(child(left)),child(child(right))')
    .replace('child(x),child(y)','x,y')
    .replaceAll('inner(left,right)','inner(child(left),child(right))')
    .replaceAll('inner(right,left)','inner(child(right),child(left))')
  test(lang+' retains the selected call through nested factories and before formal binding',scenario(lang,nested,
    async({pick,id,view,decide})=>{
      const dirs=['left','right'].map(n=>id(n+'::directory'))
      const direct=pick('through'), inner=pick('inner')
      for (const [i,u] of direct.entries()) {
        assert.deepEqual(u.evidence.flow.targets,[dirs[i]])
        const calls=u.evidence.flow.steps.filter(s=>s.kind==='argument' && s.viaResult)
        assert.equal(calls.length,2)
        assert.notEqual(calls[0].column,calls[1].column)
      }
      for (const mode of ['possible','confirmed']) {
        if (mode==='confirmed') for (const [i,u] of inner.entries()) {
          assert.equal(u.evidence.flow.parameter.index,i)
          await assert.rejects(decide(u,[dirs[i]]),{code:'INVALID_RESOLUTION'})
          await decide(u,dirs)
        }
        assert.deepEqual(await view('via',mode),['read:'+dirs[0],'write:'+dirs[1]])
        assert.deepEqual(await view('swapped',mode),['read:'+dirs[1],'write:'+dirs[0]])
      }
    }))
}

for (const lang of ['js','ts','py','cs']) {
  const actual = lang==='py' ? '*x' : '...x'
  const code = cases[lang].replace('child(right)','child("anonymous")')
    .replace('child(x)',lang==='cs'?'child(x)':'child('+actual+')')
  test(lang+' anonymous factory arguments cannot borrow named roots from sibling calls',scenario(lang,code,
    async({pick,view,decide,id,read})=>{
      const [known,missing] = pick('through')
      const left = id('left::directory')
      assert.deepEqual(known.evidence.flow.targets,[left])
      const check = async u=>{
        const flow = u.evidence.flow
        assert.deepEqual(flow.targets,[])
        assert.equal(flow.resourceKind,'directory')
        assert.equal(flow.unboundInputs,true)
        assert.deepEqual(flow.inputGaps.map(g=>[g.kind,g.from,g.owner,g.index]),
          [['argument',u.enclosing,id('child'),0]])
        await assert.rejects(decide(u,[left]),{code:'INVALID_RESOLUTION'})
      }
      await check(missing)
      if (lang!=='cs') await check(pick('inner')[0])
      assert.deepEqual(await view('through','possible'),['read:'+left])
      assert.deepEqual(await view('through','confirmed'),[])
      const restored = await read(cases[lang])
      assert.deepEqual(restored.pick('through')[1].evidence.flow.targets,[id('right::directory')])
    }))
}

const relay = {
  js:`import fs from 'node:fs'
import path from 'node:path'
const root='named'
function child(value){return path.join(value,'item')}
function emit(location){fs.writeFileSync(location,'value')}
function forward(location){emit(location)}
export function anonymous(){forward(child('anonymous'))}
export function unrelated(){fs.readFileSync(child(root))}`,
  py:`from os.path import join
root='named'
def child(value): return join(value,'item')
def emit(location): open(location,'w')
def forward(location): emit(location)
def anonymous(): forward(child('anonymous'))
def unrelated(): open(child(root),'r')`
}
for (const [lang,code] of Object.entries(relay))
  test(lang+' does not transfer a sibling root through an anonymous result and a relay',scenario(lang,code,
    async({id,pick,view,decide,read})=>{
      const root=id('root::directory')
      const check=async u=>{
        assert(u.evidence.flow.inputGaps.some(g=>g.kind==='argument' && g.owner===id('child')))
        assert(u.evidence.flow.unboundInputs)
        await assert.rejects(decide(u,[root]),{code:'INVALID_RESOLUTION'})
        assert.deepEqual(await view('anonymous','possible'),[])
        assert.deepEqual(await view('anonymous','confirmed'),[])
        assert.deepEqual(await view('unrelated','possible'),['read:'+root])
      }
      const [missing]=pick('emit')
      assert.deepEqual(missing.evidence.flow.targets,[])
      assert.equal(missing.evidence.flow.resourceKind,'directory')
      await check(missing)
      const {pick:current}=await read(code+'\n'+(lang==='js' ?
        'export function known(){forward(child(root))}' : 'def known(): forward(child(root))'))
      const [mixed]=current('emit')
      assert.deepEqual(mixed.evidence.flow.targets,[root])
      await check(mixed)
      assert.deepEqual(await view('known','possible'),['write:'+root])
    }))
