import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const source=`export const left=new Map(), right=new Map(), rows=[1,2], other=[3,4], handlers=[], registry=new Map()
export function save(x){left.set('a',x)}
export function drop(x){right.set('b',x)}
export function identity(fn){return fn}
export function relay(fn){return identity(fn)}
export function select(a,b){return a}
export function optional(fn=drop){return fn}
export function supplier(){return save}`
const imports=`import {rows,other,handlers,registry,save,drop,identity,relay,select,optional,supplier} from "./lib"
`
function sample(ext,code,check) {
  const lib='src/lib.'+ext, main='src/main.'+ext
  const id=name=>main+'#'+name, ref=name=>lib+'#'+name
  return ()=>fixture({[lib]:source,[main]:imports+code},async(root,put)=>{
    const ask=(cmd,args={})=>pool.run(()=>bus.dispatch(cmd,args,{root,actor:'human'}))
    let facts
    async function sync(edit) {
      if (edit) put(edit)
      const result=await ask('sync')
      if (edit) assert.equal(result.factsSha,(await ask('sync',{full:true})).factsSha)
      facts=(await ask('facts')).facts
      assert.deepEqual(facts.parseErrors,[])
      return result
    }
    await sync()
    const callbacks=name=>facts.uncertainties.filter(u=>u.enclosing===id(name) && u.evidence.flow?.callback)
    function callback(name,expected) {
      const found=callbacks(name)
      assert.equal(found.length,1,name)
      assert.deepEqual(found[0].evidence.flow.targets,expected.map(ref),name)
      return found[0]
    }
    const writes=async(name,view='possible')=>(await ask('effects',{start:id(name),kind:'write',view})).items
      .map(e=>e.binding).filter(b=>b===ref('left') || b===ref('right')).sort()
    const approve=(u,targets=u.evidence.flow.targets)=>ask('uncertainty resolve',{id:u.id,rationale:'Checked the invoked handlers.',
      supplementalFacts:{calls:targets.map(to=>({from:u.enclosing,to}))}})
    await check({lib,id,ref,ask,callbacks,callback,writes,approve,sync})
  })
}

for (const ext of ['js','ts']) test(ext+' traversal uses the callback returned by this invocation only',sample(ext,`
export function run(){handlers.push(identity(drop));rows.forEach(identity(save))}
export function saved(){const f=identity(drop); const g=f; other.map(g,save)}
export function nested(){rows.forEach(relay(identity(save)))}
export function explicit(){rows.forEach(optional(save))}
export function omitted(){rows.forEach(optional())}
export function factory(){rows.forEach(identity(supplier()))}
export function keyed(){registry.set('a',save);registry.set('b',drop);rows.forEach(identity(registry.get('a')))}
export function store(){handlers.push(identity(drop),relay(drop),optional(drop))}
`,async({id,ref,callback,callbacks,writes,approve,ask})=>{
  for (const name of ['run','saved','nested','explicit','keyed']) {
    const u=callback(name,[name==='saved'?'drop':'save']), {flow}=u.evidence
    assert.equal(flow.callback.receiver,ref(name==='saved'?'other':'rows'))
    assert(flow.steps.some(s=>s.from===id(name) && s.kind==='argument' && s.viaResult))
    assert(!flow.origins.includes(id('store')))
    assert(!flow.unboundInputs)
    assert.deepEqual(await writes(name),[ref(name==='saved'?'right':'left')])
    assert.deepEqual(await writes(name,'confirmed'),[])
  }
  assert(callback('omitted',['drop']).evidence.flow.steps.some(s=>s.kind==='default' && s.viaResult))
  assert.deepEqual(await writes('omitted'),[ref('right')])
  assert.deepEqual(await writes('factory'),[ref('left')])
  assert.deepEqual(callbacks('store'),[])
  assert.deepEqual(await writes('store'),[])
  const u=callback('saved',['drop'])
  const arg=u.evidence.flow.steps.find(s=>s.kind==='argument' && s.viaResult)
  assert(arg.column<u.evidence.flow.callback.call.column)
  await approve(u)
  assert.deepEqual(await writes('saved','confirmed'),[ref('right')])
  assert.deepEqual(await writes('run','confirmed'),[])
  await ask('uncertainty reopen',{id:u.id,rationale:'Rechecking the returned handler.'})
  assert.deepEqual(await writes('saved','confirmed'),[])
}))

