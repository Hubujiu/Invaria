import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { server } from '../../integrations/mcp/server.mjs'
import { bus } from '../commands/index.mjs'
import { transaction } from '../core/store.mjs'
import { limits } from '../core/snapshot.mjs'
import { fixture, repo } from './helpers.mjs'

const file = 'invaria.resolutions.json'
const source = 'src/client/submit.ts'
const entry = 'src/publishing/api.ts#Publish'
const guard = 'src/client/guard.ts', bindings = 'invaria.bindings.json'
const code = "import {Submit} from './submit.ts'\nexport function Guard(op){if(op==='Publish') Submit(op)}"
const rule = {id:'submit',from:source+'#Submit',kind:'call',target:entry,evidence:[guard],
  expression:"actions[op]('note', 'draft')",rationale:'Reviewed the only ingress',complete:true}
const api = root => (name,args={}) => bus.dispatch(name,args,{root})
const read = file => JSON.parse(fs.readFileSync(file,'utf8'))
const archive = (decision={}) => fixture('review',async root=>{
  const run = api(root)
  await run('sync',{initFromRepo:true})
  const {id} = (await run('uncertainties')).items.find(u=>u.site.file===source)
  await run('uncertainty resolve',{id,to:entry,rationale:'Checked dispatch',...decision})
  return read((await run('resolutions export')).file)
})

test('a reviewed export is opt-in, retains provenance and can be undone in one operation',()=>fixture('review',async(root,put)=>{
  const data = await archive({actorId:'auditor',confidence:'high'})
  const [row] = data.resolutions, id = row.uncertaintyId
  put({[file]:data})
  const run = api(root)
  await assert.rejects(run('resolutions import'),{code:'NO_GENERATION'})
  const initial = await run('sync',{initFromRepo:true})
  assert.equal(initial.verdict,'blocked')
  await assert.rejects(run('resolutions import',{generationId:initial.generationId+1}),{code:'GENERATION_CHANGED'})
  const cli = execFileSync(process.execPath,[path.join(repo,'compiler/cli.mjs'),'resolutions','import',
    '--root',root,'--generation-id',String(initial.generationId)],{encoding:'utf8'})
  const result = JSON.parse(cli)
  assert.deepEqual(result.change.imported,[id])
  assert.equal(result.factsSha,initial.factsSha)
  assert.equal(result.verdict,'pass')
  const trace = await run('trace',{start:'Submit',end:'documents'})
  assert.equal(trace.truth,'true')
  assert.equal(trace.staticTruth,'unknown')
  assert.deepEqual(trace.assumptions,[id])
  assert.deepEqual((await run('uncertainty inspect',{id})).uncertainty.resolution,row)
  const history = (await run('history')).items[0]
  assert.equal(history.command,'resolutions import')
  assert(history.reversible)
  const exported = await run('resolutions export',{file:'copies/review.json'})
  assert(path.isAbsolute(exported.file))
  assert.deepEqual((await run('resolutions import',{file:exported.file})).change.unchanged,[id])
  assert.equal((await run('uncertainty history',{id})).total,1)
  assert.equal((await run('undo',{id:history.id})).verdict,'blocked')
  assert.equal((await run('uncertainties')).items[0].status,'pending')
}))

test('malformed archives, stale fingerprints and incompatible targets roll back the entire import',()=>fixture('review',async(root,put)=>{
  const data = await archive(), [row] = data.resolutions
  const run = api(root)
  await run('sync',{initFromRepo:true})
  const state = () => Promise.all([run('history'),run('status'),run('model'),run('uncertainty history',{id:row.uncertaintyId})])
  const initial = await state()
  const mutate = edit => {
    const value = structuredClone(data)
    edit(value.resolutions[0])
    return value
  }
  const wrong = {code:'INVALID_RESOLUTION'}, stale = {code:'STALE_RESOLUTION'}
  for (const [input,error] of [
    [{...data,schema:2},wrong], [{...data,force:true},wrong], ['{"schema":3,"sche\\u006da":3,"resolutions":[]}',{code:'INVALID_JSON'}],
    [mutate(r=>r.provenance.override=true),wrong], [mutate(r=>r.provenance.updatedAt='yesterday'),wrong],
    [mutate(r=>r.status='pending'),wrong], [mutate(r=>r.status='dismissed'),wrong],
    [mutate(r=>r.supplementalFacts.calls[0].from=entry),wrong],
    [mutate(r=>r.supplementalFacts.calls[0].to='src/archive/data.ts#documents'),wrong],
    [mutate(r=>r.supplementalFacts.calls[0].to='src/publishing/api.ts#Save'),stale],
    [mutate(r=>delete r.boundAstDigest),stale], [mutate(r=>delete r.boundDependencyDigest),stale],
    [mutate(r=>r.boundEvidenceDigest='0'.repeat(64)),stale],
    [{schema:3,resolutions:[row,row]},wrong],
    [{schema:3,resolutions:[row,{...row,uncertaintyId:'unc_0123456789abcdef'}]},{code:'NO_UNCERTAINTY'}]
  ]) {
    put({[file]:input})
    await assert.rejects(run('resolutions import'),error)
  }
  fs.truncateSync(path.join(root,file),limits.resolutions+1)
  put({'copies/valid.json':' '.repeat(limits.config) + JSON.stringify(data)})
  fs.symlinkSync('copies',path.join(root,'linked'),'dir')
  fs.symlinkSync('copies/valid.json',path.join(root,'link.json'))
  const outside = path.resolve(root,'../copy.json')
  fs.writeFileSync(outside,JSON.stringify(data))
  const traversal = [root,'copies','..','copies','valid.json'].join(path.sep)
  for (const name of [file,'link.json','linked/valid.json','../copy.json','.invaria/state.sqlite','missing.json',
    outside,traversal,path.join(root,'linked/valid.json')])
    await assert.rejects(run('resolutions import',{file:name}),wrong)
  assert.deepEqual(await state(),initial)
  assert.equal((await run('resolutions import',{file:'copies/valid.json'})).verdict,'pass')
},'application'))

