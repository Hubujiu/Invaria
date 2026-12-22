import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync,spawnSync } from 'node:child_process'
import { fixture,repo } from './helpers.mjs'
import { inputFiles,fingerprint,gitReport } from '../eval/audit.mjs'
import manifest from '../eval/manifest.json' with {type:'json'}

function gitRepo(cwd) {
  const git = (...args)=>execFileSync('git',['-c','user.name=Invaria','-c','user.email=ci@example.invalid',
    '-c','commit.gpgSign=false','-c','core.hooksPath=/dev/null',...args],{cwd,encoding:'utf8',stdio:'pipe'}).trim()
  git('init','-q','-b','main')
  const commit = title=>{
    git('add','.')
    git('commit','-qm',title)
    return git('rev-parse','HEAD')
  }
  return {git,commit}
}

test('application workflow uses the pinned tool and independent approval',()=>{
  execFileSync(process.env.INVARIA_PYTHON || 'python3',['-I','compiler/test/consumer-workflow.py'],
    {cwd:repo,timeout:120000,stdio:'pipe'})
})

test('PR evidence is bound to Git blobs, including binary histories, without executing the candidate',()=>fixture({},(root,put)=>{
  const {git,commit} = gitRepo(root)
  for (const file of inputFiles()) fs.cpSync(path.join(repo,file),path.join(root,file))
  const receipt = 'docs/gate/evidence/eval-v3.json'
  const report = {schema:3,phase:5,inputs:fingerprint(),capabilities:manifest.capabilities,
    cases:manifest.suites.flatMap(s=>s.cases.map(id=>({id:s.name+'/'+id,suite:s.name,phase:s.phase,ok:true})))}
  put({[receipt]:report})
  const base = commit('Static fixture')
  assert.deepEqual(gitReport(base,root),report)
  put({[receipt]:{...report,cases:report.cases.slice(1)}})
  const missing = commit('Remove a case')
  put({[receipt]:report,'compiler/cli.mjs':"throw Error('Candidate must not run')"})
  const stale = commit('Change a tool without re-evaluating')
  git('switch','-q','--detach',base)
  assert.throws(()=>gitReport(missing,root),{code:'invalid-evidence'})
  assert.throws(()=>gitReport(stale,root),{code:'stale-evidence'})
  assert.equal(git('rev-parse','HEAD'),base)
}))

test('multi-project gate protects nested state, reports repository-relative sites and keeps the trusted HEAD',()=>fixture({},(root,put)=>{
  const {git,commit} = gitRepo(root)
  const projects = ['services/a','services/b']
  for (const name of projects) fs.cpSync(path.join(repo,'examples/polyglot/typescript'),path.join(root,name),
    {recursive:true,filter:f=>path.basename(f)!=='.invaria'})
  const base = commit('Two projects')
  function merge(files) {
    put(files)
    const change = commit('Proposal')
    git('switch','-q','--detach',base)
    git('merge','--no-ff','-qm','Synthetic PR',change)
    const head = git('rev-parse','HEAD')
    git('switch','-q','--detach',base)
    return head
  }
  const state = merge({'services/b/.invaria/state.sqlite':'unexpected'})
  const site = 'services/b/src/orders/checkout.ts'
  const broken = merge({[site]:"import {Stock} from '../ledger/data.ts'\nexport function Checkout(){ Stock.clear() }",
    'compiler/cli.mjs':"throw Error('Never load a candidate compiler')"})
  const dir = path.join(root,'output/review')
  function gate(head,status) {
    const result = spawnSync('bash',[path.join(repo,'compiler/gate.sh'),projects[0],base,head,projects[1]],
      {cwd:root,encoding:'utf8',timeout:60000,env:{...process.env,GITHUB_OUTPUT:path.join(root,'status'),GITHUB_STEP_SUMMARY:''}})
    assert.equal(result.status,status,result.stderr)
    assert(!fs.existsSync(path.join(root,'status')))
    assert.equal(git('rev-parse','HEAD'),base)
  }
  gate(state,2)
  fs.renameSync(dir,path.join(root,'state-review'))
  gate(broken,1)
  const read = file=>JSON.parse(fs.readFileSync(path.join(dir,file)))
  assert.equal(read('0-a/verdict.json').verdict,'pass')
  assert.equal(read('1-b/verdict.json').verdict,'blocked')
  const finding = read('1-b/report.sarif').runs[0].results.find(d=>d.ruleId==='OWNER_WRITE')
  assert.equal(finding.locations[0].physicalLocation.artifactLocation.uri,site)
  assert.equal(fs.readFileSync(path.join(dir,'trusted-changes.txt'),'utf8').trim(),'compiler/cli.mjs')
  fs.renameSync(dir,path.join(root,'blocked-review'))
  gate(broken,2) // The previous run's state must never be loaded by CI.
}))
