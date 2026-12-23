import test from 'node:test'
import assert from 'node:assert/strict'
import {bus} from '../commands/index.mjs'
import {fixture} from './helpers.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {digest} from '../core/util.mjs'
import {transaction} from '../core/store.mjs'
import {makeDecision,targets} from '../core/overlay.mjs'
import {bindEvidence,businessInputs,ruleFacts} from '../core/business.mjs'

const pool=new WorkerPool()
test.after(()=>pool.close())
const file='src/stream.ts', id=name=>file+'#'+name, primary=id('journal'), secondary=id('replica')
const writer=id('publish'), provider='src/routes.ts#route', start=id('submit')
const rationale='The pending operation covers the journal and its selected replica.'
const source=`export const journal='audit'
export const replica='archive'
export const preview='unused'
export function publish(record){return record}
export function submit(record){return record}
`
const route="export const route='east'"
const plugin=`export const manifest={id:'fw-stream',kind:'framework',version:'1',languages:['lang-ecmascript']}
export function lift({file,ir,options}) {
  if(!file.endsWith('/stream.ts')) return {consumedAnchorIds:[]}
  const id=name=>file+'#'+name, at=line=>({file,line,column:1,end:line})
  const reference=name=>ir.symbols.find(s=>s.id===id(name))
  function resource(name) {
    const {line,column,end}=reference(name)
    return {file,line,column,end,kind:'resource',id:id(name),name}
  }
  const {missing,unknown,noUses,incomplete,access,inputsOnly,details}=options
  const real=missing?id('absent'):id('replica')
  const fields=[{name:'mirror',storage:real},{name:'example',storage:id('preview')}]
  const resources=[{...resource('journal'),fileFields:fields},resource('preview'),
    {...resource('replica'),storageInputs:['src/routes.ts#route'],...(!inputsOnly&&{storageType:'stream'}),
      ...(incomplete&&{storageInputsIncomplete:true}),...details}]
  const use={from:reference('publish').id,method:'emit',storage:unknown?null:real}
  const u={kind:'framework-lifecycle',site:at(5),enclosing:reference('submit').id,
    subject:{kind:access?'access':'resource',effectBound:'may-write',targetSymbol:id('journal')},
    reason:{code:'PENDING_DELIVERY',summary:'Delivery may append the payload.'},
    evidence:{candidateSetClosed:false,candidates:[]},...(!noUses&&{storageUses:[use]})}
  return {consumedAnchorIds:[],resources,uncertainties:[u]}
}`

const fixtureWithPlugin=({program=source,routes=route,...options},exercise)=>()=>fixture({
  [file]:program,'plugin.mjs':plugin,'src/routes.ts':routes,
  'invaria.json':{modules:{core:'src'},entities:{replica:{binding:secondary,owner:'core',public:['publish']}}}},
  async(root,put)=>{
    const votes=[]
    const analysts=(destinations=[primary,secondary])=>Object.fromEntries(['proposer','reviewer'].map(role=>[role,{id:role,analyze(context){
      votes.push({role,context})
      return {effect:'write',targets:typeof destinations==='function'?destinations(role):destinations,
        evidence:[start],complete:true,rationale}
    }}]))
    const run=(cmd,args={},services={})=>pool.run(()=>bus.dispatch(cmd,args,{root,analysts:analysts(),...services}))
    await run('sync',{initFromRepo:true})
    await run('plugin install',{source:'plugin.mjs'})
    if(Object.keys(options).length) await run('plugin config',{id:'fw-stream',config:options})
    const snapshot=async()=>(await run('facts')).facts
    const facts=await snapshot()
    const u=facts.uncertainties.find(u=>u.reason.code==='PENDING_DELIVERY')
    assert(u)
    const ids=[u.id]
    const [{context}]=(await run('bindings context',{ids})).items
    const generate=(targets,dryRun=true)=>run('bindings generate',{ids,dryRun},{analysts:analysts(targets)})
    const inspect=async()=>(await run('uncertainty inspect',{id:u.id})).uncertainty
    const effects=async(view='confirmed')=>(await run('effects',{start,view,kind:'write'})).items.map(i=>i.binding).sort()
    const approve=async(actor='human')=>{
      const {generationId,reviewDigest}=await run('bindings preview')
      return run('bindings import',{generationId,reviewDigest},{actor})
    }
    await exercise({run,put,root,facts,u,context,votes,inspect,snapshot,generate,effects,approve})
  })

