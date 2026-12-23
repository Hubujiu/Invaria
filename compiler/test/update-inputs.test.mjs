import assert from 'node:assert/strict'
import test from 'node:test'
import {WorkerPool} from '../plugins/worker.mjs'
import {bus} from '../commands/index.mjs'
import {normalize,sourceIndex} from '../core/facts.mjs'
import {makeDecision,targets} from '../core/overlay.mjs'
import {transaction} from '../core/store.mjs'
import {fixture} from './helpers.mjs'

const pool = new WorkerPool()
test.after(()=>pool.close())
function run(files,check) {
  return fixture(files,async(root,put)=>{
    const ask=(cmd,args={},actor='human')=>pool.run(()=>bus.dispatch(cmd,args,{root,actor}))
    await ask('sync')
    const {facts}=await ask('facts')
    assert.deepEqual(facts.parseErrors,[])
    await check({ask,facts,put,root})
  })
}

const direct={
  'src/Counter.java':"class Counter { int n; void up(){n++;} void clear(){n=0;} }",
  'src/edit.cs':"class Counter { int x; void Up(){++x;} void Clear(){x=0;} }",
  'src/repo.go':`package data
var rows int
type Repo struct { size int }
func(r *Repo) up(){ r.size+=2; rows++ }
func(r *Repo) clear(){r.size=0; rows=0}`,
  'src/local.py':`values = {}
def up(): values['n'] += 1
def clear(): values['n']=0`,
  'src/imported.py':`from local import values
def up(): values['n'] |= 5
def clear(): del values['n']`,
  'src/demo.js':"class Store {#idx=0; up(){++this.#idx} clear(){this.#idx=0}}",
  'src/user.ts':"class View { #visits=0; up(){ this.#visits ||= 1 } clear(){this.#visits=0} }"
}
test('compound updates keep a single syntax site with separate read and write effects across six languages',()=>
  run(direct,async({ask,facts})=>{
    const {model}=await ask('model')
    assert.equal(facts.accesses.length,16)
    assert.equal(model.accesses.length,24)
    for (const file of Object.keys(direct)) {
      const onFile=facts.accesses.filter(a=>a.file===file)
      const update=onFile.filter(a=>/#up(@1)?$/i.test(a.from))
      const normal=onFile.filter(a=>/#clear(@1)?$/i.test(a.from))
      assert.equal(update.length,file.endsWith('.go') ? 2:1)
      assert.deepEqual(update.map(a=>a.binding),normal.map(a=>a.binding))
      for (const op of [...update,...normal]) {
        const isUpdate=update.includes(op)
        const {binding,from:start,previous}=op
        assert.equal(op.kind,'write')
        assert.equal(!!previous,isUpdate)
        const {items}=await ask('effects',{start,binding})
        assert.deepEqual(items.map(i=>i.kind).sort(),isUpdate?['read','write']:['write'])
        for (const {kind,path,staticTruth} of items) {
          assert.equal(staticTruth,'true')
          assert.equal(path.length,1)
          assert.equal(path[0].implicit,kind==='read'?'previous-value':undefined)
          assert.equal(path[0].column,kind==='read'?previous.column:op.column)
        }
        if (isUpdate && /\.(js|cs)$/.test(file)) assert.equal(previous.column,op.column+2)
      }
    }
  }))

const dynamic={
  'src/card.js':"class Card { value=0; next(){ ++this.value } }",
  'src/list.py':`class Box:
 def __init__(self): self.values = []
 def next(self): self.values[0] += 1
`
}
test('open reads and writes on the same receiver have independent decisions that expire on an operator change',()=>
  run(dynamic,async({ask,facts,put})=>{
    const issues=facts.uncertainties
    assert.deepEqual(facts.accesses,[])
    assert.equal(issues.length,4)
    const model=async()=>(await ask('model')).model
    for (const file of Object.keys(dynamic)) {
      const rows=issues.filter(u=>u.site.file===file)
      const read=rows.find(u=>u.reason.code==='UPDATE_INPUT'),write=rows.find(u=>u.reason.code==='VALUE_WRITE')
      assert.notEqual(read.id,write.id)
      assert.equal(read.subject.effectBound,'may-read')
      assert.equal(write.subject.effectBound,'may-write')
      assert.equal(read.reason.expression,file.endsWith('js')?'this.value':'self.values[0]')
      const start=write.enclosing,binding=write.evidence.flow.targets[0]
      const query=(kind,view='confirmed')=>ask('effects',{start,kind,binding,view})
      assert.equal((await query('read','possible')).items[0].path.at(-1).implicit,'previous-value')
      for (const [row,kind] of [[write,'write'],[read,'read']]) {
        const decision={id:row.id,rationale:'Reviewed the implementation and storage of this field.',
          supplementalFacts:{accesses:[{from:start,binding,kind}]}}
        await assert.rejects(ask('uncertainty resolve',decision,'ai'),{code:'HUMAN_REQUIRED'})
        assert.equal((await query(kind)).total,0)
        await ask('uncertainty resolve',decision)
        const effect=await query(kind)
        assert.equal(effect.total,1)
        assert.equal(effect.items[0].path.at(-1).implicit,row.evidence.implicit)
        assert.equal(effect.staticTruth,'unknown')
      }
    }
    assert.deepEqual((await ask('facts')).facts,facts)
    put(Object.fromEntries(Object.entries(dynamic).map(([file,s])=>[file,s.replace('++','--').replace('+=','-=')])))
    const edit=await ask('sync')
    assert.deepEqual(edit.stale.sort(),issues.map(u=>u.id).sort())
    assert.equal((await model()).accesses.length,0)
    assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
    put(dynamic)
    await ask('sync')
    const after=await model()
    assert.deepEqual(after.accesses,[])
    assert.deepEqual(after.uncertainties.map(u=>u.status),Array(4).fill('stale'))
  }))

test('a plugin cannot attach a previous value to a read, a different file or an unrelated operand',()=>{
  const file='src/example.demo',other='src/elsewhere.demo',from=file+'#edit',binding=file+'#state'
  const point={file,line:1,column:2,end:1}
  const source=sourceIndex({[file]:' ++state\nother',[other]:' ++state'})
  const plugin={id:'lang-demo',manifest:{kind:'language'}}
  const normalizeAccess=patch=>{
    const access={...point,from,binding,kind:'write',previous:{...point,column:4},...patch}
    const raw={symbols:[],anchors:[],accesses:[access]}
    return normalize(plugin,raw,source,new Map(),'demo')
  }
  assert.equal(normalizeAccess({}).accesses[0].previous.column,4)
  for (const patch of [{kind:'read'},{previous:{...point,column:1}},{previous:{...point,file:other}},
    {previous:{...point,line:2,end:2}},{argumentSite:point}])
    assert.throws(()=>normalizeAccess(patch),{code:'PLUGIN_CONTRACT'})
})

const table='src/register.py'
const program={[table]:"rows=[0]\ndef update(x): x[0]+=1\ndef entry(): update(rows)\ndef other(): pass"}
const rationale='Reviewed the field passed into the update.'
const binding=table+'#rows'
test('each update review covers just one direction across direct, partial, imported and previously saved decisions',()=>
  run(program,async({root,put,ask,facts})=>{
    const issues=facts.uncertainties.filter(u=>u.evidence.update)
    assert.equal(issues.length,2)
    const archive=[]
    for (const u of issues) {
      const from=u.enclosing,kind=u.subject.effectBound.slice(4),access={from,binding,kind}
      const opposite={...access,kind:kind==='read'?'write':'read'}
      for (const extra of [{accesses:[access,opposite]},{accesses:[access],calls:[{from,to:table+'#other'}]}]) {
        await assert.rejects(ask('uncertainty resolve',{id:u.id,rationale,supplementalFacts:extra}),{code:'INVALID_RESOLUTION'})
        const row=makeDecision(u,targets(facts),extra,{status:'resolved',actor:'human',rationale})
        put({'old.json':{schema:3,resolutions:[row]}})
        await assert.rejects(ask('resolutions import',{file:'old.json'}),{code:'STALE_RESOLUTION'})
        if (!extra.calls) archive.push(row)
      }
      const invalid={id:'mixed',from,uncertaintyId:u.id,kind:opposite.kind,target:binding,
        complete:false,evidence:[table],rationale}
      put({'invaria.bindings.json':{version:1,bindings:[invalid]}})
      await assert.rejects(ask('bindings preview'),{code:'INVALID_RESOLUTION'})
      put({'invaria.bindings.json':null})
    }
    await transaction(root,'write',({write})=>{ for (const row of archive) write.resolution(row) })
    assert.deepEqual((await ask('sync')).stale.sort(),issues.map(u=>u.id).sort())
    assert.deepEqual((await ask('model')).model.accesses,[])
    assert.deepEqual((await ask('facts')).facts,facts)
  }))

test('two analysts agreeing on the other half of an update cannot publish that effect for this issue',()=>
  run(program,async({root,ask,facts})=>{
    const seen=[]
    const analysts=Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,analyze({issue}) {
      seen.push([id,issue.evidence.update,issue.subject.effectBound])
      return {effect:issue.subject.effectBound==='may-write'?'read':'write',targets:[binding],
        complete:true,evidence:[table],rationale}
    }}]))
    const ids=facts.uncertainties.filter(u=>u.evidence.update).map(u=>u.id)
    const draft=await bus.dispatch('bindings generate',{ids},{root,analysts})
    assert.deepEqual(draft.items.map(i=>i.status),['abstained','abstained'])
    assert.equal(new Set(seen.map(row=>JSON.stringify(row))).size,4)
    assert.deepEqual((await ask('model')).model.accesses,[])
    assert.deepEqual((await ask('facts')).facts,facts)
  }))
