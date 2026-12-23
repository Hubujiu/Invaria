import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {businessContext} from '../core/business.mjs'
import {fixture} from './helpers.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const cfg='invaria.bindings.json', manifest='src/client/site profile.json'
const data={revision:'test-0',resource:'local-bucket-label'}
const other={revision:'test-1',resource:'local-bucket-label'}
const start='src/client/submit.ts#Submit', api='src/publishing/api.ts'
const publish=api+'#Publish',save=api+'#Save',guard='src/client/guard.ts#Guard'
const rationale='Reviewed these destinations against the current deployment.'
const answer=(edit={})=>({effect:'call',targets:[publish,save],complete:true,evidence:[guard],rationale,...edit})
const roles=fn=>Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,analyze:c=>fn(c,id)}]))
const selector={symbol:start,files:[manifest]}
const doc=(bindings=[],reviewFiles=[selector])=>({version:1,bindings,reviewFiles})
const human={code:'HUMAN_REQUIRED'}, invalid={code:'INVALID_RESOLUTION'}
const fixtureWithFiles=(body,setup={})=>()=>fixture('bindings',async(root,put)=>{
  const read=p=>JSON.parse(fs.readFileSync(path.join(root,p),'utf8'))
  const manual=read(cfg).bindings
  put({[cfg]:doc(),[manifest]:data,...setup})
  const requests=[]
  const analysts=roles((context,id)=>{requests.push({id,context});return answer()})
  const ask=(cmd,args={},options={})=>pool.run(()=>bus.dispatch(cmd,args,{root,analysts,...options}))
  const sync=async(changes={},args={},opts)=>{put(changes);return ask('sync',args,opts)}
  await sync({},{initFromRepo:true})
  const facts=async(variant='default')=>(await ask('facts',{variant})).facts
  const inspect=async id=>(await ask('uncertainty inspect',{id})).uncertainty
  const issue=async(variant='default')=>(await facts(variant)).uncertainties.find(u=>u.enclosing===start)
  const {id}=await issue()
  const approve=async(actor='human')=>{
    const {generationId,reviewDigest}=await ask('bindings preview')
    return ask('bindings import',{generationId,reviewDigest},{actor})
  }
  const decide=(id,actor='human')=>ask('uncertainty resolve',{id,to:publish,rationale},{actor})
  await body({ask,sync,facts,inspect,issue,id,approve,decide,requests,manual,read,put})
})

test('local review files seal a generated draft without exposing deployment data or changing L2',
  fixtureWithFiles(async({ask,id,requests,read,inspect,approve,sync,facts})=>{
    const initial=await facts(), u=await inspect(id)
    assert.equal(u.localReview.files,1)
    assert.equal(u.localReview.missing,0)
    assert(!initial.uncertainties.find(x=>x.id===id).localReview)
    const frontier=await ask('effects',{view:'frontiers',start})
    assert.deepEqual(frontier.items.find(e=>e.id===id).localReview,u.localReview)
    assert(!JSON.stringify(frontier).includes(manifest))
    const {items:[job]}=await ask('bindings context',{ids:[id]})
    assert.deepEqual(job.localReview,u.localReview)
    assert(!job.context.truncated)
    const gen=await ask('bindings generate',{ids:[id]})
    assert.deepEqual(gen.counts,{partial:1})
    assert.equal(gen.items[0].rule.complete,false)
    assert(gen.items[0].coverageGaps.includes('local-review'))
    assert.deepEqual((await ask('bindings reviews')).items[0].coverageGaps,gen.items[0].coverageGaps)
    assert(!('coverageGaps' in gen.items[0].rule))
    assert.deepEqual(read(cfg).reviewFiles,[selector])
    assert.deepEqual(requests.map(r=>r.id).sort(),['proposer','reviewer'])
    for(const {context} of requests) {
      assert.deepEqual(context,job.context)
      for(const term of [data.resource,data.revision,manifest,u.localReview.digest]) assert(!JSON.stringify(context).includes(term))
    }
    const preview=await ask('bindings preview')
    assert.deepEqual(preview.reviewFiles,[{...selector,variant:'default',missing:[],known:true}])
    assert.deepEqual(preview.items[0].localReview,u.localReview)
    await approve('ai')
    assert.equal((await inspect(id)).status,'partial')
    assert.deepEqual(await facts(),initial)
    const changed=await sync({[manifest]:other},{reanalyze:true})
    assert.deepEqual(changed.stale,[id])
    assert.deepEqual(changed.reanalysis.counts,{partial:1})
    assert.equal((await inspect(id)).resolution.staleReason,'business-evidence-changed')
    assert.equal(requests.length,4)
    assert.deepEqual(requests[0].context,requests[2].context)
    assert.notEqual(changed.reanalysis.items[0].rule.analysis.basisDigest,gen.items[0].rule.analysis.basisDigest)
    assert.equal((await sync({},{reanalyze:true})).reanalysis.total,0)
    assert.equal((await inspect(id)).status,'stale')
    assert(!(await ask('model')).model.calls.some(c=>c.uncertaintyId===id))
  }))

