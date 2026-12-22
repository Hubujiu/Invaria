import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bus } from '../../commands/index.mjs'
import { fixture } from '../../test/helpers.mjs'

const file = 'invaria.bindings.json'
const api = 'src/publishing/api.ts'
const publish = api+'#Publish', save = api+'#Save'
const guard = 'src/client/guard.ts', settings = 'src/client/settings.ts'
const change = "export const publicAction = 'Save'"
const answer = (patch={})=>({effect:'call',targets:[publish,save],complete:true,
  evidence:[guard+'#Guard',settings+'#publicAction'],rationale:'Check both dispatch alternatives',...patch})

const sample = run=>()=>fixture('bindings',async(root,put)=>{
  put({[file]:null})
  const read = key=>fs.readFileSync(path.join(root,key),'utf8')
  const exists = ()=>fs.existsSync(path.join(root,file))
  const ask = (cmd,args={},options={})=>bus.dispatch(cmd,args,{root,...options})
  const first = await ask('sync',{initFromRepo:true})
  const [u] = (await ask('facts')).facts.uncertainties
  const votes = []
  const pair = (respond=()=>answer())=>({
    analysts:Object.fromEntries(['proposer','reviewer'].map(role=>[role,{id:role,analyze:async c=>{
      votes.push([role,c.issue.id])
      return respond(role,c)
    }}]))
  })
  const generate = (fn,args={})=>ask('bindings generate',args,pair(fn))
  const approve = async(actor='human')=>{
    const {generationId,reviewDigest} = await ask('bindings preview')
    return ask('bindings import',{generationId,reviewDigest},{actor})
  }
  return run({ask,first,put,read,exists,u,pair,generate,approve,votes})
})

