// Optional external controls. Only the fixed, reviewed market fixtures are
// executable. All tools receive identical src/ bytes in separate fresh repos.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { root,repository } from '../fixture.mjs'
import { json,hash,snapshot } from '../../snapshot.mjs'
import { release } from '../../verdict.mjs'
import { base,sourcePatches,observeFixture,trustedFixtures } from '../../eval/stock/cases.mjs'

const work=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-comparison-'))
const out=path.join(root,'output/reference')
const home=path.join(work,'home'),cache=path.join(home,'cbm')
const aelFolder=path.join(work,'spec'),invFolder=path.join(work,'model')
const env={HOME:home,PATH:process.env.PATH,LC_ALL:'C.UTF-8',XDG_CACHE_HOME:home,
  GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',AEL_NO_DAEMON:'1',CBM_CACHE_DIR:cache}
const log=[]
function run(cwd,bin,args,allowed=[0]) {
  const r=spawnSync(bin,args,{cwd,env,encoding:'utf8',timeout:90000,maxBuffer:8*1024*1024,
    stdio:['ignore','pipe','pipe']})
  if(r.error)throw r.error
  assert(allowed.includes(r.status),path.basename(bin)+' failed '+r.status+' '+r.stderr.slice(0,300))
  return {text:r.stdout.trim(),code:r.status,both:(r.stdout+r.stderr).replaceAll(work,'.').trim()}
}
function ael(...args){
  const r=run(aelFolder,process.env.INVARIA_AEL||'ael',['--no-daemon',...args],args[0]==='check'?[0,1]:[0])
  log.push('$ ael --no-daemon '+args.join(' ')+'\n'+r.both+'\n[exit '+r.code+']')
  return r
}
const cli=(...args)=>run(invFolder,process.execPath,[path.join(root,'compiler/cli.mjs'),...args],[0,1])
const cbm=(...args)=>run(aelFolder,process.env.INVARIA_CBM||'codebase-memory-mcp',args)
const sourceHash=m=>hash(JSON.stringify(Object.keys(m.sources).sort().map(file=>[file,m.sources[file]])))
const expected={good:[0,0],order_read:[1,1,'DEPENDENCY'],signature:[1,1,'SIGNATURE'],
  catalog_write:[0,1,'OWNER_WRITE'],retry:[0,1,'TEST_FAILED'],helper:[0,1,'TEST_FAILED'],formatting:[1,0]}
try {
  fs.mkdirSync(out,{recursive:true})
  fs.mkdirSync(home)
  const a=repository(aelFolder),b=repository(invFolder)
  a.commit('initial')
  const versions={invaria:release,ael:ael('--version').both,codebaseMemory:cbm('--version').both,node:process.version}
  ael('init')
  const spec=fs.readFileSync(path.join(root,'compiler/test/ael/system.k'))
  fs.writeFileSync(path.join(aelFolder,'.ael/system.k'),spec)
  ael('vet')
  ael('pin')
  a.commit('good')
  const trusted=trustedFixtures(),good=trusted.build()
  fs.mkdirSync(path.join(invFolder,'invaria.tests'))
  b.commit('good',{'invaria.json':good.policy,...good.tests,'invaria.proofs.json':good.proofs})
  const records=[]
  for(const [id,[aelExit,invExit,rule]] of Object.entries(expected)){
    if(id!=='good')for(const repo of [a,b]){
      repo.git('switch','-q','--detach','good')
      repo.commit(id,sourcePatches[id])
      assert.deepEqual(repo.git('diff','--name-only','good',id).split('\n'),Object.keys(sourcePatches[id]))
    }
    const sources=snapshot(aelFolder).sources
    assert.deepEqual(sources,snapshot(invFolder).sources)
    assert.deepEqual(sources,trusted.build(id).sources)
    log.push('## '+id)
    const check=ael('check','--strict','--base','good')
    const inv=cli('pr','--base','good','--head',id,'--out',path.join(work,id))
    const v=JSON.parse(inv.text)
    assert.equal(check.code,aelExit,id+' AEL')
    assert.equal(inv.code,invExit,id+' Invaria')
    assert.equal(v.exit,inv.code)
    assert.deepEqual(v.diagnostics.map(d=>d.rule),rule?[rule]:[])
    const observed=observeFixture(id)
    assert.deepEqual(observed,trusted.observations[id])
    const row={id,sourceHash:sourceHash({sources}),changed:Object.keys(sourcePatches[id]),ael:check.code,
      invaria:inv.code,diagnostics:v.diagnostics.map(d=>[d.rule,d.file,d.line,d.column]),
      behavior:v.contracts[0].verification.state,quantities:observed.quantities}
    records.push(row)
    console.log(id,'AEL',row.ael,'Invaria',row.invaria,rule??'',row.quantities.join(' → '))
  }
  a.git('switch','-q','--detach','good')
  assert.equal(sourceHash(snapshot(aelFolder)),sourceHash(base))
  const index=JSON.parse(cbm('cli','index_repository','--repo-path',path.join(aelFolder,'src')).text)
  assert(index.project)
  const query='同一订单重试'
  const found=JSON.parse(cbm('cli','search_code','--project',index.project,'--pattern',query,'--format','json').text)
  assert.equal(found.total_grep_matches,1)
  const [hit]=found.rows
  assert.equal(hit[2],'inventory/index.ts')
  assert.deepEqual(hit[4],[4])
  const model=path.join(work,'good/model.json')
  const exact=JSON.parse(cli('search',query,'--locations','--model',model).text)
  const semantic=JSON.parse(cli('find',query,'--model',model).text)
  const [first]=semantic.rows
  assert.equal(first.id,'src/inventory/index.ts#reserve')
  assert.equal(first.line,5)
  assert.equal(exact.rows[0].line,4)
  assert.equal(first.reason,'documentation')
  const route=JSON.parse(cli('route','stock',first.routes[0].entry,'--model',model,'--format','json').text)
  assert(route.pathKnown)
  const discovery={query,sourceHash:sourceHash(base),codebaseMemory:{indexed:index.files_indexed,file:hit[2],lines:hit[4]},
    invaria:{literal:exact.rows[0],first,route:route.sites.map(s=>[s.label,s.file,s.line])}}
  fs.writeFileSync(path.join(out,'market-ael.txt'),log.join('\n\n')+'\n')
  fs.writeFileSync(path.join(out,'market-comparison.json'),json({versions,policySHA256:hash(good.policy),
    specSHA256:hash(spec),records,discovery}))
  console.log('PASS',versions,'7 paired PRs, literal search and entry search')
}finally{
  const daemon=path.join(cache,'logs/cbm-daemon.log')
  for(let i=0;i<100 && fs.existsSync(daemon);i++){
    if(!fs.existsSync(path.join(cache,'activity.db-wal')) && fs.readFileSync(daemon,'utf8').trimEnd().endsWith('msg=daemon.stop'))break
    await delay(40)
  }
  fs.rmSync(work,{recursive:true,force:true,maxRetries:5,retryDelay:100})
}
