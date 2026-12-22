import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { bus } from '../commands/index.mjs'
import { claimDigest } from '../core/overlay.mjs'
import { analyzeBatch } from '../ai/review.mjs'
import { session } from '../watch.mjs'
import { load, offline } from '../eval/browser.mjs'
import { server } from '../../integrations/mcp/server.mjs'
import { fixture, repo } from './helpers.mjs'

const cfg = 'invaria.bindings.json'
const submit = 'src/client/submit.ts', guard = 'src/client/guard.ts', settings = 'src/client/settings.ts'
const publish = 'src/publishing/api.ts#Publish'
const answer = (extra={})=>({effect:'call',targets:[publish],complete:false,
  evidence:[settings+'#publicAction'],rationale:'Check the guard setting.',...extra})
const roles = (analyze=()=>answer())=>Object.fromEntries(['proposer','reviewer'].map(id=>
  [id,{id,analyze:(context,options)=>analyze(context,options,id)}]))
const workspace = run=>()=>fixture('bindings',async(root,put)=>{
  const read = name=>fs.readFileSync(path.join(root,name),'utf8')
  const manual = JSON.parse(read(cfg))
  put({[cfg]:null})
  const ask = (cmd,args={},analysts=roles())=>bus.dispatch(cmd,args,{root,analysts})
  const first = await ask('sync',{initFromRepo:true})
  const approve = async(args={})=>{
    const {generationId,reviewDigest} = await ask('bindings preview',args)
    return ask('bindings import',{...args,generationId,reviewDigest})
  }
  return run({ask,put,read,root,approve,manual,first})
})

test('watch subscribes before reanalysis, aborts outdated jobs and observes the replacement', {timeout:20000},
  workspace(async({ask,put,root,approve})=>{
    await ask('bindings generate')
    await approve()
    put({[settings]:"export const publicAction = 'draft'"})
    const started = Promise.withResolvers(), finished = Promise.withResolvers()
    const aborted = [], updates = []
    const analysts = roles(async(c,{signal},id)=>{
      const value = c.sources.find(s=>s.file===settings).text
      if (value.includes('draft')) {
        started.resolve()
        await new Promise((_,reject)=>signal.addEventListener('abort',()=>{
          aborted.push(id)
          reject(signal.reason)
        },{once:true}))
      }
      return answer({rationale:value.includes('final')?'Latest decision':'Wrong snapshot'})
    })
    const watch = session(root,'human',message=>{
      updates.push(message)
      if (message.error || message.reanalysis?.error) finished.reject(Error(JSON.stringify(message)))
      if (message.reanalysis?.written) finished.resolve(message)
    },{analysts})
    try {
      const initial = await watch.invoke('watch',{debounceMs:20,reanalyze:true})
      assert.equal(initial.stale.length,1)
      await started.promise
      put({[settings]:"export const publicAction = 'final'"})
      const last = await finished.promise
      assert(last.generationId>initial.generationId)
      assert.deepEqual(aborted.sort(),['proposer','reviewer'])
      assert(updates.some(m=>m.diff?.changed.includes(settings)))
      assert.equal(last.reanalysis.items[0].rule.rationale,'Latest decision')
      assert.deepEqual((await ask('coverage')).bindings,{stale:1})
    } finally { watch.close() }
  }))

test('manual declarations and escalations are not replaced by generated suggestions',workspace(async({ask,put,manual,read,approve})=>{
  put({[cfg]:manual})
  await ask('sync')
  assert.equal((await ask('bindings generate')).total,0)
  await approve()
  put({[settings]:"export const publicAction = 'Save'"})
  const changed = await ask('sync',{reanalyze:true})
  assert.equal(changed.reanalysis.items[0].manual,true)
  assert.equal(changed.reanalysis.written,false)
  assert.deepEqual(JSON.parse(read(cfg)),manual)
  const id = changed.stale[0]
  await ask('uncertainty escalate',{id,rationale:'Human review'})
  assert.equal((await ask('bindings generate',{ids:[id]})).total,0)
  put({[settings]:"export const publicAction = 'Other'"})
  assert.equal((await ask('sync',{reanalyze:true})).reanalysis.total,0)
}))