test('a file can protect a target even if it is absent from the hand-written business evidence',
  fixtureWithFiles(async({id,ask,sync,approve,inspect,manual,requests})=>{
    const config=doc(manual,[{...selector,symbol:publish}])
    await sync({[cfg]:config})
    const {items:[p]}=await ask('bindings preview')
    assert(p.humanRequired)
    await assert.rejects(approve('ai'),human)
    await approve()
    assert.equal((await inspect(id)).status,'resolved')
    const changed=await sync({[manifest]:other},{reanalyze:true})
    assert.deepEqual(changed.stale,[id])
    assert.equal(changed.reanalysis.items[0].manual,true)
    assert.equal(changed.reanalysis.written,false)
    assert.equal(requests.length,2)
    assert.equal((await inspect(id)).resolution.staleReason,'business-evidence-changed')
    await sync({[manifest]:data})
    assert.equal((await inspect(id)).status,'stale')
    assert(!(await ask('model')).model.calls.some(c=>c.uncertaintyId===id))
  }))

test('direct and archived decisions bind to the local files on the committed variant',
  fixtureWithFiles(async({id,ask,sync,inspect,decide,issue,read})=>{
    const otherId=(await issue('alternate')).id
    await assert.rejects(decide(id,'ai'),human)
    await decide(id)
    await decide(otherId)
    assert(!(await inspect(otherId)).localReview)
    const archive='approved.json'
    await ask('resolutions export',{file:archive})
    const changed=await sync({[manifest]:other})
    assert.deepEqual(changed.stale,[id])
    assert.equal((await inspect(otherId)).status,'resolved')
    assert.equal((await inspect(id)).resolution.staleReason,'evidence-changed')
    await sync({[manifest]:data})
    assert.equal((await inspect(id)).status,'stale')
    await ask('uncertainty reopen',{id,rationale})
    await sync({[manifest]:other})
    await assert.rejects(ask('resolutions import',{file:archive}),{code:'RESOLUTION_CONFLICT'})
    const exported=read(archive)
    await fixtureWithFiles(async({ask,sync,put})=>{
      put({[archive]:exported})
      await assert.rejects(ask('resolutions import',{file:archive}),{code:'STALE_RESOLUTION'})
      assert(!(await ask('model',{variant:'alternate'})).model.calls.some(c=>c.uncertaintyId===otherId))
      await sync({[manifest]:data})
      const imported=await ask('resolutions import',{file:archive})
      assert.deepEqual(imported.change.imported.sort(),[id,otherId].sort())
    },{'invaria.analysis.json':{ecmascript:{variants:{alternate:{}}}},[manifest]:other})()
  },{'invaria.analysis.json':{ecmascript:{variants:{alternate:{}}}}}))

test('a cited guard is part of the human review even when it is neither a target nor the caller',
  fixtureWithFiles(async({id,ask,sync,approve,inspect,manual})=>{
    await sync({[cfg]:doc(manual,[{...selector,symbol:guard}])})
    const {items:[item]}=await ask('bindings preview')
    assert.equal(item.localReview.files,1)
    assert(item.humanRequired)
    await assert.rejects(approve('ai'),human)
    await approve()
    assert.deepEqual((await inspect(id)).localReview,item.localReview)
    const assumptions=await ask('effects',{view:'assumptions',start})
    assert.deepEqual(assumptions.items.find(e=>e.id===id).localReview,item.localReview)
    assert.equal((await sync({})).stale.length,0)
    assert.deepEqual((await sync({[manifest]:other})).stale,[id])
    assert.equal((await inspect(id)).resolution.staleReason,'business-evidence-changed')
    await sync({[manifest]:null})
    await assert.rejects(approve(),invalid)
  }))

