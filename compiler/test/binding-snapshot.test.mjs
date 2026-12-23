import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { server } from '../../integrations/mcp/server.mjs'
import { bus } from '../commands/index.mjs'
import { bindingsFile, resolutionsFile, limits, readSetting, snapshot, sourceDirectories } from '../core/snapshot.mjs'
import { digest, hash } from '../core/util.mjs'
import { transaction } from '../core/store.mjs'
import { observe } from '../watch.mjs'
import { fixture, repo } from './helpers.mjs'

const api = root => (name,args={}) => bus.dispatch(name,args,{root})
const empty = {version:1, bindings:[]}
const published = {schema:3, resolutions:[]}
const initial = {'src/flow.ts':'export function flow() {}'}
const read = (root,file) => fs.readFileSync(path.join(root,file),'utf8')
const guard = 'src/client/guard.ts'
const guarded = "import {Submit} from './submit.ts'\nexport function guard(op:string) {if(op==='Publish') Submit(op)}"
const submit = 'src/client/submit.ts'
const proposal = {id:'submit',from:submit+'#Submit',kind:'call',
  target:'src/publishing/api.ts#Publish',expression:"actions[op]('note', 'draft')",
  evidence:[guard+'#guard'],complete:true,rationale:'private proposed rationale'}
const declarations = {[guard]:guarded,[bindingsFile]:{version:1,bindings:[proposal]}}

function repository(root) {
  const git = (...args)=>execFileSync('git',['-c','user.name=Invaria','-c','user.email=static@example.invalid',
    '-c','commit.gpgSign=false','-c','core.hooksPath=/dev/null',...args],{cwd:root,encoding:'utf8',stdio:'pipe'}).trim()
  git('init','-q','-b','main')
  return {git,commit(){
    git('add','-A','--','.',':!.invaria')
    git('commit','-qm','fixture')
    return git('rev-parse','HEAD')
  }}
}

async function withMcp(root,run) {
  let response
  const client = server(root,data=>{ response = data.result.structuredContent })
  async function call(name,args={}) {
    await client.onLine(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'invaria_'+name,arguments:args}}))
    return response
  }
  try { await run(call) } finally { client.close() }
}

test('bindings belong to the selected snapshot, separate from static source and exported decisions',()=>fixture(initial,(root,put)=>{
  const {commit} = repository(root)
  const before = snapshot(root)
  assert.equal(before.bindingsText,null)
  assert.equal(before.snapshotSha,digest([before.roots,before.hashes,JSON.stringify(before.profile)]))
  put({[bindingsFile]:empty})
  const pinned = commit()
  const disk = snapshot(root)
  assert.notEqual(disk.snapshotSha,before.snapshotSha)
  assert.equal(disk.bindingsSha,hash(read(root,bindingsFile)))
  assert.deepEqual(disk.sources,before.sources)
  assert.deepEqual(disk.hashes,before.hashes)
  put({[resolutionsFile]:published})
  assert.deepEqual(snapshot(root),disk)
  const review = snapshot(root,null,undefined,{review:true})
  assert.equal(review.resolutionsSha,hash(read(root,resolutionsFile)))
  assert.equal(review.snapshotSha,disk.snapshotSha)
  put({[bindingsFile]:null})
  assert.deepEqual(snapshot(root),before)
  assert.deepEqual(snapshot(root,pinned),{...disk,revision:pinned})
  for (const name of [bindingsFile,resolutionsFile]) assert.throws(()=>sourceDirectories(name))
}))

