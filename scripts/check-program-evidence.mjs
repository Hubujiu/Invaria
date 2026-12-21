// Run in the trusted final checkout with the reviewed base commit available.
// Only temporary Git objects are written. Never check out or execute a PR.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {execFileSync,spawnSync} from 'node:child_process'

const base=process.argv[2]
assert.equal(process.argv.length,3,'Usage: node scripts/check-program-evidence.mjs BASE_COMMIT')
assert.match(base,/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const trusted=process.cwd()
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-programs-'))
const read=file=>JSON.parse(fs.readFileSync(file))
const guard=`import {registerHooks} from 'node:module'
registerHooks({resolve(id,ctx,next) {
  if(!/^(node:|file:|\\.|\\/)/.test(id))throw Error('Unexpected external import '+id)
  return next(id,ctx)
}})`
const gitInfo=args=>execFileSync('git',['--no-replace-objects',...args],{encoding:'utf8',maxBuffer:64*1024*1024}).trim()
const gitEnv={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:os.devNull,GIT_NO_LAZY_FETCH:'1',
  GIT_DIR:path.join(tmp,'objects.git'),GIT_INDEX_FILE:path.join(tmp,'index'),GIT_WORK_TREE:trusted,
  GIT_ALTERNATE_OBJECT_DIRECTORIES:gitInfo(['rev-parse','--path-format=absolute','--git-path','objects'])}
const git=(args,input)=>execFileSync('git',args,{env:gitEnv,input,encoding:'utf8'}).trim()
try {
  const guardFile=path.join(tmp,'guard.mjs')
  fs.writeFileSync(guardFile,guard)
  process.env.NODE_OPTIONS=gitEnv.NODE_OPTIONS='--import='+pathToFileURL(guardFile).href
  await import(pathToFileURL(guardFile))
  const local=file=>import(pathToFileURL(path.resolve(file)))
  const {archive,context,localInputs,identity,reviewed}=await local('compiler/eval/inputs.mjs')
  const {receipt}=await local('compiler/eval/oracle.mjs')
  const {json,hash}=await local('compiler/snapshot.mjs')
  const live=context(),report=live.verify(),src=localInputs()
  git(['init','-q','--object-format='+gitInfo(['rev-parse','--show-object-format'])])
  const db=archive+'database-reports.json'
  const files=[...src.names,reviewed,db,...Object.values(read(db).suites).map(s=>archive+s.file)]
  const hashes=git(['hash-object','-w','--no-filters','--stdin-paths'],files.join('\n')+'\n').split('\n')
  assert.equal(hashes.length,files.length)
  git(['update-index','-z','--index-info'],files.map((f,i)=>'100644 '+hashes[i]+'\t'+f+'\0').join(''))
  const tree=()=>git(['write-tree']),current=tree()
  const mf='compiler/eval/manifest.json',group='probe-program'
  // Reissue a consistent receipt for every mutation. Malformed program data
  // must still be rejected by the CLI while reading the proposed Git tree.
  function mutation(edit,group='probe-program') {
    const rf='compiler/eval/runtime/'+group+'.json'
    git(['read-tree',current])
    const plan=read(mf),measured=read(rf),staticPlan=plan.languageProbes[group]
    edit(staticPlan,measured)
    const manifest=structuredClone(live.manifest)
    const probes=manifest.languageProbes[group]=Object.fromEntries(Object.entries(staticPlan)
      .map(([id,value])=>[id,{...value,...measured[id]}]))
    const overlay=new Map([[mf,Buffer.from(json(plan))],[rf,Buffer.from(json(measured))]])
    const source={names:src.names,get:f=>overlay.get(f)??src.get(f)}
    const inputs={...live.inputs,...identity(source),manifest:hash(overlay.get(mf))}
    const rows=report.rows.map(r=>r.id.startsWith(group+'/')?{...r,observed:probes[r.id.split('/')[1]]}:r)
    overlay.set(reviewed,Buffer.from(json(receipt(manifest,inputs,rows,live.database))))
    for(const [file,bytes] of overlay)git(['update-index','--add','--cacheinfo',
      '100644,'+git(['hash-object','-w','--stdin'],bytes)+','+file])
    return tree()
  }
  function cli(args,status){
    const r=spawnSync(process.execPath,['compiler/eval/run.mjs',...args],{encoding:'utf8',env:gitEnv,timeout:60000})
    assert.equal(r.status,status,r.stderr||r.stdout?.slice(0,200))
    return status===2?r.stderr.trim():JSON.parse(r.stdout)
  }
  const sync=cli(['--sync','--candidate',base],0)
  assert.equal(sync.sha256,report.sha256)
  const diff=(from,to,code)=>cli(['--diff','--base',from,'--candidate',to],code)
  const delta=diff(base,current,0)
  assert.equal(delta.base.receipt,sync.candidate.sha256)
  assert.equal(delta.candidate.receipt,report.sha256)
  assert.equal(delta.common,delta.base.cases)
  assert.deepEqual(delta.regressions,[])
  const previous=JSON.parse(gitInfo(['show',base+':'+reviewed]))
  const currentRows=new Map(report.rows.map(r=>[r.id,r]))
  for(const r of previous.rows)assert.deepEqual(currentRows.get(r.id),r,r.id)
  assert.equal(previous.rows.length,delta.common)
  assert.equal(diff(current,current,0).common,report.rows.length)
  // Build one Git tree per change so that one failure cannot mask its peers.
  const single=[]
  const mutations=[
    ['program','unknown-c-designators',p=>p.fail.pop()],
    ['program','bad-rust-exports',p=>p.fail.pop()],
    ['program','bad-native',p=>p.fail[0]=p.fail[0].replace('#fast','#default')],
    ['program','private-method-handle',p=>p.fail[0]=p.fail[0].replace(/:(\d+)$/,(_,n)=>':'+(+n+1))],
    ['program','good-native',(_p,m)=>m.runtime[0].reverse()],
    ['program','good-python',(_p,m,all)=>m.sourceSHA256=all['bad-python'].sourceSHA256],
    ['program','unknown-typescript-factory-dispatch',(_p,m)=>m.runtime[0].candidates.pop()],
    ['javascript','paramRest',p=>p.gate.pop()],
    ['typescript','paramRest',p=>p.sites.pop()],
    ['javascript','paramMaybeDefault',p=>p.gate=[]],
    ['typescript','paramChoice',p=>p.gate=[]],
    ['typescript','paramOverride',(_p,m)=>m.runtime[1]--],
    ['javascript','paramMixed',(_p,m)=>m.runtime.reverse()],
    ['typescript','paramRepeat',p=>p.sites[0][2]='93:22']
  ]
  for(const [suite,key,edit] of mutations){
    const group='probe-'+suite
    const edited=mutation((p,m)=>edit(p[key],m[key],m),group)
    const result=diff(current,edited,1)
    assert.equal(result.regressions.length,1)
    assert.equal(result.regressions[0].id,group+'/'+key)
    single.push({exit:1,...result.regressions[0]})
  }
  for(const [key,edit,reason] of [
    ['bad-native',p=>{p.unknown=p.fail;p.fail=[]},/violation expected/],
    ['unknown-method-handle',p=>{p.fail=p.unknown;p.unknown=[]},/review expected/],
    ['bad-go',p=>p.fail[0]=p.fail[0].replace(/^\w+@/,'FAKE@'),/diagnostic rule/],
    ['bad-java',p=>p.fail[0]=p.fail[0].replace(/:\d+$/,':0'),/diagnostic coordinates/],
    ['bad-typescript',p=>p.fail[0]=p.fail[0].replace(/:\d+$/,':9007199254740992'),/diagnostic coordinates/],
  ]){
    let branch
    try { branch=mutation(p=>edit(p[key])) }
    catch (error) {
      assert.match(error.message,/rule witnesses changed|diagnostic coordinates/)
      single.push({stage:'receipt rejected',id:group+'/'+key,reason:error.message.split('\n')[0]})
      continue
    }
    const error=diff(base,branch,2)
    assert.match(error,reason)
    single.push({exit:2,id:group+'/'+key,reason:reason.source})
  }
  // Also check that a single PR reports all six independent changes.
  const tampered=mutation((p,m)=>{
    for(const [,key,edit] of mutations.slice(0,6))edit(p[key],m[key],m)
  })
  const failed=diff(current,tampered,1)
  assert.deepEqual(failed.regressions.map(r=>r.reason).sort(),[...Array(4).fill('language-evidence-changed'),'runtime-replaced','source-replaced'])
  const key='unknown-typescript-factory-dispatch'
  const witness=live.manifest.languageProbes[group][key]
  const names=witness.runtime[0].candidates
  assert(names.length>=2 && witness.unknown.length)
  const dropped=mutation((_p,m)=>m[key].runtime[0].candidates.pop())
  const lost=diff(current,dropped,1)
  assert.deepEqual(lost.regressions,[{id:group+'/'+key,reason:'runtime-replaced'}])
  const malformed=[]
  for(const [label,edit,pattern] of [
    ['contradictory verdict',p=>p['bad-native'].exit=0,/gate exit/],
    ['invalid location',p=>p['bad-native'].fail[0]='OWNER_WRITE@../missing.c:1:1',/diagnostic coordinates/],
    ['empty execution',(_p,m)=>m['good-python'].runtime=[null],/empty execution result/]
  ]){
    assert.match(diff(base,mutation(edit),2),pattern)
    malformed.push(label)
  }
  const groups={}
  for(const id of delta.added){
    const group=id.split('/')[0]
    const {fail=[],unknown=[],gate=[]}=currentRows.get(id).observed
    const label=[...new Set([...fail,...unknown,...gate].map(d=>d.split('@')[0]))].sort().join('+')||'clear'
    const g=groups[group]??={cases:0,byRuleSet:{}}
    g.cases++
    g.byRuleSet[label]=(g.byRuleSet[label]??0)+1
  }
  assert.deepEqual(live.inputs,context().inputs)
  const edits={'unknown-c-designators':'remove private reference','bad-rust-exports':'drop repeated write',
    'bad-native':'change build','private-method-handle':'shift column','good-native':'reverse build outcomes',
    'good-python':'swap source digest'}
  assert.deepEqual(failed.regressions.map(r=>r.id.split('/')[1]).sort(),Object.keys(edits).sort())
  const result={schema:1,release:report.release,
    tools:{node:process.version,git:gitInfo(['version']),thirdPartyImports:false},
    commands:['node scripts/check-program-evidence.mjs '+base,'node compiler/eval/run.mjs --sync --candidate BASE',
      'node compiler/eval/run.mjs --diff --base BASE --candidate TREE'],
    base:{commit:base,files:sync.candidate.inputs.files,...delta.base},
    candidate:{evaluationTree:current,files:report.inputs.files,...delta.candidate},
    comparison:{exit:0,retainedIdentical:delta.common,added:delta.added.length,byGroup:groups,removed:delta.removed.length,
      regressions:delta.regressions.length,improvements:delta.improvements.length,changed:delta.changed.length,
      lostCapabilities:delta.capabilities.removed.length,addedIDsSHA256:hash(json(delta.added))},
    controls:{single,unchangedExit:0,retained:{exit:1,mutations:failed.regressions.map(({id,reason})=>({id,edit:edits[id.split('/')[1]],reason}))},
      removedCandidate:{exit:1,id:group+'/'+key,unchanged:witness.unknown,removed:names.at(-1),reason:lost.regressions[0].reason},
      invalidAdditions:{exit:2,individualCases:malformed}},
    limits:['TREE is a temporary Git tree of evaluation inputs and required receipts. Rule sets count cases, including repeated diagnostics once.',
      'Only the trusted checkout runs. Git reads validate archived evidence and do not execute candidate code or repeat live measurements.',
      'The single controls use one edit per tree. Combined controls additionally exercise the first six changes together.']}
  process.stdout.write(json(result))
} finally {fs.rmSync(tmp,{recursive:true,force:true})}