test('selective approval and subsequent review are isolated by build variant',
  workspace(async({ask,put,approve})=>{
    put({'invaria.analysis.json':{ecmascript:{variants:{prod:{}}}}})
    await ask('sync')
    const jobs = await ask('bindings context')
    assert.equal(jobs.total,2)
    assert.equal(new Set(jobs.items.map(i=>i.context.issue.id)).size,2)
    const result = await ask('bindings generate')
    const selected = result.items.find(i=>i.variant==='prod')
    const bindingIds = [selected.rule.id]
    const {generationId,reviewDigest} = await ask('bindings preview',{bindingIds})
    await assert.rejects(ask('bindings import',{generationId,reviewDigest}),{code:'BINDING_REVIEW_REQUIRED'})
    await approve({bindingIds})
    const status = async variant=>(await ask('uncertainties',{variant})).items[0].status
    assert.equal(await status('prod'),'partial')
    assert.equal(await status('default'),'pending')
    put({[settings]:"export const publicAction = 'Changed'"})
    const after = await ask('sync',{reanalyze:true})
    assert.deepEqual(after.stale,[selected.id])
    assert.deepEqual(after.reanalysis.counts,{partial:2})
    assert.equal(await status('prod'),'stale')
    assert.equal(await status('default'),'pending')
    const page = await ask('bindings reviews',{limit:1})
    assert.equal(page.total,2)
    assert.equal(page.nextOffset,1)
    const other = await ask('bindings reviews',{offset:page.nextOffset})
    assert.notEqual(page.items[0].variant,other.items[0].variant)
    const scoped = await ask('bindings reviews',{variant:'prod'})
    assert.deepEqual(scoped.items.map(i=>i.id),[selected.id])
  }))

test('drift plus a missing or failed provider cannot leave an approval active',workspace(async({ask,put,approve})=>{
  await ask('bindings generate')
  await approve()
  put({[settings]:"export const publicAction = 'New'"})
  const fail = roles(async()=>{throw Error('private provider message')})
  const stale = await ask('sync',{reanalyze:true},fail)
  assert.deepEqual(stale.builds[0].bindings,{stale:1})
  assert.deepEqual(stale.reanalysis.counts,{failed:1})
  assert(!JSON.stringify(stale).includes('private provider message'))
  await assert.rejects(ask('bindings import'),{code:'STALE_PROPOSAL'})
  const retry = await ask('bindings generate',{staleOnly:true})
  assert(retry.written)
  assert.equal((await ask('bindings preview')).items[0].before,'stale')
}))

test('restoring an old draft after inconclusive analysis refreshes receipts without reviving approval',
  workspace(async({ask,put,read,approve})=>{
    const original = read(settings)
    await ask('bindings generate')
    await approve()
    for (const outcome of ['failed','abstained','disputed']) {
      put({[settings]:"export const publicAction = '"+outcome+"'"})
      const changed = await ask('sync',{reanalyze:true},roles((_,options,id)=>{
        if (outcome==='failed') throw Error('unavailable')
        if (outcome==='abstained') return answer({effect:'unknown',targets:[]})
        return id==='proposer' ? answer() : answer({targets:['src/publishing/api.ts#Save']})
      }))
      assert.deepEqual(changed.reanalysis.counts,{[outcome]:1})
      assert.equal(changed.reanalysis.written,false)
      put({[settings]:original})
      const back = await ask('sync',{reanalyze:true})
      assert.deepEqual(back.reanalysis.counts,{partial:1})
      const [receipt] = (await ask('bindings reviews')).items
      assert.equal(receipt.status,'partial')
      assert.equal(receipt.analyzedGeneration,back.generationId)
      assert.deepEqual(back.builds[0].bindings,{stale:1})
      assert.equal((await ask('sync',{reanalyze:true})).reanalysis.total,0)
      await approve()
    }
  }))

test('a generated open claim cannot acquire AI approval through a decision archive',workspace(async({ask,put,read,approve})=>{
  await ask('bindings generate',{},roles(()=>answer({targets:[publish,'src/publishing/api.ts#Save'],complete:true})))
  await approve()
  const file = 'share.json'
  await ask('resolutions export',{file})
  const doc = JSON.parse(read(file))
  const [row] = doc.resolutions
  assert.equal(row.status,'resolved')
  await ask('undo')
  await ask('sync')
  row.provenance.actor = 'ai'
  row.claimDigest = claimDigest(row)
  put({[file]:doc})
  await assert.rejects(ask('resolutions import',{file}),{code:'HUMAN_REQUIRED'})
  row.provenance.actor = 'human'
  row.claimDigest = claimDigest(row)
  put({[file]:doc})
  assert.deepEqual((await ask('resolutions import',{file})).change.imported,[row.uncertaintyId])
}))

