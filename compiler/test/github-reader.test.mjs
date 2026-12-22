// Transport tests only. The reader is launched with an empty HOME, no user
// environment, and a PATH containing only our mock gh and this Node runtime.
import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const reader=fileURLToPath(new URL('../../scripts/github/check.mjs',import.meta.url))
const repository='sample-org/stock', branch='release/0.6', sha='0123456789abcdef'.repeat(2)+'01234567'
const context='required',appId=15368
const args=[repository,branch,'--context',context,'--app-id',String(appId)]
const ref='release%2F0.6',repo='repos/'+repository+'/',target=repo+'branches/'+ref
const classic=target+'/protection',policy=repo+'environments/invaria-policy'
const name='INVARIA_POLICY_REVIEW_ENABLED',variable=policy+'/variables/'+name
const rules=n=>repo+'rules/branches/'+ref+'?per_page=100&page='+n
const environments=n=>repo+'environments?per_page=100&page='+n
const privateText='fixture-hidden-'
const ok=body=>({code:200,body})
const error=code=>({code,body:{message:privateText+'error'}})
const next=(body,url)=>({...ok(body),next:'https://api.github.com/'+url})

function responses(){
  const reviewer={type:'User',reviewer:{id:91234567,login:privateText+'reviewer'}}
  return {
    [target]:ok({name:branch,protected:true,commit:{sha,author:{login:privateText+'author'}}}),
    [rules(1)]:ok([]),
    [classic]:ok({
      required_status_checks:{strict:true,contexts:[context],checks:[{context,app_id:appId}]},
      required_pull_request_reviews:{required_approving_review_count:1,dismiss_stale_reviews:true,
        require_code_owner_reviews:true,require_last_push_approval:true},
      enforce_admins:{enabled:true},allow_force_pushes:{enabled:false},allow_deletions:{enabled:false}
    }),
    [policy]:ok({name:'invaria-policy',can_admins_bypass:false,protection_rules:[
      {type:'required_reviewers',prevent_self_review:true,reviewers:[reviewer]}]}),
    [variable]:ok({name,value:'true'})
  }
}

// gh --include emits headers and a JSON body even for HTTP errors. Keep
// configuration and request logs next to the stub, outside the user's repo.
function gh(){
  const fs=require('node:fs')
  const args=process.argv.slice(2)
  fs.appendFileSync(__dirname+'/calls',JSON.stringify(args)+'\n')
  const url=args.find(arg=>arg.startsWith('repos/'))
  const response=JSON.parse(fs.readFileSync(__dirname+'/fixtures.json'))[url]
  if(!response)process.exit(69)
  const {code,body,next,malformed}=response
  const reason={200:'OK',403:'Forbidden',404:'Not Found'}[code]
  const headers=['HTTP/2.0 '+code+' '+reason,'Content-Type: application/json','X-Debug: fixture-hidden-header']
  if(next)headers.push('Link: <'+next+'>; rel="next"')
  process.stdout.write(headers.join('\r\n')+'\r\n\r\n'+(malformed?'{fixture-hidden-partial':JSON.stringify(body))+'\n')
  if(code>=400){process.stderr.write('gh: fixture-hidden-error (HTTP '+code+')\n');process.exitCode=1}
}

