import assert from 'node:assert/strict'
import test from 'node:test'
import {WorkerPool} from '../plugins/worker.mjs'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'
import {effects} from '../model/navigation.mjs'

const file='src/calls.ts',id=name=>file+'#'+name
const header=`const log=new Set()
export function work(){ log.add(1) }
export function run(f){ f() }
`
const known='export function yes(){ run(work) }\n'
const rationale='Reviewed the callback contract for this build.'
const pool=new WorkerPool()
test.after(()=>pool.close())
function check(source,body,owner='run') {
  return fixture({[file]:source},async(root,put)=>{
    const ask=(op,args={},actor='human')=>pool.run(()=>bus.dispatch(op,args,{root,actor}))
    const scan=async code=>{
      if (code) put({[file]:code})
      const edit=await ask('sync')
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      assert.equal(edit.factsSha,(await ask('sync',{full:true})).factsSha)
      const u=facts.uncertainties.find(u=>u.enclosing===id(owner) && u.reason.expression==='f()')
      return {u,edit,facts}
    }
    const initial=await scan()
    const review={id:initial.u.id,rationale}
    const resolve=actor=>ask('uncertainty resolve',{...review,to:id('work')},actor)
    const dismiss=actor=>ask('uncertainty dismiss',review,actor)
    const reject=async()=>{
      await assert.rejects(resolve('ai'),{code:'HUMAN_REQUIRED'})
      await assert.rejects(dismiss('ai'),{code:'HUMAN_REQUIRED'})
      await assert.rejects(resolve('human'),{code:'INVALID_RESOLUTION'})
    }
    await body({...initial,ask,scan,resolve,dismiss,reject})
  })
}

test('untracked inputs cannot borrow a known callback, even beyond the source preview',()=>{
  const other=Array.from({length:20},(_,i)=>`export function missing${i}(f,flag){run(flag ? f : work)}`).join('\n')
  const code=header+known+other
  return check(code,async({ask,u,scan,reject,dismiss})=>{
    const flow=u.evidence.flow
    assert.deepEqual(flow.targets,[id('work')])
    assert(flow.unboundInputs)
    assert.equal(flow.inputGapCount,20)
    assert.equal(flow.inputGaps.length,16)
    assert(flow.inputGaps.every(g=>g.kind==='argument' && g.owner===id('run') && g.index===0))
    assert(!flow.inputGaps.some(g=>g.from===id('missing19')))
    const {items:[{context}]}=await ask('bindings context',{ids:[u.id]})
    assert(context.truncated)
    assert.deepEqual(context.issue.evidence.flow.inputGaps,flow.inputGaps)
    const options={start:id('missing19'),view:'frontiers'}
    const {generationId,variant,...query}=await ask('effects',options)
    assert.deepEqual(query,effects((await ask('projection')).projection,options))
    assert.equal(query.items.find(i=>i.id===u.id).inputGapCount,20)
    await reject()
    await dismiss('human')
    const moved=await scan('// unrelated trivia\n'+code)
    assert.deepEqual(moved.edit.stale,[])
    const changed=await scan(code.replace('missing19(f,flag){run(flag','missing19(f,flag){run(!flag'))
    assert.deepEqual(changed.u.evidence.flow.inputGaps,flow.inputGaps)
    assert.notEqual(changed.u.evidence.flow.digest,flow.digest)
    assert.deepEqual(changed.edit.stale,[u.id])
    await scan(code)
    assert.equal((await ask('uncertainty inspect',{id:u.id})).uncertainty.status,'stale')
  })
})

test('an unseeded parameter cycle stays open until a compatible origin actually feeds that cycle',()=>
  check(header+known+'function loop(x){ bounce(x); run(x) } function bounce(y){ loop(y) }',
    async({ask,u,scan,reject,resolve})=>{
      assert(u.evidence.flow.inputGaps.some(g=>g.from===id('loop') && g.kind==='source'))
      await reject()
      const {u:fixed}=await scan(header+known+'function loop(x){bounce(x);run(x)} function bounce(y){loop(y)} function feed(){loop(work)}')
      assert.deepEqual(fixed.evidence.flow.targets,[id('work')])
      assert(!fixed.evidence.flow.unboundInputs)
      assert(!fixed.evidence.flow.inputGaps)
      await resolve('human')
      assert.equal((await ask('effects',{start:id('run'),kind:'write'})).total,1)
    }))

test('unmatched actuals on an instance invocation remain gaps, even when no argument value was emitted',()=>
  check(header+`class Client {
    handle(f){ f() }
    known(){ this.handle(work) }
    opaque(f,flag){ this.handle(flag ? work : f) }
  }`,async({u,reject})=>{
    assert.deepEqual(u.evidence.flow.targets,[id('work')])
    assert.deepEqual(u.evidence.flow.inputGaps.map(g=>g.from),[id('opaque@1')])
    await reject()
  },'handle@1'))

test('an external input with no positive transfer remains reviewable without a fictitious invocation',()=>
  check(header+'export function receive(x){run(x)}',async({ask,u,resolve,dismiss})=>{
    assert(u.evidence.inputGaps.some(g=>g.kind==='external' && g.owner===id('receive')))
    assert.equal(u.evidence.flow,undefined)
    assert.equal((await ask('callbacks',{view:'invocations'})).total,0)
    assert.equal((await ask('effects',{start:id('receive'),view:'possible'})).total,0)
    await assert.rejects(resolve('ai'),{code:'HUMAN_REQUIRED'})
    await assert.rejects(dismiss('ai'),{code:'HUMAN_REQUIRED'})
    await resolve('human')
    const result=await ask('effects',{start:id('receive'),kind:'write'})
    assert.equal(result.truth,'true')
    assert.equal(result.staticTruth,'unknown')
  }))
