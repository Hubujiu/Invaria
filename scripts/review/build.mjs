// Run this only on a trusted, complete acceptance build. The source pages
// contain application code and may be as sensitive as the repository itself.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const root=fileURLToPath(new URL('../../',import.meta.url))
const read=f=>fs.readFileSync(path.join(root,f))
const data=f=>JSON.parse(read(f))
const archived=f=>data('docs/gate/evidence/'+f+'.json')
const sha=(bytes,format='hex')=>createHash('sha256').update(bytes).digest(format)
const report=archived('report'),run=archived('run'),evaluation=archived('eval')
const market=archived('market-comparison')
assert.equal(run.compiler,data('package.json').version)
assert.equal(run.compiler,evaluation.release)
assert.equal(market.versions.invaria,run.compiler)
assert.equal(run.evalCases,evaluation.rows.length)
assert.equal(run.evalSha256,evaluation.sha256)
assert.deepEqual(data('output/eval/result.json'),evaluation)
const generated=data('output/accept/report.json')
assert.equal(generated.node,report.node,
  `Reviewed report requires Node.js ${report.node} for npm run verify:all. Found ${generated.node}.`)
assert.deepEqual(generated,report,'Inventory acceptance report differs from reviewed evidence')
assert.equal(evaluation.summary.failed,0)
assert.equal(evaluation.summary.passed,run.evalCases)
assert.equal(run.renderedViews,Object.values(run.statuses).reduce((sum,n)=>sum+n,0))
assert.equal(run.repositories,Object.keys(run.projects).length)
assert(!fs.existsSync(path.join(root,'output/eval/failure.json')),'Outstanding evaluation failure')
const {invaria,codebaseMemory,sourceHash}=market.discovery
assert.deepEqual(market.records.map(r=>r.id),[
  'good','order_read','signature','catalog_write','retry','helper','formatting'])
assert(market.records.every(r=>[r.ael,r.invaria].every(code=>code===0||code===1)))
assert.equal(sourceHash,market.records[0].sourceHash)
assert.equal(invaria.literal.file,'src/'+codebaseMemory.file)
assert.equal(invaria.literal.line,codebaseMemory.lines[0])
assert(invaria.route.at(-1)[0].startsWith('WRITE'))

// The evaluation counts API arguments. Reconcile the separately measured
// terminal transcripts with this exact model and its rendered route text.
const terminal=data('scripts/releases/0.6.0/reader-tokens.json')
const order='output/extended/warehouse/'
assert.equal(terminal.modelSHA256,sha(read(order+'good/model.json')),'Stale terminal model')
assert.equal(terminal.encoding,'o200k_base')
const warehouse=evaluation.summary.cost.warehouse
assert.equal(terminal.sourceTokens,warehouse.fullTokens)
assert.equal(terminal.files,warehouse.files)
const routes=data(order+'report.json').routes
assert.deepEqual(terminal.tasks.map(t=>t.entity).sort(),Object.keys(routes).sort())
const costs=terminal.tasks.map(({entity,find,follow,total})=>{
  assert.match(entity,/^[a-z]+$/)
  assert.equal(follow.stdout,read(order+entity+'.txt').toString(),'Stale terminal route')
  assert.equal(follow.stdoutTokens,routes[entity].tokens)
  assert.equal(find.exit,0)
  assert.equal(follow.exit,0)
  const parts=[find.commandTokens,find.stdoutTokens,follow.commandTokens,follow.stdoutTokens]
  assert(parts.every(v=>Number.isSafeInteger(v)&&v>0))
  assert.equal(total,parts.reduce((a,b)=>a+b),'Terminal token total changed')
  return total
}).sort((a,b)=>a-b)
const {tasks,median,sum}=terminal.summary
assert.equal(tasks,costs.length)
assert.equal(median,costs[Math.floor(tasks/2)])
assert.equal(sum,costs.reduce((a,b)=>a+b))
const bulk=terminal.tasks.find(t=>t.entity==='bulk').total
const cli={bulk,tasks,median,sum}