function run(fixtures,expected,argv=args,expectedSha=sha){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reader-test-'))
  try{
    const bin=path.join(dir,'bin')
    fs.mkdirSync(bin)
    fs.symlinkSync(process.execPath,path.join(bin,'node'))
    fs.writeFileSync(path.join(bin,'gh.cjs'),'#!/usr/bin/env node\n('+gh.toString()+')()\n',{mode:0o700})
    fs.symlinkSync('gh.cjs',path.join(bin,'gh'))
    fs.writeFileSync(path.join(bin,'fixtures.json'),JSON.stringify(fixtures))
    fs.writeFileSync(path.join(bin,'calls'),'')
    const {status,error,stdout,stderr}=spawnSync(process.execPath,[reader,...argv],{
      cwd:dir,encoding:'utf8',timeout:15000,env:{PATH:bin,HOME:dir,GH_CONFIG_DIR:dir,TMPDIR:dir,LANG:'C'}
    })
    assert.ifError(error)
    assert(!fs.existsSync(path.join(dir,'INJECTED')))
    for(const sensitive of [privateText,'91234567'])
      assert(!stdout.includes(sensitive)&&!stderr.includes(sensitive),'Raw API data escaped the reader')
    const paths=fs.readFileSync(path.join(bin,'calls'),'utf8').split('\n').filter(Boolean).map(line=>{
      const cmd=JSON.parse(line)
      assert.equal(cmd.shift(),'api')
      let url
      const options={}
      while(cmd.length){
        const arg=cmd.shift()
        if(arg==='-H'||arg==='--header'){
          assert.match(cmd.shift(),/^(Accept|X-GitHub-Api-Version):/i)
        }else if(arg==='--method'||arg==='--hostname'||arg==='--include'){
          assert(!Object.hasOwn(options,arg))
          options[arg]=arg==='--include'?true:cmd.shift()
        }else{
          assert.equal(url,undefined)
          assert(Object.hasOwn(fixtures,arg),'Unexpected endpoint or flag '+arg)
          url=arg
        }
      }
      assert.deepEqual(options,{'--method':'GET','--hostname':'github.com','--include':true})
      assert(url)
      return url
    })
    assert.equal(paths.length,new Set(paths).size,'Repeated API request')
    assert.equal(status,expected,stdout+stderr)
    if(argv===args){
      const result=JSON.parse(stdout)
      assert.equal(result.exit,expected)
      assert.equal(result.repository,repository)
      assert.equal(result.branch,branch)
      assert.equal(result.context,context)
      assert.equal(result.appId,appId)
      assert.equal(result.sha,expectedSha)
      assert.equal(result.scope,'settings-only')
      assert.equal(result.status,['observed','missing','unknown'][expected])
      assert.deepEqual(result.checks.map(c=>c.id),
        ['branchProtected','requiredCheck','ownerReview','policyReviewers','policyFlag'])
      const states=result.checks.map(c=>c.status)
      assert(states.includes(result.status))
      assert(states.every(s=>s==='observed'||(expected!==0&&(s==='unknown'||s==='missing'))))
      assert(paths.includes(target))
    }
    return paths
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
}

test('classic branch protection and a gated environment, using only the five expected GETs',()=>{
  const f=responses()
  assert.deepEqual(run(f,0).sort(),Object.keys(f).sort())
})
test('classic strictness may require its own status checks endpoint',()=>{
  const f=responses(),detail=classic+'/required_status_checks'
  const checks=f[classic].body.required_status_checks
  f[detail]=ok({...checks})
  delete checks.strict
  assert(run(f,0).includes(detail))
  checks.strict=true
  delete checks.checks
  assert(run(f,0).includes(detail))
  f[detail]=error(403)
  run(f,2)
})
test('missing gh reports unknown without falling back to another transport',()=>{
  const run=spawnSync(process.execPath,[reader,...args],{
    encoding:'utf8',timeout:15000,env:{PATH:process.execPath,LANG:'C'}
  })
  assert.ifError(run.error)
  assert.equal(run.status,2)
  const data=JSON.parse(run.stdout)
  assert.equal(data.sha,null)
  assert.deepEqual(data.responses,{branch:'unavailable'})
  assert(data.checks.every(c=>c.status==='unknown'))
})

test('branch access failure or a malformed commit id stops further requests',()=>{
  for(const branchResponse of [error(403),ok({name:branch,protected:true,commit:{sha:[sha]}})]){
    const f=responses()
    f[target]=branchResponse
    assert.deepEqual(run(f,2,args,null),[target])
  }
})
test('wrong app or reviewers who may approve their own changes do not qualify',()=>{
  const wrong=responses()
  wrong[classic].body.required_status_checks.checks[0].app_id=123
  run(wrong,1)
  const self=responses()
  self[policy].body.protection_rules[0].prevent_self_review=false
  run(self,1)
})
test('unprotected branch, disabled variable and missing environment each fail',()=>{
  const branchOff=responses()
  branchOff[target].body.protected=false
  run(branchOff,1)
  const disabled=responses()
  disabled[variable].body.value=privateText+'variable'
  run(disabled,1)
  const absent=responses()
  absent[policy]=error(404)
  absent[environments(1)]=ok({total_count:0,environments:[]})
  const paths=run(absent,1)
  assert(paths.includes(environments(1)))
  assert(!paths.includes(variable))
})
test('missing permissions, hidden variable and invalid API data are inconclusive',()=>{
  const partial=responses()
  partial[classic]=error(403)
  run(partial,2)
  const hidden=responses()
  hidden[variable]=error(404)
  run(hidden,2)
  const malformed=responses()
  malformed[policy]={code:200,malformed:true}
  run(malformed,2)
})
test('a hidden environment cannot be inferred absent from an incomplete listing',()=>{
  const f=responses()
  f[policy]=error(404)
  f[environments(1)]=next({total_count:2,environments:[{name:privateText+'other'}]},environments(2))
  assert(run(f,2).includes(environments(1)))
})
test('a complete ruleset on page two can establish protection despite missing classic access',()=>{
  const f=responses()
  f[classic]=error(403)
  // Only the next-page relation is evidence. Never pass a supplied URL to gh.
  f[rules(1)]={...ok([{type:'deletion'}]),next:'https://ignore.invalid/fixture-hidden-link'}
  f[rules(2)]=ok([
    {type:'required_status_checks',parameters:{strict_required_status_checks_policy:true,
      required_status_checks:[{context,integration_id:appId}]}},
    {type:'pull_request',parameters:{required_approving_review_count:1,dismiss_stale_reviews_on_push:true,
      require_code_owner_review:true,require_last_push_approval:true}},
    {type:'non_fast_forward'}
  ])
  assert(run(f,0).includes(rules(2)))
})
test('the rules page bound stops at ten and fails closed',()=>{
  const f=responses()
  f[classic]=error(404)
  for(let i=1;i<=10;i++)f[rules(i)]=next([{type:'deletion'}],rules(i+1))
  const paths=run(f,2)
  assert.equal(paths.filter(s=>s.includes('/rules/branches/')).length,10)
})
test('malformed repository, ref, app id or injected options cannot invoke gh or a shell',()=>{
  for(const argv of [
    ['sample-org/stock;:>INJECTED',...args.slice(1)],
    [repository,'../main',...args.slice(2)],
    [...args.slice(0,-1),'15368;:>INJECTED'],
    [...args,'--method','POST']
  ])assert.deepEqual(run({},2,argv),[])
})
