import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const lib='src/archive/paths.go',app='src/archive/store.go'
const helpers=`package archive
import p "path/filepath"
func child(base string) string{return p.Join(base,"item")}
func named(base string)(out string){out=p.Join(base,"copy");return}
func relay(base string) string{return child(base)}
func local(base string) string{item:=p.Join(base,"log");return item}`
const store=`package archive
import "os"
import p "path/filepath"
var first="bucket"
var second="queue"
var other="bucket"
func save(path string){os.WriteFile(path,nil,0600)}
func forward(input string){save(p.Join(child(input),"nested"))}
func hop(arg string){forward(arg)}
func In(){hop(first)}
func Side(){hop(second)}
func Decoy(){os.ReadFile(child(other));os.ReadFile(named(other));os.ReadFile(relay(other));os.ReadFile(local(other))}
func copyTo(path string){os.WriteFile(path,nil,0600)}
func Named(){value:=named(first);copyTo(value)}
func Wrapped(){copyTo(relay(first))}
func Local(){copyTo(local(first))}`
const unsafe=`package archive
import "os"
import p "path/filepath"
var first="bucket"
func conditional(v string,k bool)string{if k{return p.Join(v,"part")};return os.Getenv("OTHER")}
func bare(v string,k bool)(out string){if k{out=p.Join(v,"part")};return}
func late(v string)(out string){defer func(){out=os.Getenv("OTHER")}();out=p.Join(v,"part");return}
type Box struct{}
func(b *Box) method(v string)string{return p.Join(v,"part")}
func mutate(v *string){*v=os.Getenv("OTHER")}
func fromBranch(path string){os.Remove(path)}
func fromBare(path string){os.Remove(path)}
func fromLate(path string){os.Remove(path)}
func fromMethod(path string){os.Remove(path)}
func fromPointer(path string){os.Remove(path)}
func(b *Box) Run(k bool){
 fromBranch(conditional(first,k))
 fromBare(bare(first,k))
 fromLate(late(first))
 fromMethod(b.method(first))
 path:=child(first)
 mutate(&path)
 fromPointer(path)
}`
const first=app+'#first::directory',second=app+'#second::directory',other=app+'#other::directory'
const check=(client,verify)=>()=>fixture({[lib]:helpers,[app]:client},async(root,put)=>{
  const ask=(op,args={})=>pool.run(()=>bus.dispatch(op,args,{root}))
  const scan=async(code=helpers,full=false)=>{
    put({[lib]:code})
    const sync=await ask('sync',{full}),{facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    const issue=name=>facts.uncertainties.find(u=>u.enclosing===app+'#'+name&&u.reason.code==='VALUE_WRITE')
    return {sync,issue}
  }
  const writes=async(fn,view='possible')=>(await ask('effects',{start:app+'#'+fn,kind:'write',view}))
    .items.filter(i=>i.location).map(i=>i.binding)
  const approve=(u,...bindings)=>ask('uncertainty resolve',{id:u.id,rationale:'Reviewed all observed paths.',
    supplementalFacts:{accesses:bindings.map(binding=>({from:u.enclosing,binding,kind:'write'}))}})
  return verify({...await scan(),scan,ask,writes,approve})
})

test('A forwarded Go path uses this producer call and stays open until each actual directory is reviewed',
  check(store,async({issue,scan,ask,writes,approve})=>{
    const save=issue('save'),copy=issue('copyTo')
    for (const u of [save,copy]) {
      assert(u.evidence.flow.steps.some(s=>s.viaResult && s.kind==='argument'))
      assert(!u.evidence.flow.steps.some(s=>s.from===app+'#Decoy'))
      assert.equal(u.evidence.flow.unboundInputs,undefined)
    }
    assert.deepEqual(save.evidence.flow.targets,[first,second])
    assert.deepEqual(copy.evidence.flow.targets,[first])
    for (const [entry,binding] of [['In',first],['Side',second],['Named',first],['Wrapped',first],['Local',first]]) {
      assert.deepEqual(await writes(entry),[binding],entry)
      assert.deepEqual(await writes(entry,'confirmed'),[],entry)
    }
    for (const wrong of [[first],[first,second,other]])
      await assert.rejects(approve(save,...wrong),{code:'INVALID_RESOLUTION'})
    await approve(save,first,second)
    await approve(copy,first)
    assert.deepEqual(await writes('In','confirmed'),[first])
    assert.deepEqual(await writes('Side','confirmed'),[second])
    assert.deepEqual(await writes('Wrapped','confirmed'),[first])
    assert.deepEqual(await writes('Decoy','confirmed'),[])
    assert.deepEqual((await scan('\n'+helpers)).sync.stale,[])
    const change=helpers.replace('"item"','"changed"')
    const updated=await scan(change)
    assert.deepEqual(updated.sync.stale.sort(),[save.id,copy.id].sort())
    assert.deepEqual((await scan(change,true)).sync.factsSha,updated.sync.factsSha)
    await scan()
    assert.equal((await ask('uncertainty inspect',{id:save.id})).uncertainty.status,'stale')
    assert.deepEqual(await writes('In','confirmed'),[])
  }))

test('Unknown Go returns, escaped aliases and unproved receiver calls cannot complete a path review',
  check(unsafe,async({issue,approve,writes})=>{
    for (const name of ['fromBranch','fromBare','fromLate','fromMethod']) {
      const u=issue(name),flow=u.evidence.flow
      assert.deepEqual(flow.targets,[first],name)
      assert.equal(flow.unboundInputs,true,name)
      assert(flow.inputGaps.some(gap=>gap.kind==='result'),name)
      await assert.rejects(approve(u,first),{code:'INVALID_RESOLUTION'})
    }
    const escaped=issue('fromPointer')
    assert.deepEqual(escaped.evidence.flow.targets,[])
    assert.deepEqual(await writes('fromPointer'),[])
    assert.deepEqual(await writes('Run','confirmed'),[])
  }))
