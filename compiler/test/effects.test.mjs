import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import * as fc from 'fast-check'
import { bus } from '../commands/index.mjs'
import { effects } from '../model/navigation.mjs'
import { fixture } from './helpers.mjs'

const client = root => (name,args={})=>bus.dispatch(name,args,{root})
const doc = 'src/archive/data.ts#documents'
const submit = 'src/client/submit.ts#Submit'
const publish = 'src/publishing/api.ts#Publish'

test('effects aggregates paths across languages, keeps reads apart, and pages one committed view',()=>fixture(
  'polyglot/hybrid',async root=>{
    const run = client(root)
    const first = await run('sync',{initFromRepo:true})
    const initial = await run('history')
    const {annotations} = bus.mcpTools().find(row=>row.name==='invaria_effects')
    assert.equal(annotations.readOnlyHint,true)
    for (const start of ['Checkout','Place']) {
      const args = {start,limit:1,generationId:first.generationId}
      const one = await run('invaria_effects',args)
      assert.equal(one.start,start==='Place'?'src/orders/terminal.cs#Place':'src/orders/checkout.py#Checkout')
      assert.equal(one.total,2)
      assert.equal(one.nextOffset,1)
      assert.equal(one.staticTruth,'true')
      assert.equal(one.staticComplete,true)
      const two = await run('effects',{...args,offset:one.nextOffset})
      assert.equal(two.nextOffset,undefined)
      const rows = [...one.items,...two.items]
      assert.deepEqual(rows.map(r=>r.kind).sort(),['read','write'])
      for (const item of rows) {
        assert.equal(item.owner,'inventory')
        assert.equal(item.entity,'stock')
        assert.equal(item.binding,'src/ledger/data.c#Stock')
        assert.equal(item.staticTruth,'true')
        assert.deepEqual(item.assumptions,[])
        assert.deepEqual(item.path.map(e=>e.to),['src/inventory/mod.rs#Reserve','src/inventory/api.cpp#Validate',
          'src/inventory/hold.c#Hold',item.binding])
        assert(item.path.every(e=>e.provenance==='static'))
        assert.equal(item.path.at(-1).kind,item.kind)
      }
      const short = await run('effects',{...args,binding:'stock',kind:'write',depth:3})
      assert.equal(short.truth,'unknown')
      assert.equal(short.truncated,true)
      assert.equal(short.total,0)
      assert.equal((await run('effects',{...args,kind:'write',depth:4})).total,1)
    }
    assert.equal((await run('effects',{start:'Available',kind:'write'})).truth,'false')
    assert.deepEqual(await run('history'),initial)
    await run('sync')
    await assert.rejects(run('effects',{start:'Place',generationId:first.generationId}),{code:'GENERATION_CHANGED'})
  }))

