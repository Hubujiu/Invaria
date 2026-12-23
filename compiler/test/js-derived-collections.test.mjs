import assert from 'node:assert/strict'
import test from 'node:test'
import {WorkerPool} from '../plugins/worker.mjs'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'

const file='src/client.js', provider='src/provider.js'
const id=name=>file+'#'+name
const pool=new WorkerPool()
test.after(()=>pool.close())
const base='export class Base {}'
const code=`import {Base} from './provider'
export class State extends Base {
 constructor(){super(); this.jobs=new Set(); this.tags=new Map()}
 all(){return this.jobs}
 flush(){this.tags.forEach(fn)}
 write(id){this.jobs.add(id)}
}`
function run(body,program=code) {
  return ()=>fixture({[file]:program,[provider]:base},async(root,put)=>{
    const ask=(cmd,args={},actor='human')=>pool.run(()=>bus.dispatch(cmd,args,{root,actor}))
    const scan=async(changes={},full=false)=>{
      put(changes)
      const sync=await ask('sync',{full})
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      return {facts,...sync}
    }
    const query=async(name,kind,view='possible')=>ask('effects',{start:id(name+'@1'),kind,view})
    await body({ask,scan,query,...await scan()})
  })
}

test('a native allocation on an inherited receiver is a provisional source, never static behavior',run(
  async({facts,ask,scan,query})=>{
    const candidates=facts.symbols.filter(s=>s.slot)
    assert.deepEqual(candidates.map(s=>[s.slot.member,s.slot.provisional,s.protocol]),[['jobs',true,'Set'],['tags',true,'Map']])
    assert.deepEqual(facts.accesses,[])
    for (const [name,kind,target] of [['all','read','jobs'],['flush','read','tags'],['write','write','jobs']]) {
      const result=await query(name,kind)
      assert.equal(result.complete,false)
      assert.equal(result.staticTruth,'unknown')
      assert.deepEqual(result.items.map(i=>i.binding),[id('State.'+target)])
      assert.deepEqual((await query(name,kind,'confirmed')).items,[])
    }
    const u=facts.uncertainties.find(u=>u.enclosing===id('all@1'))
    assert.equal(u.subject.effectBound,'may-read')
    const args={id:u.id,supplementalFacts:{accesses:[{from:u.enclosing,kind:'read',binding:id('State.jobs')}]},
      rationale:'The installed base does not intercept this field.'}
    await assert.rejects(ask('uncertainty resolve',args,'ai'),{code:'HUMAN_REQUIRED'})
    await ask('uncertainty resolve',args)
    assert.equal((await query('all','read','confirmed')).total,1)
    assert.deepEqual((await scan({[provider]:base+'\n'})).stale,[])
    const changed=await scan({[provider]:'export class Base { set jobs(x) { this.alternate=x } }'})
    assert(changed.stale.includes(u.id))
    assert.equal((await query('all','read','confirmed')).total,0)
    assert.equal((await scan({},true)).factsSha,changed.factsSha)
    await scan({[provider]:base})
    assert.equal((await ask('uncertainty inspect',{id:u.id})).uncertainty.status,'stale')
  }))

test('inferred collection sources require a reachable super call, native constructor and an unambiguous member',run(
  async({facts})=>{
    assert.deepEqual(facts.symbols.filter(s=>s.slot?.provisional).map(s=>s.name),['Good.items'])
  },`class A {}
class Bad extends A { constructor(){super(); if (ok) this.items=new Set()} }
class Early extends A { constructor(){this.items=new Set(); super()} }
class Shadow extends A { constructor(Set){super(); this.items=new Set()} }
class Substitute extends A { constructor(){super(); this.items=[]; return new Proxy(this,{})} }
class Supplies extends A { set items(x){} }
class Conflict extends Supplies { constructor(){super(); this.items=[]} }
class Override extends A { get items(){return external} constructor(){super(); this.items=[]} }
class Dynamic extends A { constructor(n){super(); this[n]=new Set()} }
class Good extends A { constructor(){super(); this.items=[]} }
`))

const iteration=`class Port {
  rows=[]; ids=new Set(); refs=new WeakMap()
  check(fn){
    this.rows.map(fn)
    this.ids.forEach(fn)
    this.ids.forEach()
    this.ids.forEach(null)
    this.ids.map(fn)
    this.refs.forEach(fn)
  }
}`

test('iteration reads need a compatible receiver and callback and revoke on prototype change',run(
  async({facts,scan,ask})=>{
    const operations=f=>f.uncertainties.filter(u=>u.evidence.flow?.effects)
      .map(u=>[u.reason.expression,u.evidence.flow.effects.map(e=>e.kind)])
    assert.deepEqual(operations(facts),[['this.rows.map(fn)',['read']],['this.ids.forEach(fn)',['read']]])
    const item=facts.uncertainties.find(u=>u.reason.expression==='this.ids.forEach(fn)')
    await ask('uncertainty dismiss',{id:item.id,rationale:'Caller inspected for this implementation.'})
    const changed=await scan({'src/extension.js':'Set.prototype.forEach=external'})
    // Execution order across modules is unknown. Keep the pre-patch
    // operation possible, but withdraw the implementation and its review.
    assert(changed.stale.includes(item.id))
    assert(!changed.facts.symbols.find(s=>s.id===id('Port.ids')).operations.some(op=>op.method==='forEach'))
    assert.deepEqual(operations(changed.facts),operations(facts))
    assert.equal((await scan({},true)).factsSha,changed.factsSha)
    const local=await scan({[file]:iteration.replace('this.ids.forEach(fn)','this.ids.forEach=external; this.ids.forEach(fn)')})
    assert.deepEqual(operations(local.facts),[['this.rows.map(fn)',['read']]])
  },iteration))