test('binding and archive readers reject unsafe files and failed captures roll back',()=>fixture(initial,async(root,put)=>{
  const run = api(root)
  const {commit} = repository(root)
  const prior = await run('sync')
  const file = path.join(root,bindingsFile)
  const reader = () => readSetting(root,bindingsFile)
  assert.equal(readSetting(root,'missing/other.json'),null)
  put({'data/review.json':empty})
  assert.equal(readSetting(root,'data/review.json'),read(root,'data/review.json'))
  fs.symlinkSync('data',path.join(root,'alias'),'dir')
  for (const name of ['../other','/etc/hosts','.git/config','.invaria/state.sqlite','alias/review.json'])
    assert.throws(()=>readSetting(root,name))
  fs.symlinkSync('data/review.json',file)
  assert.throws(reader,/symbolic link/)
  await assert.rejects(run('sync'),/symbolic link/)
  const linked = commit()
  assert.throws(()=>snapshot(root,linked),/Unsupported Git entry/)
  fs.unlinkSync(file)
  fs.writeFileSync(file,Buffer.from([255]))
  assert.throws(reader,/utf-8/i)
  await assert.rejects(run('sync'),/utf-8/i)
  put({[bindingsFile]:' '.repeat(limits.config+1)})
  assert.throws(reader,/1 MiB/)
  await assert.rejects(run('sync'),/1 MiB/)
  assert.throws(()=>snapshot(root,commit()),/1 MiB/)
  assert.equal((await run('status')).generationId,prior.generationId)
  assert.equal((await run('history')).total,1)
}))

test('only decision archives use the larger limit on disk and in Git',()=>fixture(initial,(root,put)=>{
  const {commit} = repository(root)
  const body = JSON.stringify(published)+' '.repeat(limits.config)
  put({[resolutionsFile]:body})
  assert.throws(()=>readSetting(root,resolutionsFile),/1 MiB/)
  assert.equal(readSetting(root,resolutionsFile,limits.resolutions),body)
  const review = ref=>snapshot(root,ref,undefined,{review:true})
  assert.equal(review(commit()).resolutionsSha,hash(body))
  assert.equal(review().resolutionsSha,hash(body))
  fs.truncateSync(path.join(root,resolutionsFile),limits.resolutions+1)
  assert.throws(()=>review(),/12 MiB/)
  assert.throws(()=>readSetting(root,resolutionsFile,limits.resolutions),/12 MiB/)
}))

test('target body drift invalidates a business call from a syntax-free language plugin',()=>fixture({
  'src/caller.demo':'send','src/action.ts':'export function action(){return 1}',
  'src/guard.ts':'export function guard(){return true}',
  [bindingsFile]:{version:1,bindings:[{id:'send',from:'src/caller.demo#start',kind:'call',
    target:'src/action.ts#action',evidence:['src/guard.ts#guard'],expression:'send',
    rationale:'The only registered handler for this message',complete:true}]}
},async(root,put)=>{
  const run = api(root)
  await run('plugin install',{source:path.join(repo,'examples/plugins/language.mjs')})
  const {facts} = await run('facts')
  assert.equal(facts.uncertainties[0].astDigest,undefined)
  assert(facts.symbols.find(s=>s.id==='src/action.ts#action').astDigest)
  const {change:{imported:[id]}} = await run('bindings import')
  assert((await run('model')).model.calls.some(row=>row.uncertaintyId===id))
  put({'src/action.ts':'export function action(){return 2}'})
  assert.deepEqual((await run('sync')).stale,[id])
  assert(!(await run('model')).model.calls.some(row=>row.uncertaintyId===id))
}))

test('watch captures declaration changes with no source edits or implicit imports',{timeout:15000},()=>fixture(initial,async(root,put)=>{
  const run = api(root)
  const before = await run('sync')
  const {promise,resolve} = Promise.withResolvers()
  const stop = observe(root,before.roots,resolve,30)
  try {
    put({[bindingsFile]:empty})
    const after = await promise
    assert.equal(after.error,undefined)
    assert.equal(after.generationId,before.generationId+1)
    assert.equal(after.factsSha,before.factsSha)
    assert.notEqual(after.snapshotSha,before.snapshotSha)
    assert.deepEqual(after.diff,{changed:[],removed:[]})
    assert.deepEqual(after.builds[0].stats.parsed,[])
    assert.equal((await run('sync',{full:true})).snapshotSha,after.snapshotSha)
  } finally { stop() }
}))