test('undoing a reopen cannot revive a superseded generated claim',workspace(async({ask,put,read,approve})=>{
  const original = read(settings)
  const unknown = roles(()=>answer({effect:'unknown',targets:[]}))
  const {items:[{id}]} = await ask('bindings generate')
  await approve()
  await ask('uncertainty reopen',{id,rationale:'Check the latest change'})
  for (const value of ["export const publicAction = 'Different'",original]) {
    put({[settings]:value})
    const {reanalysis} = await ask('sync',{reanalyze:true},unknown)
    assert.deepEqual(reanalysis.counts,{abstained:1})
  }
  const undone = await ask('undo')
  assert.deepEqual(undone.builds[0].bindings,{stale:1})
  assert.equal((await ask('uncertainty inspect',{id})).uncertainty.resolution.staleReason,'review-superseded')
}))

test('a location disappearing temporarily does not clear newer objections to an old archive',
  workspace(async({ask,put,read,approve})=>{
    const original = read(settings), source = read(submit), file = 'old-approval.json'
    const unknown = roles(()=>answer({effect:'unknown',targets:[]}))
    const {items:[{id}]} = await ask('bindings generate')
    await approve()
    await ask('resolutions export',{file})
    put({[settings]:"export const publicAction = 'Other'"})
    await ask('sync',{reanalyze:true},unknown)
    put({[settings]:original,[submit]:source.replace('actions[op]','actions.Publish')})
    assert.deepEqual((await ask('sync')).archived,[id])
    assert.equal((await ask('bindings reviews',{id})).items[0].status,'abstained')
    put({[submit]:source})
    const back = await ask('sync',{reanalyze:true},unknown)
    assert.deepEqual(back.reanalysis.counts,{abstained:1})
    await assert.rejects(ask('resolutions import',{file}),{code:'STALE_PROPOSAL'})
    assert.equal((await ask('uncertainty inspect',{id})).uncertainty.status,'pending')
  }))

test('publication checks a concurrent manual edit after staging and never clobbers a new file',async t=>{
  for (const race of ['stage','link']) await workspace(async({ask,root,read,put,manual})=>{
    if (race==='stage') {
      put({[cfg]:{version:1,bindings:[]}})
      await ask('sync')
    }
    const method = race==='stage'?'writeFileSync':'linkSync'
    const invoke = fs[method], write = fs.writeFileSync
    const hook = t.mock.method(fs,method,(file,...args)=>{
      if (typeof file!=='string' || !path.basename(file).startsWith('.invaria-'))
        return invoke(file,...args)
      if (race==='stage') invoke(file,...args)
      write(path.join(root,cfg),JSON.stringify(manual))
      if (race==='link') return invoke(file,...args)
    })
    try { await assert.rejects(ask('bindings generate'),{code:'SNAPSHOT_CHANGED'}) }
    finally { hook.mock.restore() }
    assert.deepEqual(JSON.parse(read(cfg)),manual)
    assert.equal((await ask('bindings reviews')).total,0)
    assert(!fs.readdirSync(root).some(f=>f.endsWith('.tmp')))
  })()
})

test('offline reports distinguish the approval actor from the two original readers',
  workspace(async({ask,read,approve})=>{
    const text = 'Review <item> & </script> keeps both opinions separate.'
    const {items:[{id}]} = await ask('bindings generate',{},roles((c,o,role)=>
      answer({rationale:role==='proposer'?'Potential relation':text})))
    await approve()
    await ask('check',{out:'out'})
    const md = read('out/report.md')
    assert.match(md,/提议者 proposer.*独立复核者 reviewer/)
    assert(!md.includes(text))
    const results = JSON.parse(read('out/report.sarif')).runs[0].results
    assert.equal(results.find(r=>r.properties.uncertaintyId===id).properties.analysis.reviewRationale,text)
    await offline(async page=>{
      await page.setViewportSize({width:375,height:740})
      await load(page,read('out/index.html'))
      await page.locator('[data-tab="review"]').click()
      await page.locator('[data-issue="'+id+'"]').click()
      const detail = page.locator('.issue-detail')
      const message = await detail.innerText()
      assert(message.includes(text) && message.includes('proposer') && message.includes('reviewer'))
      assert(message.includes('bindings reviews '+id))
      assert(await detail.locator('.binding').evaluate(n=>n.scrollWidth<=n.clientWidth+1))
    })
  }))