test('an open dispatch, partial binding, approval and expiry stay in separate views',()=>fixture(
  'bindings',async(root,put)=>{
    const run = client(root)
    const read = file=>fs.readFileSync(path.join(root,file),'utf8')
    const config = 'invaria.bindings.json', settings = 'src/client/settings.ts'
    const declaration = JSON.parse(read(config))
    const query = view=>run('effects',{start:'Guard',kind:'write',binding:'documents',...(view && {view})})
    await run('sync',{initFromRepo:true})
    const {id} = (await run('uncertainties')).items[0]
    const advance = async complete=>{
      declaration.bindings[0].complete = complete
      put({[config]:declaration})
      const {reviewDigest,generationId} = await run('bindings preview')
      return run('bindings import',{reviewDigest,generationId})
    }
    for (const status of ['pending','partial']) {
      if (status==='partial') await advance(false)
      const confirmed = await query()
      assert.equal(confirmed.truth,'unknown')
      assert.equal(confirmed.total,0)
      assert.equal(confirmed.counts.frontiers,1)
      const [f] = (await query('frontiers')).items
      assert.equal(f.id,id)
      assert.equal(f.status,status)
      assert.equal(f.path[0].to,submit)
      const [candidate] = (await query('possible')).items
      assert.equal(candidate.binding,doc)
      assert.deepEqual(candidate.hypotheses,[id])
      assert.equal(candidate.path[1].provenance,'candidate')
      assert.equal(candidate.truth,'unknown')
      assert.equal(candidate.staticTruth,'unknown')
      assert.equal((await run('trace',{start:'Guard',end:'documents'})).connected,false)
    }
    await advance(true)
    const accepted = await query()
    assert.equal(accepted.truth,'true')
    assert.equal(accepted.staticTruth,'unknown')
    assert.equal(accepted.complete,true)
    assert.equal(accepted.staticComplete,false)
    assert.deepEqual(accepted.items[0].assumptions,[id])
    assert.equal(accepted.items[0].path[1].bindingId,'document-submit')
    assert.equal(accepted.items[0].path[1].provenance,'human')
    assert.equal(accepted.items[0].path[1].to,publish)
    assert.equal((await query('assumptions')).items[0].id,id)
    assert.equal((await query('possible')).total,0)
    put({[settings]:read(settings).replace('Publish','Save')})
    assert.deepEqual((await run('sync')).stale,[id])
    assert.equal((await query()).truth,'unknown')
    assert.equal((await query('frontiers')).items[0].status,'stale')
    assert.equal((await query('assumptions')).total,0)
    assert(!(await query('possible')).items[0].path.some(e=>e.bindingId))
    assert.equal((await run('facts')).facts.calls.some(e=>e.uncertaintyId),false)
  }))

test('a shorter reviewed path cannot hide an independent static witness, including through a cycle',()=>fixture({
  'src/run.ts':`const store = new Map()
function save(){store.set('x',1)}
function outer(){inner()}
function inner(){outer();save()}
export function run(cb){cb();outer()}`
},async root=>{
  const run = client(root)
  await run('sync')
  const [{id}] = (await run('uncertainties')).items
  await run('uncertainty resolve',{id,to:'src/run.ts#save',actor:'ai',rationale:'Test reviewed path'})
  const answer = await run('effects',{start:'run'})
  assert.equal(answer.total,1)
  const [witness] = answer.items
  assert.equal(witness.staticTruth,'true')
  assert.deepEqual(witness.assumptions,[])
  assert.equal(witness.path.length,4)
  assert.equal(witness.shorterPath.length,2)
  assert.equal(witness.shorterPath[0].provenance,'ai')
  assert.equal(witness.shorterPath[0].uncertaintyId,id)
  const bounded = await run('effects',{start:'run',depth:2})
  assert.equal(bounded.truth,'true')
  assert.equal(bounded.staticTruth,'unknown')
  assert.deepEqual(bounded.items[0].assumptions,[id])
  assert.equal((await run('effects',{start:'save'})).items[0].path.length,1)
}))

test('only reachable gaps prevent a negative answer; a dismissal is an assumption',()=>fixture({
  'src/a.ts':'export function idle(){}\nexport function x(cb){cb()}\nexport const shared=new Map()',
  'src/b.ts':'export function idle(){}\nexport const shared=new Map()',
  'src/bad.ts':'export function broken(',
  'src/raw.xyz':'opaque'
},async root=>{
  const run = client(root)
  await run('sync')
  await assert.rejects(run('effects',{start:'idle'}),{code:'UNKNOWN_TARGET'})
  for (const binding of ['missing','shared','x','src/b.ts'])
    await assert.rejects(run('effects',{start:'x',binding}),{code:'UNKNOWN_TARGET'})
  assert.equal((await run('effects',{start:'src/a.ts#idle'})).staticTruth,'false')
  for (const file of ['src/a.ts','src/bad.ts','src/raw.xyz']) {
    const answer = await run('effects',{start:file})
    assert.equal(answer.staticTruth,'unknown')
    assert.equal(answer.truth,'unknown')
    assert.equal(answer.counts.frontiers,1)
  }
  const [{id}] = (await run('effects',{start:'x',view:'frontiers'})).items
  await run('uncertainty dismiss',{id,rationale:'Test assumption'})
  const x = await run('effects',{start:'x'})
  assert.equal(x.truth,'false')
  assert.equal(x.staticTruth,'unknown')
  assert.equal(x.counts.assumptions,1)
}))

