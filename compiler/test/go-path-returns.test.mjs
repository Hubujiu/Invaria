import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const app='src/archive/app.go',lib='src/archive/paths.go'
const provider=`package archive
import "os"
import p "path/filepath"
type Catalog struct { name,other string; stream *os.File }
func(c *Catalog) primary() string{
 if c.name!="" {return c.name}
 return os.Getenv("FALLBACK")
}
func(c *Catalog) parent() string{return p.Dir(c.primary())}
func child(root string) string {return p.Join(p.Dir(root),"snapshot")}
func(c *Catalog) alternatives() string{
 if c.name!="" {return c.name}
 if c.other!="" {return c.other}
 return "local"
}
func(c *Catalog) unknown() string{return os.Getenv("INPUT")}
func(c *Catalog) choose(arg string) string{if c.name!="" {return c.name};return arg}
func(c *Catalog) uncertain() *os.File{if c.stream!=nil{return c.stream};return os.Stdout}
func(c *Catalog) mutable()(out string){defer func(){out=os.Getenv("INPUT")}();return c.name}`
const client=`package archive
import "os"
func(c *Catalog) File(){name:=c.primary();os.Stat(name);os.Create(name)}
func(c *Catalog) Dir(){os.ReadDir(c.parent())}
func(c *Catalog) Start(){c.stream,_=os.Create(c.primary())}
func(c *Catalog) Append(){c.stream.WriteString("item")}
func(c *Catalog) Move(){name:=c.primary();os.Rename(name,child(name))}
func(c *Catalog) Other(){os.Remove(child(c.other))}
func(c *Catalog) Multi(){os.Remove(c.alternatives())}
func(c *Catalog) Relay(){erase(c.primary())}
func erase(path string){os.Remove(path)}
func(c *Catalog) Bad(){os.Remove(c.unknown());os.Remove(c.mutable());c.uncertain().WriteString("x")}
func(c *Catalog) First(){os.Remove(c.choose(c.name))}
func(c *Catalog) Second(){os.Remove(c.choose(c.other))}
func(c *Catalog) ReadOnly(){f,_:=os.Open(c.primary());f.WriteString("x")}`

const file=lib+'#Catalog.name::file',directory=lib+'#Catalog.name::directory'
const other=lib+'#Catalog.other::file',sibling=lib+'#Catalog.other::directory'
const rationale='Review all alternatives for this file operation.'
const check=verify=>fixture({[app]:client,[lib]:provider},async(root,put)=>{
  const run=(op,args={})=>bus.dispatch(op,args,{root})
  const scan=async(source=provider)=>{
    put({[lib]:source})
    const sync=await run('sync')
    const {facts}=await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    const rows=fn=>facts.uncertainties.filter(u=>u.enclosing===app+'#'+fn && u.reason.code.startsWith('VALUE_'))
    return {sync,facts,rows}
  }
  const approve=u=>run('uncertainty resolve',{id:u.id,rationale,supplementalFacts:{
    accesses:u.evidence.flow.targets.map(binding=>({from:u.enclosing,binding,kind:u.subject.effectBound.slice(4)}))
  }})
  const effects=async(fn,view='possible')=>(await run('effects',{start:app+'#'+fn,view}))
    .items.filter(i=>i.location).map(i=>[i.kind,i.binding]).sort()
  return verify(await scan(),{scan,run,approve,effects})
})

test('Go keeps field paths open beside opaque returns, including directory, helper and rename operands',
  ()=>check(async({rows},{approve,effects})=>{
    const gap={kind:'result',file:lib,line:7,column:2,end:7,owner:lib+'#primary',from:lib+'#primary'}
    for(const [fn,targets] of [['File',[file,file]],['Dir',[directory]],['Move',[file,directory]],
      ['erase',[file]],['ReadOnly',[file]]]) {
      const ops=rows(fn)
      assert.deepEqual(ops.flatMap(u=>u.evidence.flow.targets),targets,fn)
      for (const u of ops) {
        assert.equal(u.evidence.flow.open,true)
        assert.equal(u.evidence.flow.unboundInputs,true)
        assert.deepEqual(u.evidence.flow.inputGaps,[gap])
        await assert.rejects(approve(u),{code:'INVALID_RESOLUTION'})
      }
    }
    const [from,to]=rows('Move')
    assert.notEqual(from.evidence.argumentSite.column,to.evidence.argumentSite.column)
    assert.notEqual(from.id,to.id)
    assert.deepEqual(await effects('File'),[['read',file],['write',file]])
    assert.deepEqual(await effects('Dir'),[['read',directory]])
    assert.deepEqual(await effects('Relay'),[['write',file]])
    assert.deepEqual(await effects('ReadOnly'),[['read',file]])
    const stored=rows('Append')
    assert.deepEqual(stored.flatMap(u=>u.evidence.flow.targets).sort(),[file,lib+'#Catalog.stream'])
    const path=stored.find(u=>u.evidence.flow.targets.includes(file))
    assert.deepEqual(path.evidence.flow.inputGaps,[gap])
    await assert.rejects(approve(path),{code:'INVALID_RESOLUTION'})
    assert.deepEqual(await effects('Move','confirmed'),[])
    assert.deepEqual(await effects('Other'),[['write',sibling]])
    assert.equal(rows('Other')[0].evidence.flow.unboundInputs,undefined)
    const [multi]=rows('Multi')
    assert.deepEqual(multi.evidence.flow.targets,[file,other])
    assert.equal(multi.evidence.flow.inputGaps[0].line,14)
    await assert.rejects(approve(multi),{code:'INVALID_RESOLUTION'})
    // The second call cannot lend its argument to the first one.
    assert(!(await effects('First')).some(([,target])=>target===other))
    for(const fn of ['First','Second','Bad']) assert.deepEqual(await effects(fn,'confirmed'),[])
    assert.deepEqual(await effects('Bad'),[])
  }))

test('A new unknown Go return expires approval even when the only named file stays the same',
  ()=>check(async({facts},{run,scan,approve,effects})=>{
    const closed=provider.replace('return os.Getenv("FALLBACK")','return c.name')
    const base=await scan(closed)
    const issue=base.rows('Dir')[0]
    assert.deepEqual(issue.evidence.flow.targets,[directory])
    assert.equal(issue.evidence.flow.unboundInputs,undefined)
    await approve(issue)
    assert.deepEqual(await effects('Dir','confirmed'),[['read',directory]])
    assert.deepEqual((await scan('\n'+closed)).sync.stale,[])
    const updated=await scan()
    assert.deepEqual(updated.facts,facts)
    assert.deepEqual(updated.sync.stale,[issue.id])
    assert.deepEqual(await effects('Dir','confirmed'),[])
    assert.equal(updated.sync.factsSha,(await run('sync',{full:true})).factsSha)
    await scan(closed)
    assert.equal((await run('uncertainty inspect',{id:issue.id})).uncertainty.status,'stale')
    assert.deepEqual(await effects('Dir','confirmed'),[])
  }))

test('An opaque Go sibling helper retains its own return site without manufacturing a path of its own',
  ()=>check(async(_,{scan,approve,effects})=>{
    const nested=provider.replace('return os.Getenv("FALLBACK")','return c.unknown()')
    const {rows}=await scan(nested)
    const [issue]=rows('Dir')
    assert.deepEqual(issue.evidence.flow.targets,[directory])
    const [gap]=issue.evidence.flow.inputGaps
    assert.equal(gap.owner,lib+'#unknown')
    assert.equal(gap.line,16)
    assert.deepEqual(await effects('Bad'),[])
    await assert.rejects(approve(issue),{code:'INVALID_RESOLUTION'})
  }))