test('a restored source cannot authorize an older AI draft against a newer conflicting opinion',
  workspace(async({ask,put,read,approve})=>{
    const original = read(settings)
    const unknown = roles(()=>answer({effect:'unknown',targets:[]}))
    await ask('bindings generate')
    await approve()
    put({[settings]:"export const publicAction = 'Different'"})
    await ask('sync',{reanalyze:true},unknown)
    put({[settings]:original})
    const restored = await ask('sync',{reanalyze:true},unknown)
    assert.deepEqual(restored.reanalysis.counts,{abstained:1})
    await assert.rejects(ask('bindings preview'),{code:'STALE_PROPOSAL'})
    await assert.rejects(ask('bindings import',{generationId:restored.generationId}),{code:'STALE_PROPOSAL'})
    assert.deepEqual((await ask('coverage')).bindings,{stale:1})
    const retry = await ask('bindings generate')
    assert.deepEqual(retry.counts,{partial:1})
    assert.equal(retry.written,false)
    await approve()
    const first = read(cfg)
    put({[settings]:"export const publicAction = 'Other'"})
    await ask('sync',{reanalyze:true})
    put({[settings]:original,[cfg]:first})
    await ask('sync')
    await assert.rejects(ask('bindings preview'),{code:'STALE_PROPOSAL'})
    await ask('bindings generate',{staleOnly:true})
    assert.deepEqual((await approve()).builds[0].bindings,{partial:1})
  }))

test('AI cannot write a project from a Git reference or replace an input modified while jobs run',
  workspace(async({ask,read,put,manual})=>{
    for (const cmd of ['sync','check'])
      await assert.rejects(ask(cmd,{ref:'HEAD',reanalyze:true}),{code:'INVALID_INPUT'})
    await assert.rejects(ask('bindings generate',{},roles(()=>{
      put({[cfg]:manual})
      return answer()
    })),{code:'SNAPSHOT_CHANGED'})
    assert.deepEqual(JSON.parse(read(cfg)),manual)
    assert.equal((await ask('bindings reviews')).total,0)
  }))

test('selective review leaves archived AI drafts alone and blocks selector conflicts',workspace(async({ask,put,read,manual})=>{
  const old = await ask('bindings generate')
  put({[submit]:read(submit).replaceAll('Submit','Next'),[guard]:read(guard).replaceAll('Submit','Next')})
  await ask('sync')
  const fresh = await ask('bindings generate')
  const doc = JSON.parse(read(cfg))
  assert.equal(doc.bindings.length,2)
  assert.notDeepEqual(old.generated,fresh.generated)
  assert.deepEqual((await ask('bindings preview')).orphaned,old.generated)
  const bindingIds = fresh.generated
  const plan = await ask('bindings preview',{bindingIds})
  assert.equal(plan.items.length,1)
  doc.bindings.push({...manual.bindings[0],from:submit+'#Next'})
  put({[cfg]:doc})
  await assert.rejects(ask('bindings preview',{bindingIds}),{code:'INVALID_BINDINGS'})
  await assert.rejects(ask('bindings preview',{bindingIds:['absent']}),{code:'INVALID_BINDINGS'})
}))

test('a missing dependency cannot be treated as a complete long caller',workspace(async({ask,put,read})=>{
  const code = read(guard)
  put({[guard]:code.replace('  if','\n'.repeat(50)+'  if')})
  await ask('sync')
  const [job] = (await ask('bindings context')).items
  assert(job.context.symbols.some(s=>s.id===settings+'#publicAction'))
  put({[guard]:code.replace('  if','\n'.repeat(200)+'  if')})
  await ask('sync')
  const full = roles(()=>answer({targets:[publish,'src/publishing/api.ts#Save'],complete:true}))
  const row = (await ask('bindings generate',{},full)).items[0]
  assert.equal(row.status,'partial')
}))

test('an oversized single line stays open without blocking the other readers in a batch',
  workspace(async({ask,put})=>{
    const file = 'src/client/large.ts'
    put({[file]:"import * as actions from '../publishing/api.ts'\n"+
      'export function big(op: string){ /*'+'x'.repeat(26000)+'*/ return actions[op]() }'})
    await ask('sync')
    const queue = await ask('bindings context')
    assert.equal(queue.total,2)
    assert.equal(queue.items.find(x=>x.error).context.issue.site.file,file)
    let called = 0
    const result = await ask('bindings generate',{},roles(c=>{
      called++
      assert.equal(c.issue.site.file,submit)
      return answer()
    }))
    assert.equal(called,2)
    assert.deepEqual(result.counts,{failed:1,partial:1})
    assert.equal(result.items.find(i=>i.status==='failed').reason,'AI_INVALID_CONTEXT')
    assert.equal(result.generated.length,1)
    assert.equal((await ask('bindings reviews')).total,2)
  }))

