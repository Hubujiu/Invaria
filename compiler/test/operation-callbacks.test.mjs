import assert from 'node:assert/strict'
import test from 'node:test'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {makeDecision,targets,revalidated} from '../core/overlay.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const file='src/start.js', provider='src/collections.js', id=name=>file+'#'+name
const source=`export const rows = [3,2,1], events = new Set(), byName = new Map()
export const first = new Map(), second = new Map()
export function save(x){first.set('n',x)}
export function drop(x){second.delete(x)}`
const read=`import {rows,events,byName,save,drop} from './collections'
`
const callbacks = facts=>facts.uncertainties.filter(u=>u.evidence.flow?.callback)
function example(code,check,extra={}) {
  return ()=>fixture({[provider]:source,[file]:read+code,...extra},async(root,put)=>{
    const ask=(cmd,args={},actor='human')=>pool.run(()=>bus.dispatch(cmd,args,{root,actor}))
    const sync=async edit=>{
      if (edit) put(edit)
      const result=await ask('sync')
      const {facts}=await ask('facts')
      assert.deepEqual(facts.parseErrors,[])
      if (edit) assert.equal(result.factsSha,(await ask('sync',{full:true})).factsSha)
      return {...result,facts}
    }
    const writes=async(start,view='possible')=>(await ask('effects',{start,view,kind:'write'})).items
      .map(e=>e.binding).filter(b=>b===provider+'#first' || b===provider+'#second').sort()
    await check({ask,writes,sync,...await sync()})
  })
}
const first=provider+'#first', second=provider+'#second'
test('passing a value cannot approve an execution through a parallel escape or an older decision',example(`
export function relay(){rows.forEach(save)}
export function hold(){events.add(drop)}
`,async({facts,ask,writes,sync})=>{
  const rows=facts.uncertainties.filter(u=>u.subject.effectBound==='may-escape')
  assert(rows.length>=2)
  const rationale='An argument crosses this site.'
  const symbols=targets(facts)
  for (const u of rows) {
    const request={id:u.id,rationale}, to=provider+'#save'
    await assert.rejects(ask('uncertainty dismiss',request,'ai'),{code:'HUMAN_REQUIRED'})
    await assert.rejects(ask('uncertainty resolve',{...request,to},'ai'),{code:'HUMAN_REQUIRED'})
    for (const extra of [{to},{kind:'write',binding:first}])
      await assert.rejects(ask('uncertainty resolve',{...request,...extra}),{code:'INVALID_RESOLUTION'})
    const old=makeDecision(u,symbols,{calls:[{from:u.enclosing,to}]},
      {actor:'human',status:'resolved',rationale})
    assert.equal(revalidated(old,u,symbols,undefined,facts).status,'stale')
  }
  const [invoke]=callbacks(facts)
  const bind=async(u,target)=>{
    await sync({'invaria.bindings.json':{version:1,bindings:[{id:'claim',kind:'call',complete:false,
      uncertaintyId:u.id,from:u.enclosing,target,evidence:[provider],rationale}]}})
    await assert.rejects(ask('bindings preview'),{code:'INVALID_RESOLUTION'})
    await assert.rejects(ask('bindings import'),{code:'INVALID_RESOLUTION'})
  }
  await bind(rows[0],provider+'#save')
  await bind(invoke,provider+'#drop')
  assert.deepEqual(await writes('hold'),[])
  assert.deepEqual(await writes('relay','confirmed'),[])
  assert.deepEqual(await writes('relay'),[first])
}))

test('native callback sites retain exact witnesses, distinct from collection reads, escapes and direct calls',example(`
export function invoke(){ rows.map(save,drop); events.forEach(save); byName.forEach(save) }
export function construct(){ return new Set([save]) }
export function register(){ rows.push(save); events.add(save); byName.set('f',save) }
export function onlyArgument(x){ x.forEach(save) }
export function loose(){ const visit=rows.forEach; visit(drop) }
export function empty(){ [].forEach(save); [1].sort(drop); [1].reduce(drop) }
export function array(){ [1].forEach(save); [1,2].sort(drop) }
export function filter(){rows.filter(x=>save(x))}
export function generator(){rows.map(function* later(x){save(x)})}
`,async({facts,ask,writes})=>{
  const items=callbacks(facts)
  const invoke=items.filter(u=>u.enclosing===id('invoke'))
  const boundaries=await ask('effects',{view:'frontiers',start:id('invoke'),limit:32})
  assert.deepEqual(invoke.map(u=>u.evidence.flow.callback.protocol),['Array','Set','Map'])
  for (const u of invoke) {
    const {flow,candidateSetClosed}=u.evidence
    assert.equal(u.subject.effectBound,'may-call')
    assert.equal(flow.role,'invoke')
    assert.equal(flow.callback.index,0)
    assert.deepEqual(boundaries.items.find(e=>e.id===u.id).callback,flow.callback)
    assert.deepEqual(flow.targets,[provider+'#save'])
    assert.equal(candidateSetClosed,false)
    assert.equal(u.site.line,flow.callback.call.line)
    assert(u.site.column>flow.callback.call.column)
    assert(facts.uncertainties.some(x=>x.evidence.flow?.effects?.some(e=>e.target===flow.callback.receiver)))
    const {context}= (await ask('bindings context',{ids:[u.id]})).items[0]
    assert(context.sources.some(s=>s.symbol===flow.callback.receiver))
    const review={id:u.id,rationale:'Reviewed the operation and its callback.'}
    await assert.rejects(ask('uncertainty resolve',{...review,to:provider+'#save'},'ai'),{code:'HUMAN_REQUIRED'})
    await assert.rejects(ask('uncertainty dismiss',review,'ai'),{code:'HUMAN_REQUIRED'})
  }
  assert(!facts.calls.some(c=>c.from===id('invoke') && c.to===provider+'#save'))
  assert(facts.functionInputs.some(s=>s.from===id('invoke') && s.index===1 && s.target===provider+'#drop'))
  assert.deepEqual(await writes('invoke'),[first])
  assert.deepEqual(await writes('array'),[first,second])
  assert.deepEqual(await writes('filter'),[first])
  for (const fn of ['register','onlyArgument','loose','empty','construct','generator']) assert.deepEqual(await writes(fn),[],fn)
  for (const fn of ['invoke','array','filter']) assert.deepEqual(await writes(fn,'confirmed'),[],fn)
}))