// The six captions are specific to the reviewed market states. A moved
// diagnostic or a changed approval decision must invalidate this narrative.
const cases=[
  ['good','公开入口',0,'通过','订单向库存中心申请预留。库存中心校验数量，再更新台账。'],
  ['pr','订单绕写',1,'已拦截','订单直接改写台账。打开违规项可对照 PR 的增删行。','OWNER_WRITE',9],
  ['fixed','修复',0,'通过','订单恢复调用公开入口。变更记录保留了已修复的越权写入。'],
  ['unknown','动态调用',1,'需复核','订单按数量选择库存操作。静态分析没有确认调用目标，合并暂停。','UNCERTAIN',8],
  ['relaxed','放宽规则',1,'已拦截','源码没有改动，原违规依然生效。放宽所有权限制需要独立审批。','OWNER_WRITE',9],
  ['review','独立审批',3,'待审批','代码合规，但规则发生了变化。需要独立审批人确认。']
]
const entries={},pins=new Set()
function page(id,file,expected,name,caption={}){
  const bytes=read(file)
  assert.equal(sha(bytes),expected,'Report mismatch '+file)
  const html=bytes.toString('utf8')
  const policy=html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/i)?.[1]
  assert(policy?.includes("default-src 'none'") && policy.includes("base-uri 'none'"))
  const hashes=policy.match(/'sha256-[A-Za-z0-9+/]+=*'/g)
  assert(hashes?.length,'Missing script pins in '+file)
  for(const h of hashes)pins.add(h)
  entries[id]={...caption,name,sha256:expected,body:gzipSync(bytes,{level:6}).toString('base64')}
}
let bypass
for(const [id,label,exit,state,text,rule,line] of cases){
  const dir='output/accept/'+id+'/'
  const stamp=report.results.find(v=>v.name===id)
  const v=data(dir+'verdict.json')
  assert.equal(sha(read(dir+'verdict.json')),stamp['verdict.json'])
  assert.equal(v.compiler,run.compiler)
  assert.equal(v.exit,exit)
  assert.equal(stamp.exit,exit)
  assert.equal(v.status,run.projects.market.statuses[id])
  assert.equal(Boolean(v.pr?.policy.requiresApproval),['relaxed','review'].includes(id))
  if(id==='pr')bypass=v.diagnostics[0].id
  if(id==='fixed')assert.deepEqual(v.pr.fixed.map(f=>f.id),[bypass])
  if(id==='relaxed'){
    assert.deepEqual(v.pr.retained,[bypass])
    assert.deepEqual(v.pr.policy.candidate,[])
    assert.equal(sha(read(dir+'model.json')),stamp['model.json'])
    assert.deepEqual(data(dir+'model.json').pr.patches,[])
  }
  const [item]=v.diagnostics
  assert.equal(v.diagnostics.length,rule?1:0)
  if(item)assert.deepEqual([item.rule,item.file,item.line],[rule,'src/orders/checkout.ts',line])
  const point=item?item.file+':'+item.line+':'+item.column:''
  page('cases/'+id,dir+'index.html',stamp['index.html'],'market-'+id,{label,state,exit,text,point})
}
page('maps','output/Invaria-16.html',run.showcaseSha256,'16')
page('eval','output/eval/index.html',run.evalPageSha256,'eval')

const view={entries,cli,release:run.compiler,cases:run.evalCases,repositories:run.repositories,
  maps:run.renderedViews,counts:run.statuses,cost:evaluation.summary.cost,db:evaluation.database,
  versions:market.versions,comparisons:market.records.map(({id,ael,invaria})=>({id,ael,invaria})),
  discovery:market.discovery,notes:report.notes}
const template=fs.readFileSync(new URL('./shell.html',import.meta.url),'utf8').replaceAll('\r\n','\n')
const script=template.match(/<script>([\s\S]+?)<\/script>/)[1]
pins.add("'sha256-"+sha(script,'base64')+"'")
const result=template.replace('__SCRIPTS__',[...pins].join(' '))
  .replace('__REVIEW__',()=>JSON.stringify(view).replaceAll('<','\\u003c'))
const [target='output/Invaria-review.html',check,...extra]=process.argv.slice(2)
assert(!extra.length && (!check||check==='--check'),'Use node scripts/review/build.mjs [DIR/Invaria-review.html] [--check]')
assert.equal(path.basename(target),'Invaria-review.html','Output path must end in Invaria-review.html')
if(check)assert.equal(sha(fs.readFileSync(target)),sha(result),'Stale review page')
else fs.writeFileSync(target,result,{flag:'wx'})
console.log(check?'Verified':'Created',path.basename(target),sha(result),Buffer.byteLength(result),'bytes')