test('MCP cannot impersonate the human reviewer, bypass an escalation or reapply a reopened decision',()=>fixture('review',async(root,put)=>{
  const human = await archive(), ai = await archive({actor:'ai'})
  const id = ai.resolutions[0].uncertaintyId
  const run = api(root)
  await run('sync',{initFromRepo:true})
  let response
  const client = server(root,data=>{response=data.result.structuredContent})
  const call = async data=>{
    put({[file]:data})
    await client.onLine(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'invaria_resolutions_import'}}))
    return response
  }
  try {
    assert.equal((await call(human)).error.code,'INVALID_ACTOR')
    await run('uncertainty escalate',{id,rationale:'Needs a human'})
    assert.equal((await call(ai)).error.code,'HUMAN_REQUIRED')
    const original = fs.readFileSync(path.join(root,source),'utf8')
    put({[source]:original.replace('draft','changed')})
    assert.deepEqual((await run('sync')).stale,[id])
    assert.equal((await call(ai)).error.code,'HUMAN_REQUIRED')
    put({[source]:original})
    await run('sync')
    await run('undo')
    assert.equal((await call(ai)).verdict,'pass')
    assert.equal((await run('history')).items[0].actor,'ai')
    await run('uncertainty reopen',{id,rationale:'Do not restore the old decision'})
    assert.equal((await call(ai)).error.code,'RESOLUTION_CONFLICT')
    assert.equal((await run('uncertainties')).items[0].status,'pending')
  } finally { client.close() }
}))

test('import checks claim integrity in addition to source fingerprints and accepts a trusted v3 re-export',()=>fixture('review',async(root,put)=>{
  const otherFile = 'src/client/risk.ts'
  const extra = {[otherFile]:'export function Route(cb){cb()}'}
  put(extra)
  const run = api(root)
  await run('sync',{initFromRepo:true})
  const {items} = await run('uncertainties')
  const id = items.find(u=>u.site.file===source).id, risk = items.find(u=>u.site.file===otherFile).id
  await run('uncertainty resolve',{id,binding:'src/archive/data.ts#documents',kind:'write',rationale:'Direct write'})
  await run('uncertainty confirm-risk',{id:risk,rationale:'Privileged callbacks'})
  // Emulate a v3 database created before portable decision checksums.
  await transaction(root,'write',({write})=>{
    for (const {claimDigest,...row} of write.resolutions()) write.resolution(row)
  })
  const data = read((await run('resolutions export')).file)
  assert(data.resolutions.every(r=>r.claimDigest))
  assert.equal((await run('resolutions import')).change.unchanged.length,2)
  await fixture('review',async(other,write)=>{
    write(extra)
    const fresh = api(other)
    const start = await fresh('sync',{initFromRepo:true})
    for (const edit of [
      row=>delete row.claimDigest,
      row=>row.supplementalFacts.accesses[0].kind='read',
      row=>row.provenance.actor='ai',
      row=>row.rationale='Unreviewed statement',
      (row,risk)=>risk.status='dismissed',
      (row,risk)=>risk.status='stale'
    ]) {
      const changed = structuredClone(data)
      edit(changed.resolutions.find(r=>r.uncertaintyId===id),changed.resolutions.find(r=>r.uncertaintyId===risk))
      write({[file]:changed})
      await assert.rejects(fresh('resolutions import'),{code:'INVALID_RESOLUTION',message:/claim digest/})
    }
    assert.equal((await fresh('status')).generationId,start.generationId)
    write({[file]:data})
    assert.equal((await fresh('resolutions import')).verdict,'blocked')
    for (const rule of ['OWNER_WRITE','CONFIRMED_RISK']) assert.equal((await fresh('findings',{rule})).total,1)
  })
}))

