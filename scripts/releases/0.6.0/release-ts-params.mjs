#!/usr/bin/env node
// Run with Node 24 in an isolated network namespace. The source checkout
// supplies pinned fixture text and receipts. All checks use the installed CLI.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import assert from 'node:assert/strict'

const [artifact,checkout,mode]=process.argv.slice(2)
assert(artifact&&checkout&&(!mode||mode==='--all'),'Usage: node release-ts-params.mjs ARCHIVE SOURCE [--all]')
assert.equal(Object.values(os.networkInterfaces()).flat().filter(i=>!i.internal).length,0,'Isolate the network first')
const version='0.6.0'
const pins={
  archive:'8946cf420c2ae10dadb4f4e48c66d92d50bc2fdd05dcac4135825c45aadccad4',
  fixture:'710fc95ad2b689f7af96ce868201bb2fe1fa60878946f43d5569cd4a0d06c70b',
  snapshot:'e00c2a5eb69a99408d4dbe2d63dbd197c6936aea08c9221b7f791a5de9e8bfa4',
  rows:'b00dc32188a11741708ddb135add944f39ff0f1320ef1fd538e432da2ff3b51e',
  comparisons:'ffef5834f9d38cc4f911b95f792ecb90518dfd159a35097421d965da57ba6964'
}
const join=path.join,sha=value=>createHash('sha256').update(value).digest('hex')
const json=value=>JSON.stringify(value,null,2)+'\n'
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'))
const work=fs.mkdtempSync(join(os.tmpdir(),'invaria-release-'))
const env={PATH:process.env.PATH,HOME:join(work,'home'),TMPDIR:join(work,'tmp'),TZ:'UTC',LANG:'C',
  npm_config_cache:join(work,'cache'),npm_config_offline:'true',npm_config_userconfig:join(work,'empty'),
  GIT_CONFIG_GLOBAL:join(work,'empty'),GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',
  GIT_AUTHOR_NAME:'CLI test',GIT_AUTHOR_EMAIL:'probe@example.invalid',GIT_AUTHOR_DATE:'2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME:'CLI test',GIT_COMMITTER_EMAIL:'probe@example.invalid',GIT_COMMITTER_DATE:'2026-01-01T00:00:00Z'}
const stats={check:0,pr:0,verify:0,badPinRejected:0}
const bin=join(work,'prefix/node_modules/.bin/invaria')
function run(cwd,cmd,args,status=0){
  const p=spawnSync(cmd,args,{cwd,env,encoding:'utf8',timeout:90000,maxBuffer:16*1024*1024})
  if(p.error)throw p.error
  assert.equal(p.status,status,path.basename(cmd)+' '+args.slice(0,3).join(' ')+' '+(p.stderr||p.stdout).slice(0,360))
  return p.stdout
}
function copy(file,to,pin){
  const bytes=fs.readFileSync(file)
  assert.equal(sha(bytes),pin,path.basename(file)+' digest')
  fs.mkdirSync(path.dirname(to),{recursive:true})
  fs.writeFileSync(to,bytes)
}
function install(){
  for(const key of ['HOME','TMPDIR','npm_config_cache'])fs.mkdirSync(env[key])
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL,'')
  const packageName='invaria-'+version+'.tgz'
  copy(artifact,join(work,packageName),pins.archive)
  assert.deepEqual(fs.readdirSync(env.npm_config_cache),[])
  run(work,'npm',['install','--offline','--ignore-scripts','--no-audit','--no-fund',
    '--package-lock=false','--prefix','prefix','./'+packageName])
  const root=join(work,'prefix/node_modules/invaria')
  const pkg=read(join(root,'package.json'))
  assert.equal(pkg.version,version)
  assert.equal(fs.realpathSync(bin),join(root,'compiler/cli.mjs'))
  return {node:process.version,npm:run(work,'npm',['--version']).trim(),git:run(work,'git',['--version']).trim(),
    bundled:Object.fromEntries(pkg.bundleDependencies.map(name=>[name,read(join(root,'node_modules',name,'package.json')).version]))}
}
async function evidence(){
  const source=(...parts)=>join(checkout,...parts)
  const load=name=>source('docs/gate/evidence',name+'.json')
  const {sha256,...report}=read(load('eval'))
  assert.equal(sha(JSON.stringify(report)),sha256)
  assert.equal(report.release,version)
  const rows=report.rows.filter(r=>/^probe-(type|java)script\/param/.test(r.id))
  assert.equal(rows.length,60)
  assert.equal(sha(JSON.stringify(rows)),pins.rows)
  const comparison=fs.readFileSync(load('ts-params-comparison'))
  assert.equal(sha(comparison),pins.comparisons)
  const cases=JSON.parse(comparison).data
  assert.equal(cases.length,60)
  const fixture='compiler/test/ts-dispatch-cases.mjs'
  copy(source(fixture),join(work,fixture),pins.fixture)
  copy(source('compiler/snapshot.mjs'),join(work,'compiler/snapshot.mjs'),pins.snapshot)
  const {dispatchFixture}=await import(pathToFileURL(join(work,fixture)).href)
  return {sha256,dispatchFixture,rows:new Map(rows.map(r=>[r.id,r.observed])),cases:new Map(cases.map(r=>[r.id,r]))}
}
const at=s=>s.line+':'+s.column
const address=s=>s.file+':'+at(s)
function suite(ext,group,oracle){
  const {input,probes,file,api,sourceSHA256}=oracle.dispatchFixture(ext,'Parameters')
  assert.equal(probes.length,30)
  assert.equal(sha(json(input.sources)),sourceSHA256)
  const dir=join(work,ext)
  fs.mkdirSync(dir)
  const git=(...args)=>run(dir,'git',args).trim()
  git('init','-q','--initial-branch=main','--object-format=sha1')
  const expected=new Map(probes.map(p=>{
    const row=oracle.rows.get(group+'/'+p.name),isolated=oracle.cases.get(ext+'-'+p.name)
    assert.equal(row.sourceSHA256,sourceSHA256)
    assert.equal(isolated.sourceSHA256,sourceSHA256)
    assert.equal(row.file,file)
    assert.deepEqual([row.start,row.end],[p.start,p.end])
    assert.deepEqual(row.runtime,isolated.runtime)
    return [p.name,{row,isolated,p}]
  }))
  function isolate(name){
    const {p,isolated}=expected.get(name)
    const source=input.sources[file].split('\n').map((line,i)=>i<2||i+1>=p.start&&i+1<=p.end?line:'').join('\n')
    const files={...input.sources,[file]:source}
    assert.equal(sha(json(files)),isolated.isolatedSHA256)
    return files
  }
  const relaxed=JSON.parse(input.policy)
  relaxed.modules.inventory=['src/inventory','src/orders']
  delete relaxed.modules.orders
  const weak=json(relaxed)
  function commit(label,name,parent,policy=input.policy){
    if(parent)git('checkout','-q','--detach',parent.rev)
    const sources=name==='full'?input.sources:isolate(name)
    for(const [f,source] of Object.entries({...sources,'invaria.json':policy})){
      fs.mkdirSync(path.dirname(join(dir,f)),{recursive:true})
      fs.writeFileSync(join(dir,f),source)
    }
    git('add','--','src','invaria.json')
    git('commit','-qm',label)
    git('tag',label)
    return {label,name,rev:git('rev-parse','HEAD'),sources}
  }
  const reportHashes=[]
  function invoke(head,base,code){
    const op=base?'pr':'check',out='../reports/'+ext+'/'+head.label+'-'+op
    const args=[op,'--head',head.rev,...(base?['--base',base.rev]:[]),'--out',out,'--format','json']
    const verdict=JSON.parse(run(dir,bin,args,code))
    stats[op]++
    assert.equal(verdict.exit,code)
    const folder=join(dir,out),model=read(join(folder,'model.json'))
    assert.deepEqual(read(join(folder,'verdict.json')),verdict)
    assert.deepEqual(model.sources,head.sources)
    assert.equal(model.revision,head.rev)
    assert.equal(model.digest,verdict.digest)
    assert.deepEqual(model.diagnostics,verdict.diagnostics)
    if(base)assert.deepEqual([model.pr.base,model.pr.head],[base.rev,head.rev])
    const manifest=fs.readFileSync(join(folder,'manifest.json')),pin=sha(manifest)
    const verified=JSON.parse(run(dir,bin,['verify',out,'--sha256',pin],code))
    stats.verify++
    assert.equal(verified.exit,code)
    assert.equal(verified.status,verdict.status)
    assert.equal(verified.manifestHash,pin)
    assert.equal(verified.digest,model.digest)
    for(const [name,digest] of Object.entries(verified.sha256))assert.equal(sha(fs.readFileSync(join(folder,name))),digest)
    reportHashes.push([op,head.label,pin])
    if(!base&&head.name==='full'){
      run(dir,bin,['verify',out,'--sha256','0'.repeat(64)],2)
      stats.badPinRejected++
    }
    return model
  }
  function compare(m,name){
    const active=name==='full'?[...expected.values()]:[expected.get(name)]
    const covered=new Set()
    for(const {row,p,isolated} of active){
      const here=s=>s.file===file&&s.line>=p.start&&s.line<=p.end
      const issues=m.diagnostics.filter(here)
      const calls=m.facts.calls.filter(here)
      const sites=calls.filter(c=>c.to.startsWith(api+'#')&&!['Open','Panel','Nested','Locked'].some(f=>c.to===api+'#'+f))
      assert.deepEqual(issues.map(d=>d.rule+'@'+at(d)),row.gate,ext+'/'+p.name)
      assert.deepEqual(sites.map(s=>[s.from,s.to,at(s),s.proof?.kind??'direct',s.proof?.detail??null,
        s.proof?.origin?address(s.proof.origin):null]),row.sites,ext+'/'+p.name)
      assert.deepEqual(issues.map(d=>[d.rule,d.file,d.line,d.column]),isolated.after.gate)
      assert.deepEqual(calls.map(c=>[c.to,c.line,c.column]),isolated.after.sites)
      assert.deepEqual(m.facts.accesses.filter(here).map(a=>[a.method,a.kind,a.line,a.column]),isolated.after.accesses)
      if(p.name==='paramRest'){
        assert.equal(issues.length,2)
        assert.equal(new Set(issues.map(at)).size,1)
        assert.equal(new Set(sites.map(c=>c.to)).size,2)
      }
      for(const d of issues)covered.add(d.id)
    }
    assert.equal(covered.size,m.diagnostics.length)
  }
  const anchor=commit('anchor','paramFirstPlain')
  const plain=commit('plain','paramPlain',anchor)
  const direct=commit('bypass','paramDirect',plain)
  const choice=commit('choice','paramChoice',plain)
  const rest=commit('rest','paramRest',plain)
  const whole=commit('full','full',plain)
  const fix=commit('repair','paramPlain',direct)
  const weaker=commit('relaxBlocked','paramDirect',direct,weak)
  const policyOnly=commit('relaxClean','paramPlain',plain,weak)
  const matrix={}
  function evaluate(head,base,checkCode,prCode=checkCode){
    const check=invoke(head,null,checkCode)
    const pr=invoke(head,base,prCode)
    if(head!==weaker)compare(check,head.name)
    compare(pr,head.name)
    const {added,retained,fixed,policy}=pr.pr
    assert.equal(policy.requiresApproval,head===weaker||head===policyOnly)
    if(policy.requiresApproval){
      assert.deepEqual(policy.candidate,[])
      assert.equal(check.diagnostics.length,0)
      assert.equal(pr.pr.patches.length,0)
    }else assert.deepEqual(check.diagnostics.map(d=>d.id),pr.diagnostics.map(d=>d.id))
    if(head===direct)assert.equal(added.length,1)
    if(head===rest)assert.equal(added.length,2)
    if(head===weaker)assert.deepEqual([added.length,retained.length,fixed.length],[0,1,0])
    if(head===fix)assert.deepEqual([added.length,retained.length,fixed.length],[0,0,1])
    if(head===whole)assert.equal(added.length,pr.diagnostics.length)
    matrix[head.label]=[checkCode,prCode,added.length,retained.length,fixed.length,policy.requiresApproval]
    process.stderr.write(ext+' '+head.label+' passed\n')
  }
  evaluate(plain,anchor,0)
  evaluate(direct,plain,1)
  evaluate(choice,plain,1)
  evaluate(rest,plain,1)
  evaluate(fix,direct,0)
  evaluate(weaker,direct,0,1)
  evaluate(policyOnly,plain,0,3)
  evaluate(whole,plain,1)
  const selected=['paramPlain','paramDirect','paramChoice','paramRest']
  const details=Object.fromEntries(selected.map(name=>{
    const {row}=expected.get(name)
    return [name,{gate:row.gate,targets:row.sites.map(s=>s[1]),sealedBalance:row.runtime}]
  }))
  const primaryManifestsSHA256=sha(JSON.stringify(reportHashes))
  const more=[]
  if(mode==='--all')for(const {p,isolated} of expected.values()){
    if(selected.includes(p.name))continue
    const head=commit(p.name,p.name,plain)
    evaluate(head,plain,isolated.after.exit)
    more.push([p.name,matrix[p.name]])
    delete matrix[p.name]
  }
  assert.equal(git('status','--porcelain'),'')
  return {sourceSHA256,matched:expected.size,isolated:selected.length+more.length,commits:Number(git('rev-list','--count','--all')),
    matrix,details,primaryManifestsSHA256,verifiedManifestsSHA256:sha(JSON.stringify(reportHashes))}
}
try{
  const tools=install()
  const oracle=await evidence()
  const ts=suite('ts','probe-typescript',oracle)
  const js=suite('js','probe-javascript',oracle)
  const output={version,archiveSHA256:pins.archive,sealSHA256:oracle.sha256,rowsSHA256:pins.rows,
    offline:true,emptyInitialCache:true,tools,stats,
    columns:['checkExit','prExit','added','retained','fixed','requiresApproval'],ts,js}
  process.stdout.write(json(output))
}finally{
  fs.rmSync(work,{recursive:true,force:true})
}