test('a single reviewed operation can have independent owners and exact L1 findings',()=>fixture({
  'invaria.json':{modules:{api:'src/api',products:'src/products',tracking:'src/tracking'},
    entities:{prices:{binding:'products#offers',owner:'products',public:['apply']},
      history:{binding:'tracking#events',owner:'tracking',public:['record']}}},
  'src/products/core.js':'export const offers = new Map(); export function apply(){ offers.clear() }',
  'src/tracking/core.js':'export const events = new Map(); export function record(){ events.clear() }',
  'src/api/api.js':'export function post(hook){hook()}'
},async root=>{
  const run = client(root)
  const from = 'src/api/api.js#post'
  await run('sync',{initFromRepo:true})
  const [{id}] = (await run('uncertainties')).items
  const accesses = ['src/products/core.js#offers','src/tracking/core.js#events'].map(binding=>({from,binding,kind:'write'}))
  await run('uncertainty resolve',{id,supplementalFacts:{accesses},actor:'human',rationale:'Exercise two ownership rules'})
  const {items} = await run('effects',{start:'post'})
  assert.equal(items.length,2)
  assert.deepEqual(items.map(i=>i.owner).sort(),['products','tracking'])
  for (const row of items) {
    assert.equal(row.path.length,1)
    assert.equal(row.path[0].provenance,'human')
    assert.equal(row.path[0].uncertaintyId,id)
    assert.equal(row.staticTruth,'unknown')
    assert.equal(row.diagnosticCount,1)
    const {diagnostic} = await run('explain',{id:row.diagnostics[0].id})
    assert.equal(diagnostic.rule,'OWNER_WRITE')
    assert.equal(diagnostic.entity,row.entity)
    assert.equal(diagnostic.uncertaintyId,id)
  }
  const [local] = (await run('effects',{start:'record'})).items
  assert.equal(local.staticTruth,'true')
  assert.equal(local.diagnostics,undefined)
  await run('uncertainty reopen',{id,rationale:'Withdraw both accepted writes'})
  assert.equal((await run('effects',{start:'post'})).truth,'unknown')
  assert.equal((await run('effects',{start:'post',view:'possible'})).total,0)
}))

test('ENTRY_SCOPE is attributed only to the path from the unauthorized entry',()=>fixture({
  'invaria.json':{modules:{state:'src/state'},
    entities:{data:{binding:'state#data',owner:'state',public:['save']},
      queue:{binding:'state#queue',owner:'state',public:['notify']}}},
  'src/state/api.ts':`export const data = new Map()
export const queue = new Map()
export function save(){ data.clear() }
export function notify(){ queue.clear();save() }`
},async root=>{
  const run = client(root)
  await run('sync',{initFromRepo:true})
  const notify = await run('effects',{start:'notify'})
  assert.equal(notify.items.find(i=>i.entity==='data').diagnostics[0].rule,'ENTRY_SCOPE')
  assert(!notify.items.find(i=>i.entity==='queue').diagnostics)
  assert(!(await run('effects',{start:'save'})).items[0].diagnostics)
  assert.equal((await run('effects',{start:'notify',kind:'write',binding:'data',depth:1})).truth,'unknown')
}))

