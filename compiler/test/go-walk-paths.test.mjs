import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const file='src/trees/walk.go'
const id=name=>file+'#'+name
const closure=name=>id(name+'.<lambda>@1')
const header=`package trees
import "os"
import item "io/fs"
import path "path/filepath"
type Trees struct { first, second, label string }
`
const pool=new WorkerPool()
test.after(()=>pool.close())
const walk=(source,check)=>fixture({[file]:header+source},async(root,put)=>{
  const run=(op,args={},actor='human')=>pool.run(()=>bus.dispatch(op,args,{root,actor}))
  const scan=async(code=source,full=false,extra={})=>{
    put({[file]:header+code,...extra})
    const result=await run('sync',{full})
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    return {facts,...result}
  }
  const effects=(fn,kind='write',view='possible')=>run('effects',{start:id(fn),kind,view})
  const expect=async(fn,targets)=>{
    const confirmed=await effects(fn,'write','confirmed')
    assert.equal(confirmed.staticTruth,'unknown',fn)
    assert(!confirmed.complete)
    assert.deepEqual(confirmed.items,[],fn)
    const result=await effects(fn)
    assert.deepEqual(result.items.map(i=>i.binding).sort(),targets.map(id).sort(),fn)
    assert(result.items.every(i=>i.path[0].provenance==='candidate' && i.path[0].to===closure(fn)))
  }
  return check(await scan(),{effects,expect,run,scan})
})
const visitor=(facts,name)=>facts.uncertainties.find(u=>u.enclosing===id(name)&&
  u.evidence.candidates.some(c=>c.symbolId===closure(name)))
const actions=(facts,name)=>facts.uncertainties.filter(u=>u.enclosing===closure(name) && u.reason.code==='VALUE_WRITE')
const variants=`func(t *Trees) Cleanup(){
  path.WalkDir(t.first, func(p string,d item.DirEntry,err error)error{
    if err!=nil || d.IsDir(){return err}
    return os.Remove(p)
  })
}
func(t *Trees) Next(){
  path.WalkDir(path.Join(t.first,"part"),func(p string,d os.DirEntry,err error)error{
    return os.Remove(path.Join(p,"item"))
  })
}
func(t *Trees) Move(){
  path.Walk(t.first,func(p string,d os.FileInfo,err error)error{ return os.Rename(p,t.second) })
}
func(t *Trees) Receive(){
  path.Walk(t.second,func(p string,d item.FileInfo,err error)error{ return os.Rename(t.first,p) })
}
func(t *Trees) Nested(){
  path.WalkDir(t.first,func(p string, d os.DirEntry,err error)error{
    {p:=t.second; os.Remove(p)}
    return os.Remove(p)
  })
}
func(t *Trees) Adjacent(){
  path.WalkDir(t.first,func(p string, _ item.DirEntry,_ error)error{return os.Remove(t.second)})
}
`
test('Go walks preserve a declared directory only on the visited name or a literal child',()=>walk(variants,
  async({facts},{expect,effects})=>{
    const first='Trees.first::directory',second='Trees.second::directory'
    for(const name of ['Cleanup','Next','Move','Receive','Nested','Adjacent']){
      const call=visitor(facts,name)
      assert.equal(call.layer,'language')
      assert.equal(call.evidence.candidateSetClosed,false)
      assert(!facts.calls.some(c=>c.to===closure(name)))
      assert(!facts.accesses.some(a=>a.binding.includes('::')))
      assert(facts.uncertainties.some(u=>u.enclosing===id(name) && u.kind==='unmodeled-boundary'))
    }
    await expect('Cleanup',[first])
    await expect('Next',[first])
    await expect('Move',[first,'Trees.second::file'])
    await expect('Receive',[second,'Trees.first::file'])
    await expect('Nested',[first,'Trees.second::file'])
    await expect('Adjacent',['Trees.second::file'])
    assert.deepEqual((await effects('Cleanup','read')).items.map(i=>i.binding),[id(first)])
    const [origin,destination]=actions(facts,'Move')
    assert.notEqual(origin.evidence.argumentSite.column,destination.evidence.argumentSite.column)
    assert.deepEqual(origin.evidence.flow.steps.map(s=>[s.from,s.to,s.kind,s.index,s.declared]),
      [[id('Move'),closure('Move'),'argument',0,true]])
    assert.deepEqual(destination.evidence.flow.steps,[])
  }))

test('Go walker arguments cannot escape through parent selection, links, rebinding or unknown helpers',()=>
  walk(`func consume(p string) { os.Remove(path.Dir(p)) }
func(t *Trees) Parent(){path.WalkDir(t.first,func(p string,d item.DirEntry,e error)error{return os.Remove(path.Dir(p))})}
func(t *Trees) Escape(){path.WalkDir(t.first,func(p string,d item.DirEntry,e error)error{return os.Remove(path.Join(p,"..","else"))})}
func(t *Trees) Computed(){path.WalkDir(t.first,func(p string,d item.DirEntry,e error)error{return os.Remove(path.Join(p,t.label))})}
func(t *Trees) Link(){path.WalkDir(t.first,func(p string,d item.DirEntry,e error)error{p,_=path.EvalSymlinks(p);return os.Remove(p)})}
func(t *Trees) Redirect(){path.WalkDir(t.first,func(p string,d item.DirEntry,e error)error{p=t.second;return os.Remove(p)})}
func(t *Trees) Relay(){path.WalkDir(t.first,func(p string,d item.DirEntry,e error)error{consume(p);return nil})}
func(t *Trees) Ignore(){path.WalkDir(t.first,func(p string,d item.DirEntry,e error)error{return nil})}
`,async({facts},{expect})=>{
    for(const name of ['Parent','Escape','Computed','Link','Relay','Ignore']){
      assert(visitor(facts,name))
      await expect(name,[])
    }
    await expect('Redirect',['Trees.second::file'])
  }))

