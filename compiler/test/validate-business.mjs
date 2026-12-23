import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { bindingsFile, gitFiles, limits, resolutionsFile } from '../core/snapshot.mjs'
import { digest, hash } from '../core/util.mjs'
import { fixture, repo } from './helpers.mjs'

const read = file => fs.readFileSync(path.join(repo,file))
const pin = JSON.parse(read('compiler/test/saleor/sources.json'))
const models = 'saleor/warehouse/models.py'
const stock = models+'#StockQuerySet.'
const channel = {start:stock+'for_channel_or_country',end:stock+'for_channel'}
const dirs = ['saleor/warehouse','saleor/graphql/meta','saleor/payment/gateways/stripe']
const base = 'e6f8775128e419e84555af85edc9841166404aaf'
const fix = '62c1fd378587345ab245bc242baf52456cde7f51'
const warehouseRules = ()=>JSON.parse(read('examples/business-saleor/invaria.bindings.json'))

function pythonFiles(checkout,ref,roots,count) {
  const {entries} = gitFiles(checkout,ref,roots,file=>file.endsWith('.py'))
  assert.equal(entries.length,count)
  return Object.fromEntries(entries.map(([file,body])=>[file,body.toString()]))
}

// The larger run reads only the pinned Git blobs. Neither mode checks out,
// imports, installs or executes Saleor. All edits are made to disposable copies.
function inputs(checkout) {
  if (checkout) return pythonFiles(checkout,pin.ref,dirs,146)
  const files = {}
  for (const [file,stamp] of Object.entries(pin.files)) {
    const body = read('compiler/test/saleor/'+file)
    assert.equal(hash(body),stamp.sha256,file)
    assert.equal(createHash('sha1').update('blob '+body.length+'\0').update(body).digest('hex'),stamp.gitBlob,file)
    if (file!=='LICENSE') files[file] = body.toString()
  }
  return files
}

const cli = (name,args,{root}) => JSON.parse(execFileSync(process.execPath,[
  path.join(repo,'compiler/cli.mjs'),...name.split(' '),'--root',root,'--input',JSON.stringify(args)
],{maxBuffer:64*1024*1024}))

// Rebuild from source in a second repository without copying the local store.
// Compare a proposed manager-only edit against Git without publishing it.
async function replay(invoke,files,config,archive,bound,proof) {
  const contents = fs.readFileSync(archive.file,'utf8')
  const bytes = Buffer.byteLength(contents)
  assert(bytes>0 && bytes<=limits.resolutions)
  await fixture({...files,[bindingsFile]:config,[resolutionsFile]:contents},async(root,put)=>{
    const run = (name,args={})=>invoke(name,args,{root})
    const git = (...args)=>execFileSync('git',['-c','user.name=Invaria','-c','user.email=static@example.invalid',
      '-c','commit.gpgSign=false','-c','core.hooksPath=/dev/null',...args],{cwd:root,stdio:'pipe'})
    git('init','-q','-b','main')
    git('add','--','saleor',bindingsFile,resolutionsFile)
    git('commit','-qm','Reviewed Saleor subset')
    const base = await run('sync',{src:'saleor'})
    assert.equal((await run('trace',channel)).truth,'unknown')
    const applied = await run('resolutions import',{generationId:base.generationId})
    assert.deepEqual(applied.change.imported.sort(),bound.map(u=>u.id).sort())
    assert.equal(applied.factsSha,base.factsSha)
    const current = (await run('model')).model.uncertainties.filter(u=>u.resolution?.business)
    assert.deepEqual(current.map(u=>u.resolution),bound.map(u=>u.resolution))
    put({[models]:redirectManager(files[models])})
    const {review} = await run('pr',{base:'HEAD',head:'WORKTREE'})
    assert.deepEqual(review.files,{added:[],removed:[],modified:[models]})
    assert.equal(review.policy.requiresApproval,false)
    assert.deepEqual(review.resolutionsBecameStale.map(r=>r.id).sort(),warehouseSites(bound))
    assert(review.resolutionsBecameStale.every(r=>r.reason==='business-evidence-changed'))
    assert.equal((await run('status')).generationId,applied.generationId)
    assert.deepEqual(await run('trace',channel),proof)
  })
  return bytes
}

const warehouseSites = bound => bound.filter(u=>u.site.file.startsWith('saleor/warehouse/')).map(u=>u.id).sort()
const redirectManager = source => source.replace('StockManager = models.Manager.from_queryset(StockQuerySet)',
  'StockManager = models.Manager.from_queryset(WarehouseQueryset)')

// Compare the exact same dispatch and edit with a normal, single-site
// decision. Its parser-derived fingerprints do not include the manager.
async function control(invoke,files,id) {
  return fixture(files,async(root,put)=>{
    const run = (name,args={})=>invoke(name,args,{root})
    await run('sync',{src:'saleor'})
    await run('uncertainty resolve',{id,to:channel.end,actor:'ai',rationale:'Control without manager evidence'})
    put({[models]:redirectManager(files[models])})
    const result = await run('sync')
    assert.deepEqual(result.stale,[])
    const {uncertainty} = await run('uncertainty inspect',{id})
    assert.equal(uncertainty.status,'resolved')
    assert.equal((await run('trace',channel)).truth,'true')
    return uncertainty.status
  })
}