test('a returned callback preserves the callers of the traversal helper on both sides of its parameter',
  sample('js',`
function direct(cb){rows.forEach(identity(cb))}
function via(cb){other.forEach(cb)}
export function first(){direct(save);via(identity(save))}
export function second(){direct(drop);via(identity(drop))}
export function stored(){handlers.push(identity(save),identity(drop))}
`,async({id,ref,callback,approve,writes})=>{
    for (const view of ['possible','confirmed']) {
      for (const name of ['direct','via']) {
        const u=callback(name,['drop','save']), {flow}=u.evidence
        assert.deepEqual(flow.parameter,{owner:id(name),index:0})
        assert(!flow.origins.includes(id('stored')))
        assert(flow.steps.some(s=>s.viaResult && s.to===ref('identity')))
        if (view==='confirmed') await approve(u)
      }
      assert.deepEqual(await writes('first',view),[ref('left')])
      assert.deepEqual(await writes('second',view),[ref('right')])
      assert.deepEqual(await writes('stored',view),[])
    }
  }))

test('unknown and delayed results do not borrow a registered callback or permit a complete review',
  sample('ts',`
function visit(cb){rows.forEach(cb)}
function* delayed(cb){return cb}
async function pending(cb){return cb}
function collect(...args){return args}
export function first(){visit(identity(save))}
export function missing(){visit(identity(unknown()))}
export function opaque(){rows.forEach(identity(unknown()))}
export function unproven(){
  rows.forEach(identity(null)); rows.forEach(identity(...unknown())); rows.forEach(identity())
  rows.forEach(pending(save)); rows.forEach(delayed(save)); rows.forEach(collect(save))
}
export function register(){handlers.push(identity(drop),pending(drop),delayed(drop),collect(drop))}
`,async({id,ref,callbacks,callback,approve,writes})=>{
    const u=callback('visit',['save']), {flow}=u.evidence
    assert(flow.unboundInputs)
    assert(flow.inputGaps.some(g=>g.kind==='argument' && g.owner===ref('identity') && g.from===id('missing')))
    await assert.rejects(approve(u),{code:'INVALID_RESOLUTION'})
    const opaque=callback('opaque',[])
    assert(opaque.evidence.flow.inputGaps.some(g=>g.kind==='argument' &&
      g.owner===ref('identity') && g.from===id('opaque') && g.index===0))
    await assert.rejects(approve(opaque,[ref('drop')]),{code:'INVALID_RESOLUTION'})
    assert.deepEqual(callbacks('unproven').flatMap(u=>u.evidence.flow.targets),[])
    assert.deepEqual(await writes('first'),[ref('left')])
    for (const name of ['missing','opaque','unproven','register']) assert.deepEqual(await writes(name),[],name)
  }))

test('changing the returned slot invalidates only its own traversal and restoration cannot reactivate review',
  sample('js',`
export function run(){rows.forEach(select(save,drop))}
export function stable(){other.forEach(identity(save))}
export function register(){handlers.push(select(drop,save))}
`,async({lib,ref,callback,approve,sync,writes})=>{
    const run=callback('run',['save']), stable=callback('stable',['save'])
    await approve(run)
    await approve(stable)
    assert.deepEqual(await writes('run','confirmed'),[ref('left')])
    const changed=await sync({[lib]:source.replace('return a','return b')})
    assert.deepEqual(changed.stale,[run.id])
    callback('run',['drop'])
    assert.deepEqual(await writes('run'),[ref('right')])
    assert.deepEqual(await writes('run','confirmed'),[])
    assert.deepEqual(await writes('stable','confirmed'),[ref('left')])
    await sync({[lib]:source})
    callback('run',['save'])
    assert.deepEqual(await writes('run','confirmed'),[])
    assert.deepEqual(await writes('stable','confirmed'),[ref('left')])
  }))

test('a value saved outside the consuming function retains an open candidate and its missing producer',
  sample('js',`
const saved=identity(save)
export function run(){rows.forEach(saved)}
export function nested(){other.forEach(identity(saved))}
function visit(cb){rows.forEach(cb)}
export function forwarded(){visit(saved)}
`,async({ref,callback,approve,writes})=>{
    for (const name of ['run','nested','visit']) {
      const u=callback(name,['save']), {flow}=u.evidence
      assert(flow.unboundInputs)
      assert(flow.inputGaps.some(g=>g.kind==='result' && g.owner===ref('identity')))
      await assert.rejects(approve(u),{code:'INVALID_RESOLUTION'})
      assert.deepEqual(await writes(name),[ref('left')])
      assert.deepEqual(await writes(name,'confirmed'),[])
    }
  }))