test('a target suggested by one reader still restarts both readers after a local change',
  fixtureWithFiles(async({ask,id,sync,inspect})=>{
    await sync({[cfg]:doc([],[{...selector,symbol:guard}])})
    const votes=[]
    const analysts=roles((context,role)=>{
      votes.push(context)
      return answer({targets:[role==='proposer'?guard:publish],evidence:[start]})
    })
    const {items:[job]}=await ask('bindings context',{ids:[id]})
    assert.equal(job.localReview.files,1)
    assert(!job.context.issue.localReview)
    const gen=await ask('bindings generate',{ids:[id]},{analysts})
    assert.deepEqual(gen.counts,{disputed:1})
    assert.deepEqual(gen.items[0].localReview,job.localReview)
    assert.equal((await sync({},{reanalyze:true},{analysts})).reanalysis.total,0)
    const {reanalysis}=await sync({[manifest]:other},{reanalyze:true},{analysts})
    assert.deepEqual(reanalysis.counts,{disputed:1})
    assert.equal(reanalysis.written,false)
    assert.equal(votes.length,4)
    assert.deepEqual(votes[3],votes[0])
    assert.equal((await inspect(id)).status,'pending')
  }))

test('a whole-file citation on one negative vote retains its local conditions independently of excerpts',
  fixtureWithFiles(async({ask,inspect,sync})=>{
    const plugin={id:'fw-change',kind:'framework',version:'1',languages:['lang-ecmascript'],imports:['change'],
      rules:[{match:{kind:'call-anchor',module:'change',chain:['write']},emit:{kind:'write',domain:'sql',name:'$arg0'}}]}
    const file='src/client/change.ts', entry=file+'#send', unused=file+'#unrelated'
    const src="import {write} from 'change'\nexport function send(name){write(name)}\nexport function unrelated(){return 0}"
    await sync({[file]:src,'plugin.json':plugin,[cfg]:doc([],[{...selector,symbol:unused}])})
    await ask('plugin install',{source:'plugin.json'})
    const votes=[]
    const analysts=roles((ctx,role)=>{
      votes.push(ctx)
      return answer({effect:'no-write',complete:false,targets:[],evidence:[role==='reviewer'?file:entry]})
    })
    const initial=await ask('bindings generate',{effect:'may-write'},{analysts})
    assert.deepEqual(initial.counts,{'no-write':1})
    const [{id,localReview}]=initial.items
    assert(!votes[0].sources.some(s=>s.symbol===unused))
    assert.equal(localReview.files,1)
    const next=async change=>(await sync(change,{reanalyze:true},{analysts})).reanalysis
    assert.equal((await next({})).total,0)
    assert.deepEqual((await next({[manifest]:other})).counts,{'no-write':1})
    assert.deepEqual((await next({[file]:src.replace('return 0','return 1')})).counts,{'no-write':1})
    assert.equal((await next({})).total,0)
    assert.equal(votes.length,6)
    assert.deepEqual(votes[5],votes[0])
    assert.equal((await inspect(id)).status,'pending')
  }))

test('a missing file cannot close a position, and an unrecognized selector is reported',
  fixtureWithFiles(async({ask,id,inspect,decide,sync})=>{
    const typo={symbol:'src/missing.ts#Missing',files:[manifest]}
    await sync({[manifest]:null,[cfg]:doc([],[selector,typo])})
    assert.equal((await inspect(id)).localReview.missing,1)
    const {reviewFiles}=await ask('bindings preview')
    assert.deepEqual(reviewFiles.map(r=>[r.known,r.missing]),[[true,[manifest]],[false,[manifest]]])
    await assert.rejects(decide(id),invalid)
    await assert.rejects(ask('uncertainty dismiss',{id,rationale}),invalid)
    await sync({[manifest]:data})
    await decide(id)
    // Removing a requirement must not revive an approval from a prior configuration.
    assert.deepEqual((await sync({[cfg]:doc([],[])})).stale,[id])
    await sync({[cfg]:doc()})
    assert.equal((await inspect(id)).status,'stale')
  }))

