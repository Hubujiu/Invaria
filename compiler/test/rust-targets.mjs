// Optional, offline conformance run. No application crates, target files,
// cross-linker or standard libraries for the other targets are needed.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {root} from './fixture.mjs'
import {hash,json} from '../snapshot.mjs'

const rustc=(...args)=>execFileSync('rustc',args,{cwd:root,encoding:'utf8',timeout:10000}).trim()
const version=rustc('--version')
assert.match(version,/^rustc 1\.85\.1 /)
const engine=path.join(root,'compiler/adapters/extra/mbe')
const supported=/^(?:unix$|windows$|target_(?:abi|arch|endian|env|family|has_atomic|os|pointer_width|vendor)=)/
const targets=rustc('--print','target-list').split('\n').sort()
const dictionary=new Set()
const truth=Object.fromEntries(targets.map(name=>{
  assert.match(name,/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{1,95}$/)
  const cfg=rustc('--print','cfg','--target',name).split('\n').filter(s=>supported.test(s)).sort()
  for(const item of cfg)dictionary.add(item)
  return [name,cfg]
}))
const dynamic=['panic="abort"','panic="unwind"','target_feature="sse2"','debug_assertions','third_party']
const checks=[...dictionary].sort()
const mismatches=[]
let comparisons=0,positive=0,negative=0,unknown=0
const batch=[]
function flush(){
  const request=batch.map(([target,condition])=>['cfg('+condition+')','@target='+target,3])
  const result=JSON.parse(execFileSync(process.execPath,['--no-addons',path.join(engine,'expand.mjs')],
    {input:JSON.stringify(request),encoding:'utf8',cwd:root,timeout:30000}))
  assert.equal(result.length,batch.length)
  for(let i=0;i<result.length;i++){
    const [target,condition,expected]=batch[i]
    if(expected!==result[i])mismatches.push({target,condition,expected,actual:result[i]})
    if(expected==='1')positive++
    else if(expected==='0')negative++
    else unknown++
    comparisons++
  }
  batch.length=0
}
for(const [target,cfg] of Object.entries(truth)){
  for(const condition of checks)batch.push([target,condition,cfg.includes(condition)?'1':'0'])
  for(const condition of dynamic)batch.push([target,condition,null])
  if(batch.length>=1024)flush()
}
if(batch.length)flush()
const engineSha256=hash(fs.readFileSync(path.join(engine,'engine.wasm')))
const summary={version,targets:targets.length,distinctPredicates:checks.length,comparisons,positive,negative,unknown,
  mismatches:mismatches.length}
console.log(json(summary))
if(mismatches.length) {
  console.error(json(mismatches.slice(0,16)))
  throw Error('Target predicate disagreement')
}
const dir=path.join(root,'output/boundary')
fs.mkdirSync(dir,{recursive:true})
fs.writeFileSync(path.join(dir,'rust-platforms.json'),json({summary,engineSha256,
  targets,checks,dynamic,truthSha256:hash(json(truth))}))
console.log('PASS rustc --print cfg compared with the shipped, host-independent macro engine')