test('a partial proposal is hypothetical and its withdrawn targets stay withdrawn',()=>fixture({
  'src/client.js':'export function invoke(cb){cb()}',
  'src/store.js':'const items = new Map(); export function save(){items.clear()}',
  'src/config.json':'{"version":1}',
  'invaria.bindings.json':{version:1,bindings:[{id:'callback',from:'src/client.js#invoke',
    expression:'cb()',kind:'call',target:'src/store.js#save',complete:false,evidence:['src/config.json'],
    rationale:'A handler might have been registered'}]}
},async(root,put)=>{
  const run = client(root)
  await run('sync')
  const {reviewDigest,generationId} = await run('bindings preview')
  await run('bindings import',{reviewDigest,generationId})
  const query = ()=>run('effects',{start:'invoke',view:'possible'})
  const first = await query()
  assert.equal(first.truth,'unknown')
  assert.equal(first.counts.confirmed,0)
  assert.equal(first.total,1)
  assert.equal(first.items[0].path[0].provenance,'candidate')
  assert.equal(first.items[0].path[0].bindingId,'callback')
  assert.equal(first.items[0].path[0].status,'partial')
  put({'src/config.json':'{"version":2}'})
  await run('sync')
  assert.equal((await query()).total,0)
  assert.equal((await run('effects',{start:'invoke',view:'frontiers'})).items[0].status,'stale')
}))

test('the full candidate set is searchable past the preview, even behind another dispatch',()=>fixture({
  'src/root.ts':"import * as ns from './ops.ts'; export function enter(op){ns[op]()}",
  'src/ops.ts':"import * as ns from './other.ts'; export function route(op){ns[op]()}",
  'src/other.ts':Array.from({length:20},(_,i)=>`export function a${i}(){}`).join('\n')+
    '\nconst index = new Map(); export function zzz(){index.set(1,2)}'
},async root=>{
  const run = client(root)
  await run('sync')
  const next = (await run('effects',{start:'route',view:'frontiers'})).items[0]
  assert.equal(next.candidateCount,21)
  assert(next.candidates.length<next.candidateCount)
  const args = {start:'enter',view:'possible',kind:'write'}
  const before = await run('effects',{...args,depth:2})
  assert.equal(before.total,0)
  assert.equal(before.possibleTruncated,true)
  const result = await run('effects',{...args,depth:3})
  assert.equal(result.truth,'unknown')
  assert.equal(result.total,1)
  assert.equal(result.items[0].binding,'src/other.ts#index')
  assert.equal(result.items[0].hypotheses.length,2)
  assert.deepEqual(result.items[0].path.map(e=>e.provenance),['candidate','candidate','static'])
  assert.equal((await run('effects',{start:'enter'})).total,0)
}))

test('passing a callback, returning a reference, and candidate value roles never imply execution',()=>fixture({
  'src/code.ts':`const state = new Map()
function retain(fn){ return fn }
export function work(){state.set(1,2)}
export function pass(){retain(work)}
export function dispatch(fn){fn()}
function relay(fn){dispatch(fn)}
export function enter(){relay(work)}`
},async root=>{
  const run = client(root)
  await run('sync')
  const {projection:p} = await run('projection')
  assert(p.references.some(e=>e.to==='src/code.ts#work'))
  assert.equal((await run('effects',{start:'pass'})).total,0)
  assert.equal((await run('effects',{start:'pass',view:'possible'})).total,0)
  // A cutoff in the static prefix can hide an invocation just like one
  // beyond it. In particular relay -> dispatch is still a static call.
  const args = {start:'enter',view:'possible',kind:'write'}
  for (const depth of [1,2,3]) {
    const prefix = await run('effects',{...args,depth})
    assert.equal(prefix.truth,'unknown')
    assert.equal(prefix.total,0)
    assert.equal(prefix.possibleTruncated,true)
  }
  const full = await run('effects',{...args,depth:4})
  assert.equal(full.possibleTruncated,false)
  assert.equal(full.truth,'unknown')
  assert.equal(full.counts.confirmed,0)
  assert.deepEqual(full.items[0].path.map(e=>e.provenance),['static','static','candidate','static'])
  for (const role of ['invoke','argument','decorate','receiver']) {
    // Replay the same L2 candidate IDs under different transport roles.
    const projection = structuredClone(p)
    const u = projection.uncertainties.find(i=>i.enclosing==='src/code.ts#dispatch')
    u.evidence.flow = {targets:['src/code.ts#work'],role,open:true,truncated:true}
    assert.equal(effects(projection,{start:'dispatch'}).total,0)
    const trial = effects(projection,{start:'dispatch',view:'possible'})
    assert.equal(trial.total,role==='invoke'?1:0)
    assert.equal(effects(projection,{start:'dispatch',view:'frontiers'}).items[0].flowTruncated,true)
  }
}))

