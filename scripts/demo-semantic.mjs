// An executable example with prewritten decisions, never a source of production approvals.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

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
let view, n=0

function run(command,args=[],fields={},role) {
  const options = ['--root',root,'--state',join(dir,'db'),'--input','-']
  if (role) options.push('--expect-view',view,'--key',join(dir,role),'--request','demo-'+ ++n)
  else if (command!=='sync') options.push('--view',view)
  const proc = spawnSync(process.execPath,[cli,...command.split(' '),...args,...options],
    {input:JSON.stringify(fields),encoding:'utf8'})
  assert.equal(proc.status,0,proc.stderr)
  if (fields.format==='md') return proc.stdout
  const result=JSON.parse(proc.stdout)
  view=result.view
  return result
}

function confirm(plan,operation,condition,reason,requires=[]) {
  const key=run('task open',[],plans[plan],'analyst').receipt.key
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
  const file=join(root,'src/inventory/balance.ts')
  const before=readFileSync(file,'utf8')
  writeFileSync(file,before.replace('current - qty','current - qty - 1'))
  const changed=run('sync')
  assert.equal(changed.stale,3)
  assert.equal(run('knowledge').total,0)
  assert.equal(run('effects',[a.subject],{context:'newOrder'}).total,0)
  assert.equal(run('graph',[],query).pathTruth,'UNKNOWN')
  writeFileSync(file,before)
  run('sync')
  assert.equal(run('graph',[],query).pathTruth,'UNKNOWN')
  assert.deepEqual(run('claim list',[],{active:true}).items.map(i=>i.id),[a.id])
  console.log(markdown)
  console.log('演示用临时身份已完成验证。下游函数改变后，3 条关联结论过期，未受影响的入口仍可复用。')
  console.log('恢复原文后，旧授权保持失效。上图展示变更前的视图。')
} finally {
  rmSync(dir,{recursive:true,force:true})
}
