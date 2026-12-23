import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const router = 'src/core/router.ts', invoke = router+'#invoke', caller = 'src/core/entry.ts'
const secure = 'src/secure/api.ts', store = secure+'#store', extra = 'src/extra/sink.ts', backfill = extra+'#backfill'
const rules = 'invaria.bindings.json'
const archive = {archive:{owner:'secure',binding:'secure#inbox',public:['store']}}
const jobs = {jobs:{owner:'extra',binding:'extra#queue',public:['backfill']}}
const policy = (entities,strict)=>({
  modules:{core:'src/core',secure:'src/secure',extra:'src/extra'},entities,
  uncertainty:{INTERNAL_CONTAINED:'warn',CROSS_BOUNDARY:'warn',CRITICAL_PROTECTED:'warn',[strict]:'block'}
})
const registration = name=>"import {store} from '../secure/api'; import {backfill} from '../extra/sink'; "+
  "import {invoke} from './router'; export function enter(){invoke("+name+")}"
const files = {
  'invaria.json':policy(archive,'INTERNAL_CONTAINED'),
  [router]:'export function invoke(cb){return cb()}',
  [secure]:'export const inbox = new Map(); export function store(){inbox.clear()}',
  [extra]:'export const queue = new Map(); export function backfill(){queue.clear()}',
  [caller]:registration('store')
}
const trial = (sources,check)=>fixture(sources,async(root,put)=>{
  const run = (name,args={},analysts)=>bus.dispatch(name,args,{root,analysts})
  await run('sync',{initFromRepo:true})
  const {id} = (await run('facts')).facts.uncertainties.find(u=>u.enclosing===invoke)
  const inspect = async()=>(await run('uncertainty inspect',{id})).uncertainty
  const approve = async()=>{
    const {reviewDigest,generationId} = await run('bindings preview')
    return run('bindings import',{reviewDigest,generationId})
  }
  const edges = async()=>(await run('model')).model.calls.filter(e=>e.uncertaintyId===id)
  return check({run,id,put,inspect,approve,edges})
})
const analysts = seen=>Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,analyze(context) {
  seen.push(structuredClone(context))
  const {targets} = context.issue.evidence.flow
  context.issue.evidence.flow.origins.length = 0
  return {effect:'call',targets,evidence:[invoke],complete:true,rationale:'A handler reached this slot.'}
}}]))

test('independent agreement on an open input stays partial and reopens when its caller changes',()=>
  trial(files,async({run,id,put,inspect,approve,edges})=>{
    const seen = [], pair = analysts(seen)
    const before = await inspect()
    assert.deepEqual([before.scopeBeforeResources,before.scope,before.action],
      ['INTERNAL_CONTAINED','CRITICAL_PROTECTED','block'])
    assert.deepEqual(before.entities,['archive'])
    const draft = await run('bindings generate',{ids:[id]},pair)
    assert.deepEqual(draft.counts,{partial:1})
    assert.equal(draft.items[0].rule.complete,false)
    assert.equal((await inspect()).status,'pending')
    await approve()
    assert.equal((await inspect()).status,'partial')
    assert.deepEqual(await edges(),[])
    put({[caller]:registration('backfill')})
    const refresh = ()=>run('sync',{reanalyze:true},pair)
    const next = await refresh()
    assert.deepEqual(next.stale,[id])
    assert.deepEqual(next.reanalysis.counts,{partial:1})
    const after = await inspect()
    assert.equal(after.status,'stale')
    assert.equal(after.astDigest,before.astDigest)
    assert.notEqual(after.evidence.flow.digest,before.evidence.flow.digest)
    assert.deepEqual(after.targetModules,['extra','secure'])
    assert.deepEqual(after.entities,['archive'])
    assert.equal(after.action,'block')
    assert.equal((await refresh()).reanalysis.total,0)
    assert.equal(seen.length,4)
    for (const [index,target] of [[0,store],[2,backfill]]) {
      const context = seen[index]
      assert.deepEqual(context,seen[index+1])
      assert.equal(context.truncated,false)
      assert.deepEqual(context.issue.evidence.flow.targets,[target])
      assert(context.issue.evidence.flow.origins.includes(caller+'#enter'))
      assert(!context.issue.resolution)
      assert(context.sources.some(s=>s.role==='flow-target' && s.symbol===target))
    }
    assert.deepEqual(await edges(),[])
  }))