test('a receiver identifies a candidate resource without inferring the operation from a method name',()=>fixture({
  'src/main.py':'state={}\ndef use(s): s.opaque(2)\ndef run(): use(state)'
},async root=>{
  const run = client(root)
  await run('sync')
  const {projection:p} = await run('projection')
  const binding = 'src/main.py#state'
  const args = {start:'run',binding}
  const frontier = (await run('effects',{...args,view:'frontiers'})).items.find(f=>f.flowRole==='receiver')
  assert(frontier.candidates.includes(binding))
  assert.equal((await run('effects',args)).truth,'unknown')
  assert.equal((await run('effects',{...args,view:'possible'})).total,0)
  // Simulate explicit access bounds supplied by an independent language plug-in.
  for (const effectBound of ['unknown-effect','may-escape','may-read','may-write']) {
    const projection = structuredClone(p)
    const issue = projection.uncertainties.find(u=>u.id===frontier.id)
    issue.subject = {kind:'access',effectBound}
    const possible = effects(projection,{...args,view:'possible'})
    const kinds = ['may-read','may-write'].includes(effectBound) ? [effectBound.slice(4)] : []
    assert.deepEqual(possible.items.map(item=>item.kind),kinds)
    assert.equal(possible.truth,'unknown')
    assert.equal(possible.counts.confirmed,0)
  }
}))

test('shortest per-target paths agree with exhaustive walks on small cyclic graphs',()=>{
  const file = 'src/graph', site = {file,line:1,column:1}
  const fn = i=>file+'#f'+i, resource = i=>file+'#s'+i
  const symbols = Array.from({length:6},(_,i)=>[
    {file,id:fn(i),kind:'function'},{file,id:resource(i),kind:'state'}]).flat()
  const point = fc.integer({min:0,max:5})
  const input = fc.record({a:point,b:point,kind:fc.constantFrom('call','call','call','reference','read','write'),
    status:fc.constantFrom('static','resolved','pending','dismissed','stale')})
  fc.assert(fc.property(fc.array(input,{minLength:4,maxLength:32}),point,(graph,root)=>{
    const p = {files:[{file}],topology:{modules:[{id:'graph',files:[file]}]},entities:[],symbols,
      uncertainties:[],calls:[],accesses:[],references:[],diagnostics:[]}
    for (const [i,{a,b,status,kind}] of graph.entries()) {
      const id = 'u'+i, enclosing = fn(a), call = kind==='call'
      const edge = {...site,from:enclosing,...(status==='resolved'?{uncertaintyId:id,provenance:'ai'}:{provenance:'static'})}
      if (kind==='reference') { p.references.push({...edge,to:fn(b)}); continue }
      if (['static','resolved'].includes(status)) {
        if (call) p.calls.push({...edge,to:fn(b)})
        else p.accesses.push({...edge,kind,binding:resource(b)})
      }
      if (status!=='static') p.uncertainties.push({id,site,enclosing,status,evidence:{candidates:[]},
        subject:{kind:call?'call':'access',effectBound:'may-'+kind,targetSymbol:call?fn(b):resource(b)}})
    }
    for (let depth=1;depth<=5;depth++) {
      // Enumerate every bounded walk directly in the input graph, with no
      // visited set or shared indexes from the production search.
      const best = [new Map(),new Map(),new Map()]
      function walk(at,length,mode) {
        if (length>=depth) return
        for (const {a,b,status,kind} of graph) {
          if (a!==at || status==='dismissed' || kind==='reference') continue
          const source = Math.max(mode,status==='static'?0:status==='resolved'?1:2)
          if (kind==='call') walk(b,length+1,source)
          else {
            const hits = best[source], key = kind+resource(b)
            hits.set(key,Math.min(length+1,hits.get(key) ?? Infinity))
          }
        }
      }
      walk(root,0,0)
      for (const view of ['confirmed','possible']) {
        const result = effects(p,{start:fn(root),view,depth,limit:50})
        const expected = view==='possible' ? new Set(best[2].keys()) : new Set([...best[0].keys(),...best[1].keys()])
        assert.equal(result.items.length,expected.size)
        for (const {kind,binding,path,shorterPath,staticTruth} of result.items) {
          const key = kind+binding
          assert(expected.delete(key))
          assert.equal(path.length,view==='possible'?best[2].get(key):best[0].get(key) ?? best[1].get(key))
          assert.equal(staticTruth,view==='confirmed' && best[0].has(key)?'true':'unknown')
          if (view==='confirmed' && best[1].get(key)<best[0].get(key)) assert.equal(shorterPath.length,best[1].get(key))
          assert.equal(path[0].from,fn(root))
          assert.equal(path.at(-1).to,binding)
          for (let i=1;i<path.length;i++) assert.equal(path[i].from,path[i-1].to)
        }
      }
    }
  }),{seed:27902,numRuns:500})
})