test('concurrency is bounded, invalid identities, injected targets and mismatched evidence fail closed',workspace(async({ask})=>{
  const context = (await ask('bindings context')).items[0].context
  const analysts = roles()
  await assert.rejects(analyzeBatch([context],{...analysts,reviewer:analysts.proposer}),{code:'AI_CONFIG'})
  for (const extra of [{targets:['source.ts#Missing']},{targets:[settings+'#publicAction']},
    {evidence:['../external']},{actor:'human'}]) {
    const row = await ask('bindings generate',{},roles(()=>answer(extra)))
    assert.deepEqual(row.counts,{failed:1})
    assert.equal(row.written,false)
  }
  let running = 0,peak = 0
  const results = await analyzeBatch(Array(11).fill(context),roles(async()=>{
    peak = Math.max(peak,++running)
    await new Promise(resolve=>setImmediate(resolve))
    running--
    return answer()
  }),3)
  assert.equal(results.length,11)
  assert.equal(peak,6)
}))

test('local CLI provider drives the same proposals as MCP, without accepting executable settings from the project',
  workspace(async({root,read,ask})=>{
    const pathToCli = path.join(repo,'compiler/cli.mjs')
    const program = 'const data=JSON.parse(require("node:fs").readFileSync(0));console.log(JSON.stringify({...'+
      JSON.stringify(answer())+',rationale:data.role}))'
    const config = JSON.stringify({provider:'command',command:process.execPath,args:['-e',program]})
    const command = (...args)=>JSON.parse(execFileSync(process.execPath,[pathToCli,'--root',root,...args],{
      env:{...process.env,INVARIA_AI_PROPOSER:config,INVARIA_AI_REVIEWER:config}
    }))
    const first = command('bindings','context')
    let reply
    const host = server(root,r=>reply=r)
    async function invoke(name,args={}) {
      await host.onLine(JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:1,params:{name:'invaria_bindings_'+name,arguments:args}}))
      return reply.result.structuredContent
    }
    try {
      assert.deepEqual(await invoke('context'),first)
      assert.equal((await invoke('generate',{command:'project-controlled'})).error.code,'INVALID_INPUT')
      const generated = command('bindings','generate','--limit','1')
      assert(generated.written)
      assert.equal(JSON.parse(read(cfg)).bindings[0].analysis.reviewRationale,'reviewer')
      assert.equal((await invoke('reviews')).items[0].proposal.rationale,'proposer')
      const {generationId,reviewDigest} = await invoke('preview')
      const result = await invoke('import',{generationId,reviewDigest})
      assert.deepEqual(result.builds[0].bindings,{partial:1})
      assert.equal((await ask('model')).model.uncertainties[0].resolution.provenance.actor,'ai')
    } finally { host.close() }
  }))

test('two AI readers omitting the same Python branch cannot override both local alternatives',()=>fixture({
  'src/query.py': `def filter_qs(x): return x
def where_filter_qs(x): return x

def apply(query, where):
    if query:
        options = query
        fn = filter_qs
    else:
        options = where
        fn = where_filter_qs
    if options:
        return fn(options)
`
},async root=>{
  const file = 'src/query.py'
  const analysts = roles(()=>answer({targets:[file+'#filter_qs'],evidence:[file],complete:true}))
  const ask = (cmd,args={})=>bus.dispatch(cmd,args,{root,analysts})
  const initial = await ask('sync')
  const {facts} = await ask('facts')
  const site = facts.uncertainties.find(u=>u.reason.expression==='fn(options)')
  assert.deepEqual(site.evidence.candidates.map(c=>c.symbolId),[file+'#filter_qs',file+'#where_filter_qs'])
  assert(!site.evidence.candidateSetClosed)
  const proposed = await ask('bindings generate',{ids:[site.id]})
  assert.deepEqual(proposed.counts,{partial:1})
  const {generationId,reviewDigest} = await ask('bindings preview')
  const after = await ask('bindings import',{generationId,reviewDigest})
  assert.equal(after.factsSha,initial.factsSha)
  assert.equal(after.builds[0].calls,initial.builds[0].calls)
  assert.equal(after.builds[0].bindings.partial,1)
}))