test('mixed exports preserve confirmed risk and skip stale records without reviving them',()=>fixture('review',async(root,put)=>{
  const extra = 'src/client/extra.ts'
  const files = {[extra]:'export function Other(cb){cb()}'}
  put(files)
  const run = api(root)
  await run('sync',{initFromRepo:true})
  const {items} = await run('uncertainties')
  const id = items.find(u=>u.site.file===source).id, risk = items.find(u=>u.site.file===extra).id
  await run('uncertainty resolve',{id,to:entry,rationale:'Will expire'})
  await run('uncertainty confirm-risk',{id:risk,rationale:'External side effect'})
  const original = fs.readFileSync(path.join(root,source),'utf8')
  put({[source]:original.replace('draft','changed')})
  assert.deepEqual((await run('sync')).stale,[id])
  const data = read((await run('resolutions export')).file)
  await fixture('review',async(other,write)=>{
    write({...files,[file]:data})
    const fresh = api(other)
    await fresh('sync',{initFromRepo:true})
    const result = await fresh('resolutions import')
    assert.deepEqual(result.change.skippedStale,[id])
    assert.deepEqual(result.change.imported,[risk])
    assert.equal(result.verdict,'blocked')
    assert.equal((await fresh('findings',{rule:'CONFIRMED_RISK'})).total,1)
    assert.equal((await fresh('uncertainty inspect',{id})).uncertainty.status,'pending')
  })
}))

test('business imports require the original declaration, evidence and reviewed completeness',()=>fixture('review',async(root,put)=>{
  const inputs = {[guard]:code,[bindings]:{version:1,bindings:[rule]}}
  put(inputs)
  const run = api(root)
  await run('sync',{initFromRepo:true})
  await run('bindings import')
  const data = read((await run('resolutions export')).file)
  const [row] = data.resolutions, id = row.uncertaintyId
  assert.equal(row.business.id,rule.id)
  await fixture('review',async(other,write)=>{
    const fresh = api(other)
    write({[file]:data,[guard]:code})
    await fresh('sync',{initFromRepo:true})
    await assert.rejects(fresh('resolutions import'),{code:'STALE_RESOLUTION'})
    write({...inputs,[guard]:code.replace('Publish','Save')})
    await fresh('sync')
    await assert.rejects(fresh('resolutions import'),{code:'STALE_RESOLUTION'})
    const extra = 'src/client/bypass.ts'
    write({...inputs,[extra]:"import {Submit} from './submit.ts'; export function Bypass(){Submit('Save')}"})
    await fresh('sync')
    await assert.rejects(fresh('resolutions import'),{code:'STALE_RESOLUTION'})
    write({[extra]:null,[bindings]:{version:1,bindings:[rule,{...rule,id:'different',target:'src/publishing/api.ts#Save'}]}})
    await fresh('sync')
    await assert.rejects(fresh('resolutions import'),{code:'STALE_RESOLUTION'})
    write(inputs)
    await fresh('sync')
    for (const edit of [r=>delete r.business,r=>r.business.complete=false,r=>r.business.id='other',
      r=>r.supplementalFacts.calls[0].to='src/publishing/api.ts#Save']) {
      const changed = structuredClone(data)
      edit(changed.resolutions[0])
      write({[file]:changed})
      await assert.rejects(fresh('resolutions import'),e=>['INVALID_RESOLUTION','STALE_RESOLUTION'].includes(e.code))
    }
    assert.equal((await fresh('uncertainty history',{id})).total,0)
    write({[file]:data})
    assert.equal((await fresh('resolutions import')).verdict,'pass')
    write({[guard]:code.replace('Publish','Save')})
    const invalidated = await fresh('sync')
    assert.deepEqual(invalidated.stale,[id])
    assert.equal(invalidated.verdict,'blocked')
    write(inputs)
    assert.equal((await fresh('sync')).verdict,'blocked')
    await assert.rejects(fresh('resolutions import'),{code:'RESOLUTION_CONFLICT'})
  })
}))

test('a partial binding stays open beside a verified variant after import',()=>fixture('review',async(root,put)=>{
  const rules = [{...rule,complete:false,condition:{op:'Publish'}},{...rule,id:'prod-submit',variant:'prod'}]
  const inputs = {[guard]:code,[bindings]:{version:1,bindings:rules},
    'invaria.analysis.json':{ecmascript:{variants:{prod:{}}}}}
  put(inputs)
  const run = api(root)
  await run('bindings import')
  const data = read((await run('resolutions export')).file)
  await fixture('review',async(other,write)=>{
    const fresh = api(other)
    write({...inputs,[file]:data})
    await fresh('sync',{initFromRepo:true})
    const result = await fresh('resolutions import')
    assert.equal(result.change.imported.length,2)
    assert.equal(result.verdict,'blocked')
    for (const [variant,status,truth] of [['default','partial','unknown'],['prod','resolved','true']]) {
      const {items} = await fresh('uncertainties',{variant})
      assert.equal(items[0].status,status)
      const trace = await fresh('trace',{start:'Submit',end:'documents',variant})
      assert.equal(trace.truth,truth)
      assert.equal(trace.staticTruth,'unknown')
    }
    await fresh('undo')
    for (const variant of ['default','prod']) assert.equal((await fresh('uncertainties',{variant})).items[0].status,'pending')
  })
}))