for (const access of [false,true]) test('declared secondary uses require complete paired coverage at a '+(access?'receiver':'resource'),
  fixtureWithPlugin({access},async({context,generate,inspect,effects})=>{
    assert.deepEqual((await generate([primary])).counts,{partial:1})
    assert.deepEqual(context.issue.storageHints,[{from:writer,method:'emit',storage:secondary}])
    assert.equal(context.truncated,false)
    for(const symbol of [writer,secondary,provider]) assert(context.sources.some(s=>s.symbol===symbol),symbol)
    assert.deepEqual((await generate()).counts,{proposed:1})
    assert.deepEqual((await generate(role=>role==='proposer'?[primary]:[primary,secondary])).counts,{disputed:1})
    const issue=await inspect()
    assert.equal(issue.scope,'CRITICAL_PROTECTED')
    assert(issue.entities.includes('replica'))
    assert.equal(issue.status,'pending')
    assert.deepEqual(await effects(),[])
    assert.deepEqual(await effects('possible'),[primary,secondary])
  }))

test('the provider identity alone never implies a second operation',fixtureWithPlugin({noUses:true},
  async({context,generate,effects,inspect})=>{
    assert(!context.issue.storageHints)
    assert.deepEqual((await inspect()).relatedResources,[id('preview'),secondary])
    assert.deepEqual(await effects('possible'),[primary])
    assert.deepEqual((await generate([primary])).counts,{proposed:1})
  }))

test('an explicit write obligation cannot be closed by changing the kind of relation',
  fixtureWithPlugin({},async({run,put,u,inspect,effects})=>{
    for (const [kind,target] of [['call',writer],['read',primary]]) {
      const edge=kind==='call'?{to:target}:{binding:target,kind}
      await assert.rejects(run('uncertainty resolve',{id:u.id,rationale,...edge}),{code:'INVALID_RESOLUTION'})
      const binding={id:'wrong',kind,target,from:start,evidence:[start],complete:true,rationale}
      put({'invaria.bindings.json':{version:1,bindings:[binding]}})
      await assert.rejects(run('bindings preview'),{code:'INVALID_BINDINGS'})
      await assert.rejects(run('bindings import'),{code:'INVALID_BINDINGS'})
    }
    assert.equal((await inspect()).status,'pending')
    assert.deepEqual(await effects(),[])
  }))

const storeConfig={key:'destination',selectors:[],settingsFiles:[],incomplete:false,defaults:[],assignments:[]}
const readOnly=source.replace("replica='archive'",'replica=new Map()')
  .replace('submit(record){return record}', 'submit(record){return replica.get(record)}')
for(const [reason,options,outputs] of [
  ['omitted output',{},[primary]],
  ['missing dependency',{details:{storageInputs:['src/routes.ts#missing']}}],
  ['unverified configuration',{details:{storageConfig:storeConfig}}],
  ['declaration and a separate read',{noUses:true,program:readOnly}]
]) test('same-snapshot import and replay reject an old complete proposal with '+reason,
  fixtureWithPlugin(options,async({root,run,u,facts,put,generate,effects,inspect,context})=>{
    const {counts,items:[{rule,coverageGaps}]}=await generate(outputs)
    assert.deepEqual(counts,{partial:1})
    assert.deepEqual(coverageGaps,['storage-coverage'])
    if(options.noUses){
      assert(!context.issue.storageHints)
      assert.deepEqual(await effects('possible'),[primary])
      assert(facts.accesses.some(e=>e.from===start && e.binding===secondary && e.kind==='read'))
    }
    if(options.details) assert(context.issue.storageHints[0].incomplete)
    const {analysis:{declarationDigest,...meta},...body}=rule
    // Recreate the earlier declaration format in this disposable fixture.
    // This operation has no callers, so both forms seal identical inputs.
    const complete={...body,complete:true}
    const old={...complete,analysis:{...meta,declarationDigest:digest([complete,meta])}}
    put({'invaria.bindings.json':{version:1,bindings:[old]}})
    await run('sync')
    await assert.rejects(run('bindings preview'),{code:'STALE_PROPOSAL'})
    await assert.rejects(run('bindings import'),{code:'STALE_PROPOSAL'})
    assert.equal((await inspect()).status,'pending')
    assert.deepEqual(await effects(),[])
    // A database from before this check must also drop the active edge,
    // even when there is no archived approval or local model receipt.
    await transaction(root,'write',({read,write})=>{
      const s=targets(facts), context=businessInputs({reuse:true,builds:[{facts}]},read)
      const prior=bindEvidence({...complete,id:'legacy'},u,facts,s,context)
      const business={...prior,id:old.id,declarationDigest:digest(old),analysis:old.analysis}
      write.resolution(makeDecision(u,s,ruleFacts(old,u,facts),
        {status:'resolved',actor:'human',rationale,business}))
    })
    const sync=await run('sync',{reanalyze:true})
    assert.deepEqual(sync.stale,[u.id])
    assert.deepEqual(sync.reanalysis.counts,outputs?{proposed:1}:{partial:1})
    assert.deepEqual(sync.reanalysis.items[0].rule.targets,[primary,secondary])
    assert.equal((await inspect()).resolution.staleReason,'review-required')
    assert.deepEqual(await effects(),[])
  }))