test('plugin undo rebuilds from committed binding bytes even after an unsynced edit',()=>fixture(
  {...initial,[bindingsFile]:empty},async(root,put)=>{
    const run = api(root)
    const before = await run('sync')
    const original = read(root,bindingsFile)
    await run('plugin disable',{id:'lang-ecmascript'})
    put({[bindingsFile]:null})
    const restored = await run('undo')
    assert.equal(restored.snapshotSha,before.snapshotSha)
    assert.equal(await transaction(root,'read',({read})=>read.bindingsText()),original)
    assert.notEqual((await run('sync')).snapshotSha,before.snapshotSha)
  }))

test('unrelated exports cannot overwrite business declarations or reviewed decisions',()=>fixture('review',async(root,put)=>{
  const run = api(root)
  put({[bindingsFile]:empty,[resolutionsFile]:published})
  await run('sync',{initFromRepo:true})
  const prior = await run('history')
  for (const file of [bindingsFile,resolutionsFile]) {
    const original = read(root,file)
    await assert.rejects(run('export',{out:file}),{code:'INVALID_OUTPUT'})
    await assert.rejects(run('policy export',{file}),{code:'INVALID_OUTPUT'})
    if (file===bindingsFile) await assert.rejects(run('resolutions export',{file}),{code:'INVALID_OUTPUT'})
    assert.equal(read(root,file),original)
  }
  assert.deepEqual(await run('history'),prior)
  assert.equal((await run('resolutions export')).file,path.join(root,resolutionsFile))
  assert.equal((await run('policy export')).file,path.join(root,'invaria.json'))
}))

test('PR proposals cannot turn a blocked dynamic call into an accepted declaration',()=>fixture('review',async(root,put)=>{
  const {commit} = repository(root)
  const run = api(root)
  put({[guard]:guarded})
  const base = commit()
  put(declarations)
  const config = commit()
  // Even a valid declaration and matching archive are only proposals here.
  const archive = await fixture('review',async(other,write)=>{
    write(declarations)
    const fresh = api(other)
    await fresh('sync',{initFromRepo:true})
    assert.equal((await fresh('bindings import')).verdict,'pass')
    await fresh('resolutions export')
    return read(other,resolutionsFile)
  })
  put({[resolutionsFile]:archive})
  const head = commit()
  put({[bindingsFile]:null,[resolutionsFile]:null})
  const synced = await run('sync',{initFromRepo:true})
  assert.equal(synced.verdict,'blocked')
  const {review} = await run('pr',{base,head,out:'report'})
  assert.equal(review.policy.requiresApproval,true)
  assert.equal(review.policy.bindingsChanged,true)
  assert.equal(review.policy.resolutionsChanged,true)
  assert.equal(review.verdict,'blocked')
  assert.equal(review.base.bindingsSha,null)
  assert.equal(review.head.bindingsSha,snapshot(root,head).bindingsSha)
  assert.deepEqual(review.files,{added:[],removed:[],modified:[]})
  assert.doesNotMatch(read(root,'report/model.json'),/private proposed rationale/)
  assert.match(read(root,'report/report.md'),/业务绑定有变化/)
  assert.match(read(root,'report/report.md'),/导出的裁决有变化/)
  const lockOnly = (await run('pr',{base:config,head})).review
  assert.equal(lockOnly.policy.bindingsChanged,false)
  assert.equal(lockOnly.policy.resolutionsChanged,true)
  assert.equal(lockOnly.policy.requiresApproval,true)
  const removed = (await run('pr',{base:config,head:'WORKTREE'})).review
  assert.equal(removed.policy.bindingsChanged,true)
  assert.equal(removed.policy.requiresApproval,true)
  assert.equal((await run('status')).generationId,synced.generationId)
}))