export const cases = {
  'isolated-inputs':sample(async({ask,generate,u,exists,first})=>{
    const queue = await ask('bindings context',{ids:[u.id],effect:'may-call'})
    assert.equal(queue.total,1)
    const {context} = queue.items[0]
    assert(!context.truncated)
    assert(context.sources.some(s=>s.file===settings && s.text.includes('Publish')))
    const result = await generate((role,c)=>{
      assert.deepEqual(c,context)
      if (role==='proposer') c.sources[0].text='do not leak'
      return answer({rationale:role,targets:role==='proposer'?[publish,save]:[save,publish]})
    },{dryRun:true})
    assert.equal(result.items[0].status,'proposed')
    assert.equal(result.items[0].rule.analysis.reviewRationale,'reviewer')
    assert(!exists())
    assert.equal((await ask('bindings reviews')).total,0)
    assert.equal((await ask('status')).generationId,first.generationId)
    return {actual:{readers:2,dryRun:true}}
  }),
  'disputed-targets':sample(async({ask,generate,exists,u})=>{
    const conflict = await generate(role=>answer(role==='reviewer'?{targets:[publish]}:{}))
    assert.deepEqual(conflict.counts,{disputed:1})
    assert(!exists())
    const [receipt] = (await ask('bindings reviews',{id:u.id})).items
    assert.equal(receipt.status,'disputed')
    assert.deepEqual(receipt.review.targets,[publish])
    const {items:[partial]} = await generate(()=>answer({targets:[publish]}))
    assert.equal(partial.status,'partial')
    assert(!partial.rule.complete,'Omission by both readers must not remove an observed candidate')
    const {generationId,reviewDigest} = await ask('bindings preview')
    await assert.rejects(ask('bindings import'),{code:'BINDING_REVIEW_REQUIRED'})
    const applied = await ask('bindings import',{generationId,reviewDigest},{actor:'ai'})
    assert.equal(applied.verdict,'blocked')
    assert.equal(applied.builds[0].bindings.partial,1)
    return {actual:['disputed','partial',applied.verdict],regression:'false-certainty'}
  }),
  'approval-boundary':sample(async({ask,generate,approve,first,read,put,u})=>{
    const result = await generate()
    assert(result.written)
    const doc = JSON.parse(read(file))
    const status = async()=>(await ask('uncertainty inspect',{id:u.id})).uncertainty.status
    assert.equal(await status(),'pending')
    await assert.rejects(ask('bindings import'),{code:'BINDING_REVIEW_REQUIRED'})
    await assert.rejects(approve('ai'),{code:'HUMAN_REQUIRED'})
    const edited = structuredClone(doc)
    delete edited.bindings[0].analysis
    put({[file]:edited})
    await assert.rejects(ask('bindings import'),{code:'INVALID_BINDINGS'})
    put({[file]:doc})
    const approved = await approve()
    assert.equal(approved.factsSha,first.factsSha)
    assert.equal(await status(),'resolved')
    const {uncertainty:after} = await ask('uncertainty inspect',{id:u.id})
    assert.equal(after.staticTruth,'unknown')
    assert.equal(after.resolution.provenance.actor,'human')
    assert.deepEqual(after.resolution.business.analysis,doc.bindings[0].analysis)
    await ask('undo')
    assert.equal(await status(),'pending')
    return {actual:['pending','resolved','pending'],regression:'provenance-leak'}
  }),
  'unapproved-drift':sample(async({ask,generate,pair,put,read,votes})=>{
    await generate()
    const original = JSON.parse(read(file)).bindings[0]
    put({[settings]:change})
    await assert.rejects(ask('bindings preview'),{code:'STALE_PROPOSAL'})
    const synced = await ask('check',{reanalyze:true},pair())
    assert.deepEqual(synced.reanalysis.counts,{proposed:1})
    const next = JSON.parse(read(file)).bindings[0]
    assert.notEqual(original.analysis.basisDigest,next.analysis.basisDigest)
    assert.equal(votes.length,4)
    assert.deepEqual((await ask('sync',{reanalyze:true},pair())).reanalysis.counts,{})
    assert.equal(votes.length,4,'A watch event for the draft must not start a loop')
    return {actual:{reruns:1,approved:0},regression:'stale-miss'}
  }),
  'candidate-drift':sample(async({ask,generate,approve,pair,put,read,u,first})=>{
    const partial = ()=>answer({targets:[publish],complete:false})
    await generate(partial)
    await approve('ai')
    put({[api]:read(api).replace('documents.set(id, text)','documents.set(id, text.trim())')})
    const synced = await ask('sync',{reanalyze:true},pair(partial))
    assert.deepEqual(synced.stale,[u.id])
    assert.equal(synced.reanalysis.written,true)
    assert.notEqual(synced.factsSha,first.factsSha)
    assert.deepEqual(synced.builds[0].bindings,{stale:1})
    assert.equal((await ask('bindings preview')).items[0].before,'stale')
    await assert.rejects(ask('bindings import'),{code:'BINDING_REVIEW_REQUIRED'})
    assert.deepEqual((await approve('ai')).builds[0].bindings,{partial:1})
    return {actual:['partial','stale','partial'],regression:'stale-miss'}
  }),
  'abstention-retry':sample(async({ask,generate,pair,exists,put,votes})=>{
    const unknown = ()=>answer({effect:'unknown',targets:[],complete:false})
    const result = await generate(unknown)
    assert.deepEqual(result.counts,{abstained:1})
    assert(!exists())
    assert.equal((await ask('sync',{reanalyze:true},pair())).reanalysis.total,0)
    put({[settings]:change})
    const next = await ask('sync',{reanalyze:true},pair())
    assert(next.reanalysis.written)
    assert.equal(votes.length,4)
    assert.equal(next.verdict,'blocked')
    return {actual:['abstained','proposed'],regression:'false-certainty'}
  }),
  'concurrent-generation':sample(async({ask,generate,put,exists})=>{
    let progress
    await assert.rejects(generate(async()=>{
      // This writer must be able to finish while inference is running.
      progress ??= ask('sync')
      await progress
      return answer()
    }),{code:'GENERATION_CHANGED'})
    await assert.rejects(generate(()=>{
      put({[settings]:change})
      return answer()
    }),{code:'SNAPSHOT_CHANGED'})
    assert(!exists())
    assert.equal((await ask('bindings reviews')).total,0)
    return {actual:{accepted:0},regression:'stale-miss'}
  })
}