test('a missing named import cannot execute unrelated search suggestions',()=>fixture({
  'src/lib.ts':"export const data = new Map(); export function other(){ data.clear() }",
  'src/api.ts':"import {missing} from './lib'; export function run(){ missing() }"
},async root=>{
  const run = client(root)
  await run('sync')
  const {facts} = await run('facts')
  const u = facts.uncertainties.find(x=>x.enclosing.endsWith('#run'))
  assert(u.evidence.candidates.some(c=>c.symbolId.endsWith('#other')))
  const request={id:u.id,actor:'ai',rationale:'The only function in the file is a search result.'}
  await assert.rejects(run('uncertainty resolve',{...request,to:'src/lib.ts#other'}),{code:'HUMAN_REQUIRED'})
  await assert.rejects(run('uncertainty dismiss',request),{code:'HUMAN_REQUIRED'})
  const answer = await run('effects',{start:'run',kind:'write',view:'possible'})
  assert.equal(answer.total,0)
  assert.equal(answer.truth,'unknown')
  assert.equal(answer.counts.frontiers,1)
}))

test('operation grouping keeps distinct terminal uses across pages, modes and repeated calls',()=>fixture({
  'src/log.py':`state = {}
def update(code):
    if code == 'skip': return
    state[0]=1
    state[1]=2
def loop():
    update('write')
    update('write')
def later():
    state[2]=3
    yield 1
    state[3]=4
def skip(): update('skip')
`
},async root=>{
  const run=client(root)
  const initial=await run('sync')
  const opts={start:'loop',kind:'write',binding:'state',generationId:initial.generationId}
  const grouped=await run('effects',opts)
  assert.equal(grouped.total,1)
  const query={...opts,groupBy:'operation',limit:1}
  const first=await run('invaria_effects',query)
  assert.equal(first.total,2)
  assert.equal(first.counts.static,2)
  assert.deepEqual(first.items[0],grouped.items[0])
  const last=await run('effects',{...query,offset:first.nextOffset})
  assert.equal(last.nextOffset,undefined)
  assert.equal(last.items[0].path.at(-1).line,5)
  assert.equal(last.items[0].path.at(-1).conditions[0].known,true)
  assert.deepEqual(await run('effects',opts),grouped)
  const deferred = await run('effects',{...query,start:'later',view:'deferred',limit:4})
  assert.equal(deferred.total,2)
  assert.equal(deferred.counts.confirmed,0)
  assert(deferred.items.every(i=>i.consumption==='sync' && i.truth==='unknown'))
  assert.equal((await run('effects',{...query,start:'skip'})).truth,'false')
  await assert.rejects(run('effects',{...query,groupBy:'other'}))
}))