test('CI collects binding and resolution files for independent approval',()=>fixture('market',(root,put)=>{
  const {git,commit} = repository(root)
  const base = commit()
  put({[bindingsFile]:empty,[resolutionsFile]:published})
  const proposed = commit()
  git('switch','-q','--detach',base)
  git('merge','--no-ff','-qm','Synthetic PR',proposed)
  const head = git('rev-parse','HEAD')
  git('switch','-q','--detach',base)
  execFileSync('bash',[path.join(repo,'compiler/gate.sh'),'.',base,head],{
    cwd:root,timeout:60000,stdio:'pipe',env:{...process.env,GITHUB_OUTPUT:path.join(root,'result'),GITHUB_STEP_SUMMARY:''}
  })
  assert.equal(read(root,'result').trim(),'review=true')
  assert.deepEqual(read(root,'output/review/trusted-changes.txt').trim().split('\n'),[bindingsFile,resolutionsFile])
  const {review} = JSON.parse(read(root,'output/review/verdict.json'))
  assert.equal(review.head.verdict,'pass')
  assert.equal(review.verdict,'review')
  assert.equal(review.policy.requiresApproval,true)
  assert.equal(git('rev-parse','HEAD'),base)
}))

test('CI restores only a reviewed Git baseline on opt-in and revalidates it against the merge',async()=>{
  const archive = await fixture('bindings',async root=>{
    const run = api(root)
    await run('sync',{initFromRepo:true})
    await run('bindings import')
    await run('resolutions export')
    return read(root,resolutionsFile)
  })
  for (const scenario of ['default','restore','drift','missing']) await fixture('bindings',(root,put)=>{
    const {git,commit} = repository(root)
    if (scenario!=='missing') put({[resolutionsFile]:archive})
    const base = commit()
    const file = 'src/client/settings.ts'
    put({[file]:scenario==='drift' ? read(root,file).replace('Publish','Save') : '// note\n'+read(root,file),
      [resolutionsFile]:scenario==='missing'?archive:published})
    const proposed = commit()
    git('switch','-q','--detach',base)
    git('merge','--no-ff','-qm','Synthetic PR',proposed)
    const head = git('rev-parse','HEAD')
    git('switch','-q','--detach',base)
    // Deliberately disagree with the Git blob. Neither this local version
    // nor a replacement proposed in the merge should supply decisions.
    put({[resolutionsFile]:'untrusted workspace archive'})
    const env = {...process.env,GITHUB_OUTPUT:path.join(root,'result'),GITHUB_STEP_SUMMARY:''}
    if (scenario==='default') delete env.INVARIA_USE_BASE_RESOLUTIONS
    else env.INVARIA_USE_BASE_RESOLUTIONS='true'
    const result = spawnSync('bash',[path.join(repo,'compiler/gate.sh'),'.',base,head],
      {cwd:root,timeout:60000,encoding:'utf8',env})
    assert.equal(result.status,{default:1,restore:0,drift:1,missing:2}[scenario],result.stderr)
    if (scenario==='missing') {
      assert.match(result.stderr,/Missing resolutions file/)
      return
    }
    const {review} = JSON.parse(read(root,'output/review/verdict.json'))
    assert.equal(review.policy.resolutionsChanged,true)
    assert.equal(review.base.verdict,scenario==='default'?'blocked':'pass')
    assert.equal(review.head.verdict,scenario==='restore'?'pass':'blocked')
    assert.equal(review.resolutionsBecameStale.length,scenario==='drift'?1:0)
    if (scenario==='restore') {
      const {change} = JSON.parse(read(root,'output/review/base-resolutions.json'))
      assert.equal(change.ref,base)
      assert.equal(change.imported.length,1)
      assert.equal(read(root,'result').trim(),'review=true')
    }
  })
})