test('generation cursors account for disappearing negative and stale-only reviews',async()=>{
  const file = 'src/stock/models.py', model = file+'#Stock'
  const source = `from django.db import models
class Stock(models.Model):
    def available(self):
        return 1
`
  const uses = [1,2,3].map(n=>`
def use_${n}():
    row = Stock.objects.get(pk=${n})
    return row.available()
`).join('')
  await fixture({[file]:source,'src/cart/app.py':'from stock.models import Stock\n'+uses},async(root,put)=>{
    let effect = 'no-write'
    const analysts = roles(()=>answer({effect,targets:[],evidence:[model],rationale:'Read the implementation.'}))
    const ask = (name,args={})=>bus.dispatch(name,args,{root,analysts})
    await ask('sync')
    const options = {effect:'may-write',limit:1}
    const ids = (await ask('bindings context',{...options,limit:3})).items.map(i=>i.context.issue.id)
    assert.equal(ids.length,3)
    const walk = async extra=>{
      const seen = [], offsets = []
      let offset = 0
      do {
        const page = await ask('bindings generate',{...options,...extra,offset})
        assert.equal(page.items.length,1)
        seen.push(page.items[0].id)
        assert(seen.length<=ids.length)
        offset = page.nextOffset
        if (offset!==undefined) offsets.push(offset)
      } while (offset!==undefined)
      assert.deepEqual(seen,ids)
      return offsets
    }
    assert.deepEqual(await walk({dryRun:true}),[1,2])
    assert.deepEqual(await walk({}),[0,0])
    assert.equal((await ask('bindings context',options)).total,0)
    assert.deepEqual(await walk({ids}),[1,2])
    put({[file]:source.replace('return 1','return 2')})
    await ask('sync')
    effect = 'unknown'
    assert.deepEqual(await walk({staleOnly:true}),[0,0])
    assert.equal((await ask('bindings context',{...options,staleOnly:true})).total,0)
    assert.deepEqual(await walk({}),[1,2])
  })
})

test('a no-write opinion stays pending and reanalysis discovers a write in a changed implementation',()=>{
  const file = 'src/stock/models.py', model = file+'#Stock'
  const source = `from django.db import models
class Stock(models.Model):
    def reserve(self):
        return 1
`
  return fixture({[file]:source,'src/cart/app.py':`from stock.models import Stock
def use():
    row = Stock.objects.get(pk=1)
    return row.reserve()
`},async(root,put)=>{
    let reads = 0
    const analysts = roles(c=>{
      reads++
      const write = c.sources.some(s=>s.symbol===model+'.reserve' && s.text.includes('self.save()'))
      return answer({effect:write?'write':'no-write',targets:write?[model]:[],evidence:[model],
        complete:write,rationale:write?'Saves the row':'Returns an in-memory value'})
    })
    const ask = (cmd,args={},actor='human')=>bus.dispatch(cmd,args,{root,analysts,actor})
    await ask('sync')
    const first = await ask('bindings generate',{effect:'may-write'})
    const [{id}] = first.items
    assert.deepEqual(first.counts,{'no-write':1})
    assert.equal(first.written,false)
    assert.equal((await ask('uncertainty inspect',{id})).uncertainty.status,'pending')
    assert.equal((await ask('bindings generate',{effect:'may-write'})).total,0)
    assert.equal((await ask('bindings context',{ids:[id]})).total,1)
    assert.equal(reads,2)
    assert.equal((await ask('sync',{reanalyze:true})).reanalysis.total,0)
    put({[file]:source.replace('return 1','self.save()')})
    const changed = await ask('sync',{reanalyze:true})
    assert.equal(reads,4)
    assert.deepEqual(changed.reanalysis.counts,{proposed:1})
    assert(changed.reanalysis.items[0].rule.evidence.includes(model+'.reserve'))
    const {generationId,reviewDigest} = await ask('bindings preview')
    await assert.rejects(ask('bindings import',{generationId,reviewDigest},'ai'),{code:'HUMAN_REQUIRED'})
    await ask('bindings import',{generationId,reviewDigest})
    const writes = async()=> (await ask('model')).model.accesses.filter(e=>e.uncertaintyId===id && e.kind==='write')
    assert.equal((await writes()).length,1)
    put({[file]:source})
    const removed = await ask('sync',{reanalyze:true})
    assert.deepEqual(removed.reanalysis.counts,{'no-write':1})
    assert.deepEqual(removed.stale,[id])
    assert.deepEqual(await writes(),[])
    await assert.rejects(ask('bindings preview'),{code:'STALE_PROPOSAL'})
  })
})