// Replay the upstream warehouse fix (#19876) separately from the controlled
// edits. Both revisions are pinned, with no local changes to either input.
async function validateHistory(checkout) {
  assert(checkout,'--history requires --saleor PATH with both history commits')
  const before = pythonFiles(checkout,base,[dirs[0]],76)
  const after = pythonFiles(checkout,fix,[dirs[0]],76)
  assert.deepEqual(Object.keys(before),Object.keys(after))
  const changed = Object.keys(after).filter(name=>before[name]!==after[name])
  assert.deepEqual(changed,['saleor/warehouse/availability.py','saleor/warehouse/tests/test_stock_availability.py'])
  return fixture({...before,[bindingsFile]:warehouseRules()},async(root,put)=>{
    const run = (name,args={})=>cli(name,args,{root})
    run('sync',{src:'saleor'})
    const {reviewDigest,generationId} = run('bindings preview')
    const {change} = run('bindings import',{reviewDigest,generationId,actor:'ai',actorId:'saleor-demo'})
    assert.equal(change.imported.length,10)
    put(Object.fromEntries(changed.map(name=>[name,after[name]])))
    const incremental = run('sync')
    const full = run('sync',{full:true})
    for (const result of [incremental,full]) {
      assert.deepEqual(result.stale,[])
      assert.deepEqual(result.archived,[])
      assert.deepEqual(result.builds[0].bindings,{resolved:8,partial:2})
    }
    assert.equal(incremental.factsSha,full.factsSha)
    return {base,head:fix,files:Object.keys(after).length,changed,retained:change.imported.length,
      stale:incremental.stale.length,factsSha:full.factsSha,incrementalMatchesFull:true}
  })
}

