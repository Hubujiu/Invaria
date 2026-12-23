import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { transaction } from '../core/store.mjs'
import { bindingsFile } from '../core/snapshot.mjs'
import { generate, prepareGeneration } from '../ops/uncertainty/generate.mjs'
import { server } from '../../integrations/mcp/server.mjs'
import { fixture } from './helpers.mjs'

const file = 'src/dispatch.ts'
const source = `export function left() { return 1 }
export function right() { return 2 }
export function first(flag) { const next = flag ? left : right; next() }
export function second(flag) { const next = flag ? right : left; next() }
`
const targets = ['left','right'].map(name=>file+'#'+name)
const readers = (answer,pause)=>Object.fromEntries(['proposer','reviewer'].map((id,i)=>[id,{
  id,async analyze() {
    await pause?.()
    if (answer==='failed') throw Error('Unavailable')
    return {effect:answer==='abstained'?'unknown':'call',complete:answer==='proposed',
      targets:answer==='abstained'?[]:answer==='disputed'?[targets[i]]:targets,
      evidence:[file],rationale:'Check both branches.'}
  }
}]))
const workspace = run=>()=>fixture({[file]:source},async(root,put)=>{
  const ask = (name,args={},outcome,pause)=>bus.dispatch(name,args,{root,analysts:readers(outcome,pause)})
  const batch = (ids,outcome,pause)=>ask('bindings generate',{ids},outcome,pause)
  const review = async id=>(await ask('bindings reviews',{id})).items[0]
  await ask('sync')
  const ids = (await ask('bindings context')).items.map(j=>j.context.issue.id)
  assert.equal(ids.length,2)
  return run({root,put,ask,batch,review,ids,config:path.join(root,bindingsFile)})
})

// Hold only the older request in inference. Both selections have completed
// before the newer request commits, without relying on elapsed time.
async function overlap(older,newer) {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const late = older(async()=>{ started.resolve(); await release.promise })
  try {
    await Promise.race([started.promise,late.then(()=>assert.fail('Expected inference'))])
    await newer()
  } finally { release.resolve() }
  return late
}

async function mcp(root,name,args={}) {
  let reply
  const host = server(root,r=>reply=r.result.structuredContent)
  try {
    await host.onLine(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:bus.lookup(name).tool,arguments:args}}))
    return reply
  } finally { host.close() }
}

test('a new receipt rejects a delayed batch entirely, including a nonoverlapping first proposal',
  workspace(async({ask,batch,review,ids,config})=>{
    const [first,second] = ids
    const initial = await ask('status')
    await assert.rejects(overlap(pause=>batch(ids,'proposed',pause),async()=>{
      const recent = await batch([second],'disputed')
      assert.deepEqual(recent.counts,{disputed:1})
    }),{code:'REVIEW_CHANGED'})
    assert.equal((await ask('status')).generationId,initial.generationId)
    assert.equal(await review(first),undefined)
    assert.equal((await review(second)).status,'disputed')
    assert(!fs.existsSync(config))
    assert.deepEqual((await batch([first],'proposed')).counts,{proposed:1})
  }))

test('identical retries and A → B → A changes invalidate pending inference even with identical final receipts',
  workspace(async({batch,review,ids:[id],config})=>{
    await batch([id],'abstained')
    const before = await review(id)
    for (const rounds of [['abstained'],['disputed','abstained']]) {
      await assert.rejects(overlap(pause=>batch([id],'proposed',pause),async()=>{
        for (const outcome of rounds) await batch([id],outcome)
        assert.deepEqual(await review(id),before)
      }),{code:'REVIEW_CHANGED'})
      assert.deepEqual(await review(id),before)
      assert(!fs.existsSync(config))
    }
  }))

test('disjoint reviews can commit concurrently and a dry run does not invalidate a real proposal',
  workspace(async({ask,batch,review,ids:[first,second],config})=>{
    const proposal = await overlap(pause=>batch([first],'proposed',pause),async()=>{
      await batch([second],'disputed')
      const dry = await ask('bindings generate',{ids:[first],dryRun:true},'abstained')
      assert.deepEqual(dry.counts,{abstained:1})
      assert.equal(await review(first),undefined)
    })
    assert(proposal.written)
    assert.equal((await review(first)).status,'proposed')
    assert.equal((await review(second)).status,'disputed')
    assert.deepEqual(JSON.parse(fs.readFileSync(config)).bindings.map(r=>r.uncertaintyId),[first])
  }))

test('disjoint proposals still cannot replace another publication on disk',
  workspace(async({batch,review,ids:[first,second],config})=>{
    await assert.rejects(overlap(pause=>batch([first],'proposed',pause),async()=>{
      assert((await batch([second],'proposed')).written)
    }),{code:'SNAPSHOT_CHANGED'})
    assert.equal(await review(first),undefined)
    assert.deepEqual(JSON.parse(fs.readFileSync(config)).bindings.map(r=>r.uncertaintyId),[second])
  }))

