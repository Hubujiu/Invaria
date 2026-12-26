// An executable example with prewritten decisions, never a source of production approvals.
import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { execFileSync, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, unlinkSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const {values:{governance,out}}=parseArgs({options:{governance:{type:'boolean'},out:{type:'string'}}})
if (out) mkdirSync(out,{mode:0o700})
const project = join(import.meta.dirname,'..')
const dir = mkdtempSync(join(tmpdir(),'invaria-sample-'))
const root = join(dir,'market')
const input = join(dir,'policy.json')
const rules = JSON.parse(readFileSync(join(project,'examples/market.semantic.json')))
// Open the example as untrusted Agent questions. Only the policy is authoritative.
const plans = Object.fromEntries(rules.questions.map(({id,...q})=>[id,q]))
rules.questions=[]
plans.reserve.via=['src/inventory/receipts.ts#find']
plans.debit.via=['src/inventory/balance.ts#available']
const notes = [
  {hop:1,part:'inputs',text:'checkout 向 reserve 原样传入 id、sku、qty，不传 amount。'},
  {hop:2,part:'branches',text:'无历史凭证才调用 hold。同一请求命中凭证时直接返回该凭证是否 held。'},
  {hop:2,part:'failure',text:'id 或 sku 为空、qty 不是正安全整数会抛错。同一 id 与旧凭证的 sku 或 qty 冲突也会抛错。'},
  {hop:3,part:'transform',text:'库存缺省为 0。current < qty 时返回 false，否则新数量为 current - qty。'},
  {hop:3,part:'request',basis:'operation',text:'对键 sku 调用 stock.set，写入扣减后的数量。'},
  {hop:2,part:'order',text:'hold 正常返回后调用 record 记录结果，再返回该结果。'},
  {hop:3,part:'limits',text:'只解释进程内的修改请求，不能证明持久化、支付或跨进程幂等。'}
]
const cli = join(project,'src/cli.mjs')
let view, ref, n=0, state=join(dir,'db')
const opened={}
function commit(message) {
  const git=(...args)=>execFileSync('git',['-C',root,'-c','user.name=Example','-c','user.email=example@example.invalid',
    '-c','core.hooksPath=/dev/null',...args],{encoding:'utf8',env:{PATH:process.env.PATH,GIT_CONFIG_GLOBAL:'/dev/null',
    GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0'}}).trim()
  if (!ref) git('init','-q')
  git('add','-A')
  git('commit','-qm',message)
  return git('rev-parse','HEAD')
}
function separate(args,code=0) {
  const result=spawnSync(process.execPath,[cli,...args,'--root',root],{encoding:'utf8'})
  assert.equal(result.status,code,result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}
function save(file,data) {
  if (out) writeFileSync(join(out,file),typeof data==='string'?data:JSON.stringify(data,null,2)+'\n',
    {flag:'wx',mode:0o600})
}

function run(command,args=[],fields={},role) {
  const options = ['--root',root,'--state',state,'--input','-']
  if (ref) options.push('--ref',ref)
  if (role) options.push('--expect-view',view,'--key',join(dir,role),'--request','demo-'+ ++n)
  else if (command!=='sync') options.push('--view',view)
  const proc = spawnSync(process.execPath,[cli,...command.split(' '),...args,...options],
    {input:JSON.stringify(fields),encoding:'utf8'})
  assert.equal(proc.status,0,proc.stderr)
  if (fields.format==='md') return proc.stdout
  const result=JSON.parse(proc.stdout)
  view=result.view ?? view
  return result
}

function confirm(plan,operation,condition,reason,requires=[]) {
  const key=opened[plan] ??= run('task open',[],plans[plan],'analyst').receipt.key
  const question = run('task show',[key],{limit:50})
  const site = operation ? question.sites.find(s=>s.preview===operation)?.site : 0
  assert.notEqual(site,undefined)
  const item=run('claim propose',[key],{condition,reason,site,requires,...(!operation && {notes}),unknowns:['实际请求及落盘结果']},'analyst')
  const [id] = item.receipt.ids
  const proposal=run('claim show',[id]).items[0]
  assert(!proposal.active)
  assert.equal(proposal.evidenceStatus,'valid')
  const preview=run('review',[id])
  const vote=operation ? {}:{seen:preview.stamp,probe:'在没有旧凭证时，库存与请求都是 2 会怎样？',
    answer:'不会因数量不足返回，对该 sku 请求写入 0。'}
  run('claim approve',[id],{...vote,reason:'演示脚本预设的独立身份确认，用于验证状态迁移'},question.task.review.role)
  const record=run('claim show',[id]).items[0]
  assert(record.active)
  return record
}

try {
  cpSync(join(project,'examples/market'),root,{recursive:true})
  if (governance) {
    ref=commit('Market baseline')
    rules.rules.push({id:'stockAPI',kind:'entrypoints',module:'inventory',paths:['src/inventory/index.ts']},
      {id:'order',kind:'layers',order:[['ledger'],['inventory','catalog','payments'],['orders'],['store']]},
      {id:'cycle',kind:'noCycles'})
  }
  rules.principals={}
  for (const role of ['analyst','reviewer','maintainer']) {
    const {privateKey,publicKey} = generateKeyPairSync('ed25519')
    rules.principals[role]={role,publicKey:publicKey.export({format:'der',type:'spki'}).toString('base64')}
    writeFileSync(join(dir,role),privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600})
  }
  writeFileSync(input,JSON.stringify(rules),{mode:0o600})
  run('sync',['--policy',input])
  const a=confirm('place','reserve(id, sku, qty)','进入 checkout','向库存模块提交预占请求')
  const b=confirm('reserve','hold(sku, qty)','参数合法且 find 未找到历史凭证','重试命中时提前返回')
  const c=confirm('debit','stock.set(sku, current - qty)','可售数量足够','库存模块直接扣减内存中的商品余量')
  const chain=[a.id,b.id,c.id]
  const summary=confirm('orderStock',null,'已进入满足扣减条件的新订单路径','沿已核对的三条边到达库存写入',chain)
  const [stored]=run('knowledge',[],{context:'newOrder'}).items
  assert.deepEqual(stored.path.map(p=>p.id),chain)
  assert.deepEqual(stored.notes.map(n=>n.text),notes.map(n=>n.text))
  console.log(stored.notes.map(n=>n.text).join('\n'))
  const old = run('effects',[a.subject],{target:c.target,context:'newOrder',effect:'write'})
  assert.deepEqual(old.items[0].path,chain)
  const query={from:a.subject,to:c.target}
  const report=run('export',[],query)
  assert.equal(report.check.truth,'UNKNOWN')
  assert.equal(report.graph.summary,summary.id)
  assert.equal(report.graph.edges.length,3)
  const markdown=run('export',[],{...query,format:'md'})
  let transfer
  if (governance) {
    const path=run('route',['stock','src/orders/checkout.ts#checkout'],{context:'newOrder'})
    assert.deepEqual(path.items[0].steps.map(s=>s.claim),chain)
    const bundle=join(dir,'journal')
    const {digest}=run('backup',['--out',bundle])
    transfer=['--policy',input,'--bundle',bundle,'--digest',digest]
    state=join(dir,'restored')
    assert.equal(separate(['restore',...transfer,'--state',state,'--ref',ref]).view,view)
    assert.deepEqual(run('knowledge').items[0],stored)
    save('before.md',run('export',[],{kind:'all',format:'md'}))
    console.log('新状态重建完成，三个步骤与七项业务判断一致。基线仍有范围未知。')
  }
  const file=join(root,'src/inventory/balance.ts')
  const before=readFileSync(file,'utf8')
  writeFileSync(file,before.replace('current - qty','current - qty - 1'))
  const bypass=join(root,'src/orders/bypass.ts')
  if (governance) {
    writeFileSync(bypass,"import { hold } from '../inventory/balance.ts'\nexport const bypass = hold\n")
    const head=commit('Change balance calculation and bypass the facade')
    const pr=separate(['pr',ref,head,...transfer],1)
    assert.equal(pr.previous.truth,'UNKNOWN')
    assert.equal(pr.truth,'FALSE')
    assert.equal(pr.rules.find(r=>r.ruleId==='stockAPI').witnesses[0].file,'src/orders/bypass.ts')
    assert.equal(pr.impact.certain.claims.length,3)
    save('pr.json',pr)
    ref=head
  }
  const changed=run('sync',[],governance?{impact:true}:{})
  assert.equal(changed.stale,3)
  assert.equal(run('knowledge').total,0)
  assert.equal(run('effects',[a.subject],{context:'newOrder'}).total,0)
  assert.equal(run('graph',[],query).pathTruth,'UNKNOWN')
  if (governance) {
    assert.equal(changed.impact.certain.claims.length,3)
    save('after.md',run('export',[],{kind:'all',format:'md'}))
    save('after.sarif',run('export',[],{format:'sarif'}))
    console.log('PR 已阻断，发现跨模块绕过公共入口。修改库存计算使三项已审结论失效。')
    unlinkSync(bypass)
  }
  writeFileSync(file,before)
  if (governance) ref=commit('Restore source without reviving approval')
  run('sync')
  assert.equal(run('graph',[],query).pathTruth,'UNKNOWN')
  assert.deepEqual(run('claim list',[],{active:true}).items.map(i=>i.id),[a.id])
  if (governance) {
    const called=confirm('reserve','hold(sku, qty)','参数合法且无历史凭证','重新核对调用条件')
    const write=confirm('debit','stock.set(sku, current - qty)','可售数量足够','重新核对写入操作')
    const replay=confirm('orderStock',null,'新订单满足所有前提','重新组合经复核的链',[a.id,called.id,write.id])
    assert.notEqual(replay.id,summary.id)
    assert.equal(run('knowledge').items[0].id,replay.id)
    const revoked=run('claim revoke',[write.id],{reason:'撤回一项前提',impact:true},'maintainer')
    assert.equal(revoked.invalidated,1)
    assert.equal(run('knowledge').total,0)
    assert.equal(run('export').check.truth,'UNKNOWN')
    console.log('恢复原文后仍需复核。复用入口并补证下游后，撤回写入前提使新摘要同时失效。最终门禁为 UNKNOWN。')
  } else {
    console.log(markdown)
    console.log('演示用临时身份已完成验证。下游函数改变后，3 条关联结论过期，未受影响的入口仍可复用。')
    console.log('恢复原文后，旧授权保持失效。上图展示变更前的视图。')
  }
} finally {
  rmSync(dir,{recursive:true,force:true})
}