test('MCP cannot replace human business decisions even when partial or stale',async()=>{
  for (const complete of [false,true]) await fixture('review',async(root,put)=>{
    const run = api(root)
    put({...declarations,[bindingsFile]:{version:1,bindings:[{...proposal,complete}]}})
    await run('sync',{initFromRepo:true})
    const {change} = await run('bindings import')
    const [id] = change.imported
    const decision = {id,rationale:'Review the guarded dispatch'}
    const inspect = async()=> (await run('uncertainty inspect',{id})).uncertainty
    await withMcp(root,async call=>{
      const denied = async (name,args)=>assert.equal((await call(name,args)).error?.code,'HUMAN_REQUIRED',name)
      assert.equal((await inspect()).status,complete?'resolved':'partial')
      await denied('uncertainty_reopen',decision)
      if (!complete) {
        await denied('uncertainty_dismiss',decision)
        await denied('uncertainty_resolve',{...decision,to:proposal.target})
      }
      put({[guard]:guarded.replace("op==='Publish'","op==='Publish' && op.length>0")})
      assert.deepEqual((await run('sync')).stale,[id])
      const before = await run('history')
      const {reviewDigest} = await run('bindings preview')
      await denied('bindings_import',{reviewDigest})
      await denied('uncertainty_reopen',decision)
      await denied('uncertainty_dismiss',decision)
      await denied('uncertainty_resolve',{...decision,to:proposal.target})
      assert.deepEqual(await run('history'),before)
      assert.equal((await inspect()).status,'stale')
      await run('bindings import',{reviewDigest})
      assert.equal((await inspect()).status,complete?'resolved':'partial')
    })
  })
})

test('MCP escalation still requires a human after the source changes',()=>fixture('review',async(root,put)=>{
  const run = api(root)
  put(declarations)
  await run('sync',{initFromRepo:true})
  const {id} = (await run('uncertainties')).items.find(item=>item.site.file===submit)
  const decision = {id,rationale:'A human must confirm the entry'}
  await withMcp(root,async call=>{
    assert.equal((await call('uncertainty_escalate',decision)).change.after,'escalated')
    put({[submit]:read(root,submit).replace('return actions','if(!op) return; return actions')})
    assert.deepEqual((await run('sync')).stale,[id])
    const prior = await run('status')
    const {reviewDigest} = await run('bindings preview')
    for (const [name,args] of [['bindings_import',{reviewDigest}],['uncertainty_reopen',decision],
      ['uncertainty_dismiss',decision],['uncertainty_resolve',{...decision,to:proposal.target}]])
      assert.equal((await call(name,args)).error?.code,'HUMAN_REQUIRED',name)
    assert.deepEqual(await run('status'),prior)
    assert.equal((await run('bindings import',{reviewDigest})).verdict,'pass')
  })
}))

test('source names with interior spaces have distinct identities on disk, in Git and in the graph',()=>
  fixture({
    'src/io adapters/load file.ts':'export function run(){ return 1 }',
    'src/io_adapters/load_file.ts':'export function run(){ return 2 }',
    'src/use.ts':"import {run} from './io adapters/load file'; export function use(){return run()}"
  },async (root,put)=>{
    const {commit} = repository(root)
    const disk = snapshot(root), rev = commit()
    assert.deepEqual(snapshot(root,rev),{...disk,revision:rev})
    assert.equal(Object.keys(disk.hashes).length,3)
    const run = api(root)
    await run('sync')
    assert.deepEqual((await run('facts')).facts.calls.map(c=>c.to),['src/io adapters/load file.ts#run'])
    put({'src/io adapters/load file.ts':'export function run(){ return 3 }'})
    assert.equal((await run('sync')).factsSha,(await run('sync',{full:true})).factsSha)
    assert.throws(()=>sourceDirectories(['repo root']))
    assert.throws(()=>readSetting(root,'src/io adapters/a.json'),{code:'INVALID_INPUT'})
    for (const part of ['leading ', ' trailing','tab\tinside','line\nbreak','.git ', 'a#b']) {
      const file = 'src/'+part+'/input.ts'
      put({[file]:'export const safe=1'})
      assert.throws(()=>snapshot(root),/Unsupported snapshot/)
      put({[file]:null})
    }
    fs.symlinkSync('use.ts',path.join(root,'src','file name.ts'))
    assert.throws(()=>snapshot(root),/symbolic link/)
  }))