export async function validateSaleor(checkout,invoke=cli) {
  const files = inputs(checkout)
  const config = warehouseRules()
  if (checkout) config.bindings.push(...JSON.parse(read('examples/business-saleor/dispatch.json')).bindings)
  return fixture({...files,[bindingsFile]:config},async(root,put)=>{
    const run = (name,args={})=>invoke(name,args,{root})
    const trace = ()=>run('trace',channel)
    const lookup = ()=>run('refs',{target:stock+'for_channel_or_country',kind:'unknown'})
    const initial = await run('sync',{src:'saleor'})
    const baseline = initial.builds[0]
    assert.equal((await trace()).truth,'unknown')
    assert.equal((await lookup()).total,0)
    assert.equal((await run('coverage')).parseErrors.total,0)

    const plan = await run('bindings preview')
    assert.equal(plan.generationId,initial.generationId)
    assert.equal(plan.items.length,checkout?12:10)
    assert(plan.items.every(item=>item.before==='pending'))
    const applied = await run('bindings import',{generationId:plan.generationId,
      reviewDigest:plan.reviewDigest,actor:'ai',actorId:'saleor-demo'})
    assert.equal(applied.factsSha,initial.factsSha)
    const {model} = await run('model')
    const bound = model.uncertainties.filter(u=>u.resolution?.business)
    const complete = bound.filter(u=>u.status==='resolved')
    const partial = bound.filter(u=>u.status==='partial')
    const calls = model.calls.filter(c=>c.bindingId)
    assert.equal(complete.length,checkout?9:8)
    assert.equal(partial.length,checkout?3:2)
    assert.equal(calls.length,checkout?13:8)
    assert.equal(model.calls.length,baseline.calls+calls.length)
    assert.equal(model.accesses.length,baseline.accesses)
    assert.equal(model.uncertainties.length,baseline.uncertainties)
    const operations = model.uncertainties.filter(u=>u.reason.code.startsWith('VALUE_'))
    const resumes = model.uncertainties.filter(u=>u.reason.code==='UNRESOLVED_RESUME')
    const dispatch = model.uncertainties.filter(u=>!u.reason.code.startsWith('VALUE_') && u.reason.code!=='UNRESOLVED_RESUME')
    if (!checkout) {
      // Pin every pre-existing operation in the original three-file gate
      // independently of the new, still-unbound parameter observations.
      const positions = dispatch.map(u=>JSON.stringify([u.site,u.subject.effectBound,u.kind,u.reason.expression]))
      assert.equal(digest(positions),'294e4d138603b0beba29cd54e29e048010b5a089cb23e1c448190353078f363c')
      // The same source also consumes values whose producer was reassigned.
      // Preserve the old dispatch digest and pin these additional sites.
      assert.deepEqual(resumes.map(u=>[u.site.line,u.site.column,u.reason.expression]),
        [[128,52],[179,23],[185,22],[606,52],[607,62],[822,52],[890,22]].map(([line,column])=>
          [line,column,line===179?'stocks':'order_lines_info']))
      assert(resumes.every(u=>u.site.file==='saleor/warehouse/management.py' && u.site.end===u.site.line &&
        u.kind==='dynamic-dispatch' && u.status==='pending' && u.subject.effectBound==='may-call' &&
        !u.evidence.candidateSetClosed && !u.evidence.candidates.length))
      assert.deepEqual(operations.map(u=>u.site.line),[286,287,554,937,938,951])
      assert(operations.every(u=>u.status==='pending' && u.subject.effectBound==='may-read' &&
        u.subject.parameter && u.evidence.flow.open && !u.evidence.flow.targets.length))
    }
    for (const binding of config.bindings) {
      const sites = bound.filter(u=>u.resolution.business.id===binding.id)
      assert.deepEqual(sites.map(u=>u.enclosing).sort(),[binding.from].flat().sort())
      for (const u of sites) {
        assert.equal(u.reason.expression,binding.expression)
        assert.equal(u.staticTruth,'unknown')
        assert.equal(u.status,binding.complete?'resolved':'partial')
        const edges = calls.filter(c=>c.uncertaintyId===u.id)
        const targets = binding.targets ?? [binding.target]
        assert.deepEqual(edges.map(c=>c.to).sort(),binding.complete?[...targets].sort():[])
        assert(edges.every(c=>c.bindingId===binding.id && c.provenance==='ai' && c.from===u.enclosing))
        if (!binding.complete) {
          assert.notEqual(u.action,'none')
          for (const target of targets) {
            const refs = await run('refs',{target,kind:'unknown'})
            assert(refs.items.some(r=>r.uncertaintyId===u.id && r.status==='partial'))
            assert.equal((await run('trace',{start:u.enclosing,end:target})).truth,'unknown')
          }
        }
      }
    }
    const proof = await trace()
    assert.deepEqual([proof.truth,proof.staticTruth],['true','unknown'])
    assert.equal(proof.items[0].bindingId,'stock-channel-only')
    assert.deepEqual(proof.assumptions,[proof.items[0].uncertaintyId])
    const withoutEvidence = checkout ? undefined : await control(invoke,files,proof.items[0].uncertaintyId)
    const archiveBytes = await replay(invoke,files,config,await run('resolutions export'),bound,proof)
    const candidate = (await lookup()).items[0]
    const possible = await run('impact',{target:stock+'for_channel_or_country',possible:true})
    assert(possible.items.some(r=>r.uncertaintyId===candidate.uncertaintyId))

    // Change a different query in the same file, then just the Django factory.
    // The second edit leaves all reviewed expressions and method bodies intact.
    const unrelated = files[models].replace('.order_by("pk")','.order_by("-pk")')
    assert.notEqual(unrelated,files[models])
    put({[models]:unrelated})
    const kept = await run('sync')
    assert.notEqual(kept.factsSha,initial.factsSha)
    assert.deepEqual(kept.stale,[])
    assert.equal((await trace()).truth,'true')
    const redirect = redirectManager(unrelated)
    assert.notEqual(redirect,unrelated)
    put({[models]:redirect})
    const changed = await run('sync')
    const affected = warehouseSites(bound)
    assert.deepEqual(changed.stale.sort(),affected)
    assert.equal((await trace()).truth,'unknown')
    assert.equal((await lookup()).total,0)
    const after = (await run('model')).model
    for (const prior of bound.filter(u=>affected.includes(u.id))) {
      const u = after.uncertainties.find(u=>u.id===prior.id)
      assert.equal(u.status,'stale')
      assert.equal(u.resolution.staleReason,'business-evidence-changed')
      for (const key of ['astDigest','codeDigest','dependencyDigest']) assert.equal(u[key],prior[key])
    }
    assert.deepEqual(after.calls.filter(c=>c.bindingId),calls.filter(c=>c.bindingId==='stripe-dispatch'))
    put({[models]:files[models]})
    const restored = await run('sync',{full:true})
    assert.equal(restored.factsSha,initial.factsSha)
    assert.equal((await trace()).truth,'unknown')
    const remaining = (await run('uncertainties',{status:'stale'})).total
    assert.equal(remaining,affected.length)

    return {saleor:pin.ref,files:Object.keys(files).length,rules:config.bindings.length,
      callsBefore:baseline.calls,callsAfter:model.calls.length,uncertainties:baseline.uncertainties,
      dispatchUncertainties:dispatch.length,valueOperations:operations.length,unresolvedResumes:resumes.length,
      resolved:complete.length,partial:partial.length,verdict:model.verdict,archiveBytes,
      unaffectedEditStale:kept.stale.length,managerEditStale:changed.stale.length,
      callsAfterManagerEdit:after.calls.length,autoReactivated:affected.length-remaining,
      ...(withoutEvidence && {withoutEvidence})}
  })
}

if (import.meta.main) {
  const {values} = parseArgs({options:{saleor:{type:'string'},history:{type:'boolean'}}})
  const run = values.history ? validateHistory : validateSaleor
  console.log(JSON.stringify(await run(values.saleor),null,2))
}