test('Go walkers require the actual standard function, matching visitor type and a bound root',()=>
  walk(`
type mock interface{ WalkDir(string,item.WalkDirFunc)error }
func(t *Trees) Shadow(path mock){path.WalkDir(t.first,func(p string,d item.DirEntry,e error)error{return os.Remove(p)})}
func(t *Trees) Wrong(){path.WalkDir(t.first,func(p string,d item.FileInfo,e error)error{return os.Remove(p)})}
func(t *Trees) Late(){go path.WalkDir(t.first,func(p string,d item.DirEntry,e error)error{return os.Remove(p)})}
func(t *Trees) Deferred(){defer path.WalkDir(t.first,func(p string,d item.DirEntry,e error)error{return os.Remove(p)})}
func(t *Trees) NotRoot(){path.WalkDir(path.Join(t.first,".."),func(p string,d item.DirEntry,e error)error{return os.Remove(p)})}
func(t *Trees) Dynamic(){path.WalkDir(path.Join(t.first,t.label),func(p string,d item.DirEntry,e error)error{return os.Remove(p)})}
func(t *Trees) Holder(fn item.WalkDirFunc){path.WalkDir(t.first,fn)}
`,async({facts},{expect})=>{
    for(const name of ['Shadow','Wrong','Late','Deferred','NotRoot','Dynamic','Holder']){
      assert.equal(visitor(facts,name),undefined)
      await expect(name,[])
    }
  }))

test('Go walker approvals expire when only the supplying root changes and stay stale after restoration',()=>
  walk(variants,async(initial,{run,scan,effects})=>{
    const [site]=actions(initial.facts,'Cleanup')
    const decision={id:site.id,binding:id('Trees.first::directory'),kind:'write',rationale:'Review the supplied visitor input.'}
    await assert.rejects(run('uncertainty resolve',decision,'ai'),{code:'HUMAN_REQUIRED'})
    await assert.rejects(run('uncertainty resolve',{...decision,binding:id('Trees.first::file')}),{code:'INVALID_RESOLUTION'})
    await run('uncertainty resolve',decision)
    assert.deepEqual((await effects('Cleanup','write','confirmed')).items,[])
    const local=()=>run('effects',{start:closure('Cleanup'),kind:'write',view:'confirmed'})
    assert.deepEqual((await local()).items.map(i=>[i.binding,i.assumptions]),[[decision.binding,[site.id]]])
    const changed=variants.replace('WalkDir(t.first,','WalkDir(t.second,')
    const after=await scan(changed)
    assert.deepEqual(after.stale,[site.id])
    assert.deepEqual(actions(after.facts,'Cleanup')[0].evidence.flow.targets,[id('Trees.second::directory')])
    assert.equal(after.factsSha,(await scan(changed,true)).factsSha)
    assert.equal((await local()).total,0)
    assert.equal((await scan()).factsSha,initial.factsSha)
    assert.equal((await local()).total,0)
    assert.equal((await run('projection')).projection.uncertainties.find(u=>u.id===site.id).status,'stale')
  }))

test('A reassigned Go walker alias loses its callback and directory input across package files',()=>{
  const source=`var visit=path.WalkDir
func(t *Trees) Files(){visit(t.first,func(p string,d item.DirEntry,e error)error{return os.Remove(p)})}
func(t *Trees) Other(){path.WalkDir(t.second,func(p string,d item.DirEntry,e error)error{return os.Remove(p)})}
`
  const patch='src/trees/alias.go'
  return walk(source,async(initial,{run,scan,expect})=>{
    const [site]=actions(initial.facts,'Files')
    assert.deepEqual(site.evidence.flow.targets,[id('Trees.first::directory')])
    await run('uncertainty dismiss',{id:site.id,rationale:'Only the original callback input was reviewed.'})
    const changed=await scan(source,false,{[patch]:`package trees
import "io/fs"
func change(other func(string,fs.WalkDirFunc)error){visit=other}
`})
    assert.equal(visitor(changed.facts,'Files'),undefined)
    assert.deepEqual(actions(changed.facts,'Files')[0].evidence.flow.targets,[])
    assert.deepEqual(changed.stale,[site.id])
    await expect('Files',[])
    await expect('Other',['Trees.second::directory'])
    assert.equal(changed.factsSha,(await scan(source,true)).factsSha)
    assert.equal((await scan(source,false,{[patch]:null})).factsSha,initial.factsSha)
    await expect('Files',['Trees.first::directory'])
    assert.equal((await run('projection')).projection.uncertainties.find(u=>u.id===site.id).status,'stale')
  })
})
