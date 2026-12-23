import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {bus} from '../commands/index.mjs'
import {WorkerPool} from '../plugins/worker.mjs'
import {fixture,repo} from '../test/helpers.mjs'

// The project, two scripted opinions and human decision exist only in a
// disposable example. No project argument or remote provider is accepted.
const out=path.join(repo,'output/architecture-v1')
const file='src/queue/queue.ts', start=file+'#next', binding=file+'#ready'
const field='src/counters/Counter.java#Counter.amount'
const roles=[]
const analysts=Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,analyze:()=>{
  roles.push(id)
  return {effect:'write',targets:[binding],complete:true,evidence:[file],
    rationale:'演示回答，仅解释 ready.pop() 删除队尾元素的写入。'}
}}]))
const both=['read','write']
const kinds=r=>r.items.map(e=>e.kind).sort()
const pool=new WorkerPool()
async function demo(root,put) {
  const run=(op,args={},actor='human')=>pool.run(()=>bus.dispatch(op,args,{root,actor,analysts}))
  const render=name=>run('render',{out:path.join(out,name+'.html')})
  const query=(view='confirmed')=>run('effects',{start,binding,view})
  const first=await run('sync',{initFromRepo:true})
  assert.equal(first.verdict,'blocked')
  const {facts}=await run('facts')
  assert.deepEqual(facts.parseErrors,[])
  const {id}=facts.uncertainties.find(u=>u.enclosing===start && u.evidence.flow?.role==='receiver')
  const effects=[
    {start:'inspect',binding:field,kind:'write',view:'frontiers'},
    {start:'increment',binding:field,kind:'write',view:'possible'},
    ...['next','discard','retry'].map(start=>({start,view:'possible'})),
    {start:'Transfer',groupBy:'operation'}
  ]
  const before=[]
  for (const args of effects) before.push(await run('effects',args))
  const [inspect,increment,next,discard,retry,copy]=before
  assert.equal(inspect.staticTruth,'false')
  assert.deepEqual(inspect.exclusions,{total:1,byReason:{direction:1}})
  assert.equal(increment.staticTruth,'unknown')
  assert.deepEqual(kinds(next),both)
  assert.deepEqual(kinds(discard),['write'])
  assert.deepEqual(kinds(retry),both)
  assert(retry.items.every(i=>i.binding===file+'#backlog'))
  assert.equal(copy.counts.static,2)
  assert.deepEqual(copy.items.map(i=>[i.kind,i.binding]).sort(),[
    ['read','src/transport/copy.go#Inbox'],['write','src/transport/copy.go#Outbox']])
  await render('evidence')

  const {items:[opinion]}=await run('bindings generate',{ids:[id],dryRun:true})
  assert.deepEqual(roles.sort(),['proposer','reviewer'])
  assert.equal(opinion.rule.complete,false)
  assert(opinion.coverageGaps.includes('effect-mismatch'))
  assert.equal((await query()).total,0)
  const decision={id,actorId:'demo-only',rationale:'仅限本演示，按样例中 ready 的声明核对，next 取出并返回该数组的队尾元素。',
    supplementalFacts:{accesses:both.map(kind=>({from:start,binding,kind}))}}
  await assert.rejects(run('uncertainty resolve',decision,'ai'),{code:'HUMAN_REQUIRED'})
  await run('uncertainty resolve',decision)
  const reviewed=await query()
  assert.deepEqual(kinds(reviewed),both)
  assert.equal(reviewed.truth,'true')
  assert.equal(reviewed.staticTruth,'unknown')
  assert(reviewed.items.every(i=>i.path.at(-1).provenance==='human'))
  assert.deepEqual((await run('facts')).facts,facts)
  await render('reviewed')

  roles.length=0
  const source=fs.readFileSync(path.join(root,file),'utf8')
  put({[file]:source.replace('return ready.pop()', 'ready.pop()')})
  const update=await run('sync',{reanalyze:true})
  assert(update.stale.includes(id))
  assert.deepEqual(roles.sort(),['proposer','reviewer'])
  const changed={stale:update.stale,reanalyzed:roles,confirmed:await query(),possible:await query('possible')}
  assert.equal(changed.confirmed.total,0)
  assert.deepEqual(kinds(changed.possible),['write'])
  await render('changed')
  const report={simulated:true,before,proposal:{complete:opinion.rule.complete,coverageGaps:opinion.coverageGaps},reviewed,changed}
  fs.writeFileSync(path.join(out,'evidence.json'),JSON.stringify(report,null,2)+'\n')
  console.log('本地演示已通过。受保护的动态操作仍会阻断门禁。两路回答和单点裁决均为模拟。')
  for(const name of ['evidence.html','reviewed.html','changed.html','evidence.json']) console.log(path.join(out,name))
}
try {
  fs.mkdirSync(out,{recursive:true})
  await fixture('operands',demo,'architecture-demo')
} finally { await pool.close() }