test('partial or stale business routes and static inputs retain the strictest policy in either order',async()=>{
  for (const [entities,strict] of [[archive,'CROSS_BOUNDARY'],[jobs,'CROSS_BOUNDARY'],[archive,'INTERNAL_CONTAINED']]) {
    const rule = {id:'auxiliary',from:invoke,expression:'cb()',kind:'call',target:backfill,evidence:[invoke],
      complete:false,rationale:'A second handler is possible.'}
    await trial({...files,'invaria.json':policy(entities,strict),[rules]:{version:1,bindings:[rule]}},
      async({id,run,put,inspect,approve,edges})=>{
        await approve()
        for (const status of ['partial','stale']) {
          if (status==='stale') {
            put({[rules]:null})
            assert.deepEqual((await run('sync')).stale,[id])
          }
          const u = await inspect()
          assert.equal(u.status,status)
          assert.deepEqual(u.targetModules,['extra','secure'])
          assert.equal(u.scope,'CRITICAL_PROTECTED')
          assert.equal(u.action,'block')
          assert.equal((await run('model')).model.diagnostics.find(d=>d.uncertaintyId===id).action,'block')
          assert.deepEqual(await edges(),[])
        }
      })
  }
})

test('a changed argument withdraws an approved route without reviving it on restoration',async()=>{
  const entry = 'src/app/entry.go', target = 'src/app/handlers.go#first'
  const program = {
    [entry]:'package app\nfunc enter(){invoke(first)}',
    'src/app/router.go':'package app\nfunc invoke(cb func()){cb()}',
    'src/app/handlers.go':'package app\nfunc first(){}\nfunc next(){}'
  }
  for (const business of [true,false]) await fixture(program,async(root,put)=>{
    const run = (name,args={})=>bus.dispatch(name,args,{root})
    await run('sync')
    const {facts} = await run('facts')
    const u = facts.uncertainties.find(i=>i.enclosing==='src/app/router.go#invoke')
    assert.deepEqual(u.evidence.flow.targets,[target])
    const rationale = 'The reviewed application registers the first handler.'
    if (business) {
      put({[rules]:{version:1,bindings:[{id:'registered',from:u.enclosing,uncertaintyId:u.id,
        kind:'call',target,evidence:[u.enclosing],complete:true,rationale}]}})
      await run('bindings import')
    } else await run('uncertainty resolve',{id:u.id,to:target,rationale})
    const linked = async()=>(await run('model')).model.calls.some(e=>e.uncertaintyId===u.id && e.to===target)
    assert(await linked())
    put({[entry]:program[entry].replace('first','next')})
    assert.deepEqual((await run('sync')).stale,[u.id])
    assert(!await linked())
    put({[entry]:program[entry]})
    const restored = await run('sync',{full:true})
    assert(!await linked())
    assert.equal((await run('uncertainty inspect',{id:u.id})).uncertainty.status,'stale')
    assert.equal(restored.factsSha,(await run('sync')).factsSha)
  })
})

test('the target limit cannot hide a strict cross-module policy behind an unrelated owner',async()=>{
  const calls = count=>Array.from({length:count},(_,i)=>'function f'+i+'(){}').join('\n')+'\n'+
    registration('backfill').replace('invoke(backfill)',Array.from({length:count},(_,i)=>'invoke(f'+i+');').join('')+'invoke(backfill)')
  await trial({...files,'invaria.json':policy(archive,'CROSS_BOUNDARY'),[caller]:calls(63)},
    async({run,put,inspect,edges})=>{
      const full = await inspect()
      assert.equal(full.scope,'CROSS_BOUNDARY')
      assert.equal(full.action,'block')
      assert(full.evidence.flow.targets.includes(backfill))
      assert(!full.evidence.flow.truncated)
      put({[caller]:calls(64)})
      await run('sync')
      const clipped = await inspect()
      assert.equal(clipped.evidence.flow.truncated,true)
      assert.equal(clipped.evidence.flow.targets.length,64)
      assert(!clipped.evidence.flow.targets.includes(backfill))
      assert.equal(clipped.scope,'CRITICAL_PROTECTED')
      assert.deepEqual(clipped.entities,['archive'])
      assert.equal(clipped.action,'block')
      assert.deepEqual(await edges(),[])
    })
})