test('a forwarded callback stays tied to the inputs of the actual caller, also after review',example(`
export function onEach(f) { rows.forEach(f) }
export function left(){ onEach(save) }
export function right(){ onEach(drop) }
`,async({facts,ask,writes})=>{
  const [u]=callbacks(facts), {flow}=u.evidence
  assert.deepEqual(flow.parameter,{index:0,owner:id('onEach')})
  assert.deepEqual(flow.targets,[provider+'#drop',provider+'#save'])
  for (const view of ['possible','confirmed']) {
    if (view==='confirmed') await ask('uncertainty resolve',{id:u.id,rationale:'Inspected both handler arguments.',
      supplementalFacts:{calls:flow.targets.map(to=>({from:u.enclosing,to}))}})
    assert.deepEqual(await writes('left',view),[first])
    assert.deepEqual(await writes('right',view),[second])
  }
}))

test('a callback cannot be exchanged for another argument, a sibling invocation or its downstream writes',example(`
export function pair(){ rows.map(save,drop); events.forEach(drop) }
`,async({ask,facts,writes})=>{
  const [left,right]=callbacks(facts)
  assert.deepEqual(left.evidence.flow.targets,[provider+'#save'])
  assert.deepEqual(right.evidence.flow.targets,[provider+'#drop'])
  const rationale='Checked the argument positions on each receiver.'
  const review=extra=>ask('uncertainty resolve',{id:left.id,rationale,...extra})
  const from=left.enclosing
  for(const extra of [{to:provider+'#drop'},{kind:'write',binding:first},{kind:'write',binding:second},
    {supplementalFacts:{calls:['save','drop'].map(name=>({from,to:provider+'#'+name}))}}])
    await assert.rejects(review(extra),{code:'INVALID_RESOLUTION'})
  assert.deepEqual(await writes('pair','confirmed'),[])
  assert.deepEqual(await writes('pair'),[first,second])
  await review({to:provider+'#save'})
  assert.deepEqual(await writes('pair','confirmed'),[first])
  assert.deepEqual(await writes('pair'),[second])
}))

test('only a compatible unmodified operation supports an invocation and changes withdraw prior review',example(`
export function run(){rows.forEach(save)}
export function standalone(){[1].forEach(drop)}
export function stable(){events.forEach(save)}
`,async({facts,ask,sync,writes})=>{
  const patch='src/extensions.js'
  const items=callbacks(facts)
  const find=name=>items.find(u=>u.enclosing===id(name))
  const approve=async u=>ask('uncertainty resolve',{id:u.id,rationale:'Inspected this deployment and its operation.',
    supplementalFacts:{calls:[{from:u.enclosing,to:u.evidence.flow.targets[0]}]}})
  for (const u of items) await approve(u)
  assert.equal(items.length,3)
  assert.deepEqual(await writes('run','confirmed'),[first])
  const unrelated=await sync({[patch]:'WeakSet.prototype.has = another'})
  assert.deepEqual(unrelated.stale,[])
  // A declared collection includes its entire operation set in its
  // dependency digest. A fresh literal has only its own member to guard.
  const subset=await sync({[patch]:'Array.prototype.filter = another'})
  assert.deepEqual(subset.stale,[find('run').id])
  assert.deepEqual(callbacks(subset.facts).map(u=>u.id),items.map(u=>u.id))
  await sync({[patch]:'export {}'})
  await approve(find('run'))
  const replaced=await sync({[patch]:`import {rows} from './collections'
function patch(input){input.forEach=external}
patch(rows)`})
  // Losing this operation removes the conditional invocation itself. Its
  // decision is archived, while the original call and escape stay open.
  assert.deepEqual(replaced.archived,[find('run').id])
  assert.deepEqual(replaced.stale,[])
  assert(replaced.facts.uncertainties.some(u=>u.enclosing===id('run') && u.subject.kind==='call'))
  assert.deepEqual(await writes('run'),[])
  assert.deepEqual(await writes('stable','confirmed'),[first])
  const reset=await sync({[patch]:'export {}'})
  assert.deepEqual(await writes('run'),[first])
  assert.deepEqual(await writes('run','confirmed'),[])
  assert.equal((await ask('uncertainty inspect',{id:find('run').id})).uncertainty.status,'pending')
  assert.deepEqual(callbacks(reset.facts).map(u=>u.id),items.map(u=>u.id))
  const changed=await sync({[patch]:'Array.prototype.forEach = substitute'})
  assert(changed.archived.includes(find('standalone').id))
  assert.deepEqual(callbacks(changed.facts).map(u=>u.enclosing),[id('stable')])
  assert.deepEqual(await writes('stable','confirmed'),[first])
}))