test('a prepared vote can only commit once and rollback does not consume its revision',
  workspace(async({root,review,ids})=>{
    const args = {ids}
    const prepared = await prepareGeneration(args,{analysts:readers('abstained'),
      read:fn=>transaction(root,'read',db=>fn(db.read,db.root))})
    const commit = rollback=>transaction(root,'write',async db=>{
      const result = await generate.run(args,{root,store:db.write,prepared})
      if (rollback) throw Error('Rollback')
      return result
    })
    await assert.rejects(commit(true),/Rollback/)
    assert.equal(await review(ids[0]),undefined)
    const result = await commit()
    assert.deepEqual(result.counts,{abstained:2})
    assert(!JSON.stringify(result).includes('reviewVersion'))
    await assert.rejects(commit(),{code:'REVIEW_CHANGED'})
    assert.equal((await review(ids[0])).status,'abstained')
  }))

test('a concurrent failed retry keeps an approval stale until a new automatic review and fresh approval',
  workspace(async({root,put,ask,batch,review,ids:[id],config})=>{
    await batch([id],'proposed')
    const original = fs.readFileSync(config,'utf8')
    const approve = async()=>{
      const {generationId,reviewDigest} = await ask('bindings preview')
      return ask('bindings import',{generationId,reviewDigest})
    }
    assert.deepEqual((await approve()).change.imported,[id])
    put({[file]:source.replace('return 1','return 3')})
    const result = await overlap(pause=>ask('sync',{reanalyze:true},'proposed',pause),async()=>{
      assert.deepEqual((await batch([id],'failed')).counts,{failed:1})
    })
    assert.deepEqual(result.stale,[id])
    assert.equal(result.reanalysis.error.code,'REVIEW_CHANGED')
    assert.equal((await review(id)).status,'failed')
    assert.equal(fs.readFileSync(config,'utf8'),original)
    const status = async()=>(await ask('uncertainty inspect',{id})).uncertainty.status
    assert.equal(await status(),'stale')
    assert.equal((await mcp(root,'bindings import')).error.code,'STALE_PROPOSAL')
    const retry = await ask('sync',{reanalyze:true},'proposed')
    assert.deepEqual(retry.reanalysis.counts,{proposed:1})
    assert(retry.reanalysis.written)
    assert.equal((await ask('sync',{reanalyze:true},'abstained')).reanalysis.total,0)
    assert.equal(await status(),'stale')
    assert.deepEqual((await approve()).change.imported,[id])
    assert.equal(await status(),'resolved')
  }))

for (const outcome of ['proposed','partial'])
  test('a restored '+outcome+' draft cannot outlive a newer opinion through MCP or an archived approval',
    workspace(async({root,put,ask,batch,review,ids:[id]})=>{
      await batch([id],outcome)
      const {generationId,reviewDigest} = await ask('bindings preview')
      const approved = await mcp(root,'bindings import',{generationId,reviewDigest})
      assert.deepEqual(approved.change.imported,[id])
      await ask('resolutions export')
      put({[file]:source.replace('return 1','return 3')})
      assert.deepEqual((await ask('sync',{reanalyze:true},'abstained')).stale,[id])
      put({[file]:source.replace('next()','left()')})
      assert.deepEqual((await ask('sync')).archived,[id])
      put({[file]:source})
      await ask('sync')
      await assert.rejects(overlap(pause=>batch([id],outcome,pause),()=>batch([id],'disputed')),
        {code:'REVIEW_CHANGED'})
      assert.equal((await review(id)).status,'disputed')
      for (const name of ['bindings import','resolutions import'])
        assert.equal((await mcp(root,name)).error.code,'STALE_PROPOSAL')
      // The opposite order matters too. Renewing the exact same declaration
      // changes the receipt even when no replacement file needs publishing.
      await assert.rejects(overlap(pause=>batch([id],'abstained',pause),async()=>{
        const renewed = await batch([id],outcome)
        assert.deepEqual(renewed.counts,{[outcome]:1})
        assert.equal(renewed.written,false)
      }),{code:'REVIEW_CHANGED'})
      assert.equal((await review(id)).status,outcome)
      assert.equal((await ask('uncertainty inspect',{id})).uncertainty.status,'pending')
    }))

test('a v3 reader preserves old receipts without migrating until the first write',
  workspace(async({root,ask,batch,review,ids:[id]})=>{
    await batch([id],'abstained')
    const before = await review(id)
    const state = path.join(root,'.invaria','state.sqlite')
    // Simulate the on-disk schema of an earlier release with an independent
    // fixture writer. Check it read-only, outside the application's store.
    const inspect = mode=>execFileSync(process.env.INVARIA_PYTHON||'python3',['-I','-B','-S','-c',`
import pathlib, sqlite3, sys
url = pathlib.Path(sys.argv[1]).as_uri() + '?mode=' + sys.argv[2]
with sqlite3.connect(url, uri=True) as db:
    if sys.argv[2] == 'rw':
        db.executescript('DROP TRIGGER bump_receipt_version; DROP TABLE analysis_receipt_versions;')
    print(db.execute("SELECT count(*) FROM sqlite_master WHERE name='analysis_receipt_versions'").fetchone()[0])
`,state,mode],{encoding:'utf8'}).trim()
    assert.equal(inspect('rw'),'0')
    const exists = ()=>inspect('ro')==='1'
    assert.deepEqual(await review(id),before)
    assert.equal((await ask('bindings context',{ids:[id]})).total,1)
    assert(!exists())
    await assert.rejects(overlap(pause=>batch([id],'proposed',pause),async()=>{
      await batch([id],'abstained')
      assert(exists())
    }),{code:'REVIEW_CHANGED'})
    assert.deepEqual(await review(id),before)
    assert.deepEqual((await batch([id],'proposed')).counts,{proposed:1})
  }))
