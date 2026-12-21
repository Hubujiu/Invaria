import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../model.mjs'
import { extract } from '../facts.mjs'
import { review } from '../pr.mjs'
import { analysisOptions } from '../analysis.mjs'
import { verdict } from '../verdict.mjs'
import { snapshot, analysisFile, json } from '../snapshot.mjs'
import { route } from '../route.mjs'
import { sarif } from '../report.mjs'
import { repository,root } from './fixture.mjs'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { spawnSync } from 'node:child_process'

const sample=name=>path.join(root,'examples/polyglot',name)
const params={clang:{defines:{INVENTORY_FALLBACK:1},include:['src/ledger'],c:'c17',cpp:'c++20'}}
test('candidate macro change cannot disable a trusted write, Git and disk both include the analysis profile',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-profile-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const {commit}=repository(dir,sample('c'))
  const file='src/orders/checkout.c'
  const base=commit('enabled',{[analysisFile]:json(params)})
  const p=snapshot(dir,base)
  const body='#include <data.h>\n'+p.sources[file].replace('    return',
    '#if INVENTORY_FALLBACK\n    Stock[sku]=0;\n#endif\n    return')
  const off=json(params).replace('"INVENTORY_FALLBACK": 1','"INVENTORY_FALLBACK": 0')
  const head=commit('hidden',{[analysisFile]:off,[file]:body})
  const q=snapshot(dir,head)
  assert.equal(q.digest,snapshot(dir).digest)
  const reviewOnly=review(p,{...p,analysis:off})
  assert.equal(verdict(reviewOnly).exit,3)
  assert.deepEqual(sarif(reviewOnly).runs[0].results.map(r=>r.locations[0].physicalLocation.artifactLocation.uri),
    [analysisFile])
  const m=review(p,q)
  assert.equal(verdict(m).exit,1)
  assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.line]),[['OWNER_WRITE',6]])
  assert.equal(m.pr.policy.analysis.file,analysisFile)
  assert(m.pr.policy.requiresApproval)
  assert.deepEqual(m.pr.policy.candidate,[])
  assert.notEqual(m.analysisHash,compile(q).analysisHash)
  assert.match(m.facts.engine,/c17\+c\+\+20/)
  assert.deepEqual(review(p,q,{incremental:false}),m)
  const illegal=review(p,{...p,analysis:'{"clang":{"flags":["-fplugin=unexpected"]}}'})
  assert.equal(verdict(illegal).exit,1)
  assert.equal(illegal.pr.policy.errorFile,analysisFile)
  assert.match(illegal.pr.policy.error,/invalid clang/)
  const cmd=[path.join(root,'compiler/cli.mjs'),'pr','--base',base,'--head',head,'--root',dir]
  const run=spawnSync(process.execPath,cmd,{encoding:'utf8'})
  assert.equal(run.status,1,run.stderr)
  assert.deepEqual(JSON.parse(run.stdout),JSON.parse(json(verdict(m))))
})
test('host includes, free-form flags, absolute paths, repeated fields, text macros and invalid substitution are rejected',()=>{
  for(const item of [
    {clang:{include:['src/../../etc']}},{clang:{include:['/etc']}},{clang:{c:'-fplugin'}},
    {clang:{defines:{FEATURE:'1'}}},{clang:{defines:{'X()':1}}},{clang:{defines:{'__DATE__':0}}},
    {ecmascript:{paths:{'@shop/*':['../foo']}}},{ecmascript:{paths:{a:['src/lib/*']}}},
    {go:{module:'../outside'}},{python:{path:'./plugins'}},{rust:{build:'cargo build'}},[]
  ]) assert.throws(()=>analysisOptions(json(item)),/invalid/)
  assert.throws(()=>analysisOptions('{"clang":{"c":"c17","c":"c23"}}'),/duplicate/)
})
test('TypeScript project paths resolve only inside the virtual tree and preserve the physical declaration',()=>{
  const p=snapshot(sample('typescript'))
  const analysis=json({ecmascript:{paths:{'@shop/*':['src/*']}}})
  const sources=Object.fromEntries(Object.entries(p.sources).map(([file,text])=>
    [file,text.replaceAll('../','@shop/').replaceAll(".ts'","'")]))
  const m=compile({...p,sources,analysis})
  assert.deepEqual(m.diagnostics,[])
  assert.match(route(m,'stock','Reserve'),/WRITE via Reserve/)
  assert(extract(sources).problems.length>0)
  const missing=extract({...sources,'src/orders/broken.ts':"import {Stock} from '@shop/../../x'"},analysis)
  assert(missing.problems.some(p=>p.file==='src/orders/broken.ts'))
})
test('Go module prefix resolves packages in the snapshot and never downloads missing packages',()=>{
  const p=snapshot(sample('go'))
  const analysis=json({go:{module:'acme.example/shop/v2'}})
  const sources=Object.fromEntries(Object.entries(p.sources).map(([file,text])=>
    [file,text.replaceAll('"ledger"','"acme.example/shop/v2/ledger"').replaceAll('"inventory"','"acme.example/shop/v2/inventory"')]))
  const m=compile({...p,sources,analysis})
  assert.deepEqual(m.diagnostics,[])
  assert.match(route(m,'stock','Reserve'),/WRITE via Reserve/)
  const f='src/orders/checkout.go'
  const direct=compile({...p,analysis,sources:{...sources,[f]:sources[f].replace('func Checkout',
    'import "acme.example/shop/v2/ledger"\nfunc Checkout').replace('return inventory.Reserve','ledger.Stock[sku]--; return inventory.Reserve')}})
  assert.deepEqual(direct.diagnostics.map(d=>d.rule),['OWNER_WRITE'])
})