const backend=`${route}
export class Parent{}
export class Backend extends Parent{}
export function publishRecord(record){return record}`
const details={storageProviders:[{id:'src/routes.ts#Backend',bases:['src/routes.ts#Parent'],
  methods:['src/routes.ts#publishRecord']}]}
for(const [name,previous,next] of [
  ['method','return record','return false'],
  ['base class','class Parent{}','class Parent{tag=1}']
]) test('direct review expires on provider '+name+' changes and stays stale after restoration',
  fixtureWithPlugin({routes:backend,details},async({u,run,put,inspect,effects})=>{
    const accesses=[primary,secondary].map(binding=>({from:start,binding,kind:'write'}))
    await run('uncertainty resolve',{id:u.id,rationale,supplementalFacts:{accesses}},{actor:'human'})
    const update=code=>{put({'src/routes.ts':code});return run('sync')}
    const unrelated=backend+'\nexport const other=1'
    assert.deepEqual((await update(unrelated)).stale,[])
    assert.deepEqual(await effects(),[primary,secondary])
    assert.deepEqual((await update(unrelated.replace(previous,next))).stale,[u.id])
    assert.deepEqual(await effects(),[])
    await update(backend)
    assert.equal((await inspect()).status,'stale')
    assert.deepEqual(await effects(),[])
  }))

for(const options of [{unknown:true},{missing:true},{incomplete:true},{incomplete:true,inputsOnly:true}])
  test('unavailable external storage evidence stays partial '+JSON.stringify(options),
    fixtureWithPlugin(options,async({context,generate,approve,effects})=>{
      assert.deepEqual((await generate([primary])).counts,{partial:1})
      const hint=context.issue.storageHints[0]
      assert(hint.incomplete || hint.storage===null)
      if(!options.missing&&!options.unknown) assert.deepEqual((await generate()).counts,{partial:1})
      await generate([primary],false)
      await approve('ai')
      assert.deepEqual(await effects(),[])
    }))

test('the provider input invalidates a reviewed composite binding and is not itself a write',
  fixtureWithPlugin({inputsOnly:true},async({run,put,facts,snapshot,u,votes,generate,approve,inspect,effects})=>{
    const result=await generate(undefined,false)
    assert.deepEqual(result.counts,{proposed:1})
    assert(!result.items[0].coverageGaps)
    await assert.rejects(approve('ai'),{code:'HUMAN_REQUIRED'})
    await approve()
    assert.deepEqual(await effects(),[primary,secondary])
    assert.deepEqual(await snapshot(),facts)
    put({'src/routes.ts':"export const route='west'"})
    const changed=await run('sync',{reanalyze:true})
    assert.deepEqual(changed.stale,[u.id])
    assert.equal((await inspect()).status,'stale')
    assert.deepEqual(changed.reanalysis.counts,{proposed:1})
    assert.deepEqual(await effects(),[])
    assert.equal(votes.length,4)
    assert.deepEqual(votes[0].context,votes[1].context)
    assert.notDeepEqual(votes[0].context,votes[2].context)
    assert.equal((await run('sync',{full:true})).factsSha,changed.factsSha)
    assert.equal((await inspect()).status,'stale')
  }))