test('a clipped registration list still seals dependencies of an omitted module and bounds AI evidence',()=>
  trial({...files,[router]:"import {routes} from './registry'; export function invoke(){return routes['go']()}",
    'src/core/registry.ts':'export const routes = {}',
    [caller]:"export function available(){return true}",
    'src/core/helper.ts':"import {available} from './entry'; export function guard(){return available()}",
    ...Object.fromEntries(Array.from({length:130},(_,i)=>['src/core/r'+i+'.ts',
      "import {routes} from './registry'; import {store} from '../secure/api'; routes['go']=store"])),
    'src/core/z.ts':"import {routes} from './registry'; import {store} from '../secure/api'; "+
      "import {guard} from './helper'; if(guard()) routes['go']=store"
  },async({run,id,put,inspect,approve,edges})=>{
    const {evidence:{flow}} = await inspect()
    assert.equal(flow.truncated,true)
    assert.equal(flow.origins.length,128)
    assert.equal(flow.steps.length,64)
    assert.deepEqual(flow.targets,[store])
    assert(!flow.origins.includes('src/core/z.ts#<module>'))
    const seen = []
    const draft = await run('bindings generate',{ids:[id]},analysts(seen))
    assert.equal(seen[0].truncated,true)
    assert.deepEqual(draft.counts,{partial:1})
    assert(draft.items[0].rule.evidence.length<=64)
    await approve()
    assert.equal((await inspect()).status,'partial')
    put({[caller]:'export function available(){return false}'})
    const changed = await run('sync')
    assert.deepEqual(changed.stale,[id])
    const after = await inspect()
    assert.equal(after.status,'stale')
    assert.notEqual(after.evidence.flow.digest,flow.digest)
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
    assert.deepEqual(await edges(),[])
  }))

test('a repeated transfer may clip the evidence preview without concealing a new owner',async()=>{
  const fn = 'function use(){}; '
  for (const count of [64,65,257]) {
    await trial({...files, [caller]:fn+"import {invoke} from './router'; export function run(){"+
      'invoke(use);'.repeat(count)+'}', 'invaria.json':policy(archive,'CRITICAL_PROTECTED')},
    async({run,inspect})=>{
      const u = await inspect(), {flow} = u.evidence
      assert.deepEqual(flow.targets,[caller+'#use'])
      assert.equal(flow.steps.length,64)
      assert.equal(!!flow.previewOnly,count>64)
      assert.equal(u.scope,'INTERNAL_CONTAINED')
      assert.equal(u.action,'warn')
      assert.deepEqual(u.entities,[])
      const result = await run('effects',{start:invoke,view:'possible'})
      assert.equal(result.possibleTruncated,false)
      const {context} = (await run('bindings context',{ids:[u.id]})).items[0]
      if (count>64) assert.equal(context.truncated,true)
    })
  }
})

test('large independent citation sets preserve every byte and invalidate on a cited change',async()=>{
  const declarations = Object.fromEntries(Array.from({length:33},(_,i)=>['src/core/helper'+i+'.ts',
    'export function helper'+i+'(){}']))
  const code = Object.keys(declarations).map((file,i)=>"import {helper"+i+"} from './helper"+i+"';").join('\n')+
    "\nimport {invoke} from './router'; export function register(){"+
    Object.keys(declarations).map((file,i)=>'invoke(helper'+i+');').join('')+'}'
  await trial({...files,...declarations,[caller]:code},async({run,id,put,approve})=>{
    const readers = Object.fromEntries(['proposer','reviewer'].map(role=>[role,{id:role,analyze(context) {
      const targets = context.issue.evidence.flow.targets
      assert.equal(targets.length,33)
      return {effect:'call',targets,complete:true,rationale:'Registration is not execution.',
        evidence:role==='proposer'?targets:targets.map(id=>id.split('#')[0])}
    }}]))
    const draft = await run('bindings generate',{ids:[id]},readers)
    assert.deepEqual(draft.counts,{partial:1})
    const {evidence} = draft.items[0].rule
    assert(evidence.length<=64)
    assert(Object.keys(declarations).every(file=>evidence.includes(file)))
    await approve()
    const helper = Object.keys(declarations)[32]
    put({[helper]:declarations[helper]+'\n// A changed whole-file citation.'})
    assert.deepEqual((await run('sync')).stale,[id])
  })
})