test('fresh local inputs retry inconclusive opinions without repeated publication or leakage of local text',
  fixtureWithFiles(async({id,ask,sync,requests,inspect})=>{
    const votes=[]
    const analysts=roles(c=>{
      votes.push(c)
      return answer({targets:[],effect:'unknown',complete:false})
    })
    const initial=await ask('bindings generate',{ids:[id]},{analysts})
    assert.deepEqual(initial.counts,{abstained:1})
    const next=changes=>sync(changes,{reanalyze:true},{analysts})
    assert.equal((await next({})).reanalysis.total,0)
    assert.equal((await next({'src/client/other.json':other})).reanalysis.total,0)
    assert.deepEqual((await next({[manifest]:other})).reanalysis.counts,{abstained:1})
    assert.equal(votes.length,4)
    assert.deepEqual(votes[0],votes[3])
    assert.equal((await next({})).reanalysis.total,0)
    assert.equal((await inspect(id)).status,'pending')
    assert.deepEqual(requests,[])
  }))

test('a local-only source file stays out of all retrieval routes, including its own issue',
  fixtureWithFiles(async({id,ask,sync,requests})=>{
    const settings='src/client/settings.ts'
    await sync({[cfg]:doc([],[{...selector,files:[settings]}])})
    const {items:[item]}=await ask('bindings context',{ids:[id]})
    assert(item.context.truncated)
    assert(!item.context.sources.some(s=>s.file===settings))
    await ask('bindings generate',{ids:[id],dryRun:true})
    assert.equal(requests.length,2)
    assert(requests.every(r=>!r.context.sources.some(s=>s.file===settings)))
    await sync({[cfg]:doc([],[{...selector,files:[api]}])})
    const omitted=await ask('bindings generate',{ids:[id],dryRun:true})
    assert.equal(omitted.items[0].reason,'AI_INVALID_CONTEXT')
    assert.equal(requests.length,2)
    await sync({[cfg]:doc([],[{...selector,files:[start.split('#')[0]]}])})
    const skipped=await ask('bindings generate',{ids:[id]})
    assert.deepEqual(skipped.counts,{failed:1})
    assert.equal(skipped.items[0].reason,'AI_INVALID_CONTEXT')
    assert.equal(requests.length,2)
  }))

test('an excluded implementation in a multi-hop argument step never reaches either reader',
  fixtureWithFiles(async({ask,sync,facts,requests})=>{
    const flow='src/client/flow.ts', target='src/client/writer.ts'
    await sync({[flow]:`import {change} from './writer'
export function apply(cb){cb()}
function relay(fn){apply(fn)}
export function run(){relay(change)}`,
      [target]:'export function change(){}',
      [cfg]:doc([],[{symbol:flow+'#apply',files:[target]}])})
    const u=(await facts()).uncertainties.find(u=>u.enclosing===flow+'#apply')
    assert.deepEqual(u.evidence.flow.targets,[target+'#change'])
    const generated=await ask('bindings generate',{ids:[u.id],dryRun:true})
    assert.equal(generated.items[0].reason,'AI_INVALID_CONTEXT')
    assert.equal(requests.length,0)
  }))

test('selector files are existing snapshot keys, never a new source or an executable selector',()=>{
  const check=rows=>businessContext(JSON.stringify(doc([],rows)))
  check([selector,{...selector,variant:'prod'}])
  const bad={code:'INVALID_BINDINGS'}
  for(const value of ['', ' ', '../elsewhere','src/../a','a//b','/tmp/a','src/**','src/.git/x','src\\log','file://test'])
    assert.throws(()=>check([{...selector,files:[value]}]),bad)
  for(const row of [{...selector,symbol:'Submit'},{...selector,symbol:'a#b#c'},{...selector,files:[]},
    {...selector,files:[manifest,manifest]},{...selector,query:true}]) assert.throws(()=>check([row]),bad)
  assert.throws(()=>check([selector,{...selector,variant:'default'}]),bad)
})
