import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { context,root } from '../eval/inputs.mjs'
import { compareEvaluations } from '../eval/compare.mjs'
import { attempts } from '../eval/database-observations.mjs'

const live=context(), archive=live.verify()
const base={manifest:live.manifest,baselineHash:live.baselineHash,verify:()=>archive}
const copy=()=> {
  const {manifest,report}=structuredClone({manifest:base.manifest,report:archive})
  return {manifest,report,baselineHash:live.baselineHash,get:id=>report.rows.find(r=>r.id===id),verify:()=>report}
}
test('diff requires an exact Git object on at least one side and rejects invalid or repeated flags',()=>{
  for(const args of [[],['--base','HEAD'],['--candidate',''],['--candidate','a'.repeat(40),'--candidate','b'.repeat(40)],
    ['--candidate','--all'],['--allow-loss']]){
    const r=spawnSync(process.execPath,['compiler/eval/run.mjs','--diff',...args],{cwd:root,encoding:'utf8'})
    assert.equal(r.status,2,r.stderr)
    assert.equal(r.stdout,'')
    assert.match(r.stderr,/Invaria eval failed/)
  }
})

test('comparison is deterministic, accounts for each case, and does not publish repository source',()=>{
  const pristine=compareEvaluations(base,base)
  assert.equal(pristine.blocked,false)
  assert.equal(pristine.common,archive.rows.length)
  assert.equal(pristine.database.cases,archive.database.cases)
  assert.equal(pristine.database.preciseAfter,archive.database.preciseWrites)
  assert.deepEqual(pristine.changed,[])
  assert.deepEqual(pristine.regressions,[])
  assert(pristine.navigationCostDelta.every(row=>!row.routeTokens&&!row.compactFirst&&!row.fullFirst))
  const other=copy()
  other.report.rows.reverse()
  assert.deepEqual(compareEvaluations(base,other),pristine)
  assert.doesNotMatch(JSON.stringify(pristine),/UPDATE |SELECT |pub fn |export function/)
})

test('an extra probe or a new extension cannot pay for lost coverage',()=>{
  const other=copy()
  other.get('navigation/zero-hits').id='navigation/bonus'
  const ext=other.manifest.capabilities.adapters.rust[1]
  ext.splice(ext.indexOf('.rs'),1,'.different')
  const delta=compareEvaluations(base,other)
  assert.equal(delta.blocked,true)
  assert.equal(delta.candidate.cases,delta.base.cases)
  assert.deepEqual(delta.added,['navigation/bonus'])
  assert.deepEqual(delta.removed,['navigation/zero-hits'])
  assert.deepEqual(delta.capabilities.removed,[['extension','rust','.rs']])
  assert.deepEqual(delta.capabilities.added,[['extension','rust','.different']])
})

test('keeping a witness name but changing its goal, build or receiver is detected',()=>{
  const other=copy()
  other.get('navigation/graph-candidates').observed.possible=0
  other.get('jvm/openReceiver').observed.gate=[]
  other.get('project/native/drift').observed.fail.pop()
  other.get('project/native/navigate').observed.entry='src/orders/checkout.rs:1:1'
  other.get('project/native/public').adapters.pop()
  assert.deepEqual(compareEvaluations(base,other).regressions.map(s=>s.reason).sort(),
    ['confirmed-rule-changed','navigation-target-changed','navigation-witness-changed','open-dispatch-lost','project-adapter-lost'])
})

test('compare identical executions per ID even when aggregate precision improves',()=>{
  const other=copy()
  const suite=other.report.rows.filter(r=>r.id.startsWith('database/'))
  const precise=suite.find(r=>r.observed.classification==='write')
  const reviews=suite.filter(r=>attempts(r.runtime.operation)&&r.observed.classification==='review').slice(0,2)
  const clean=suite.find(r=>r.observed.classification==='read')
  const skipped=suite.find(r=>r.observed.classification==='none')
  assert.equal(reviews.length,2)
  const resolved=precise.observed, pending=reviews[0].observed
  for(const row of reviews)row.observed=resolved
  precise.observed=pending
  clean.observed=pending
  skipped.snippet.code+='\n// different program'
  skipped.observed=pending
  const delta=compareEvaluations(base,other)
  assert.equal(delta.blocked,true)
  assert.equal(delta.database.preciseBefore+1,delta.database.preciseAfter)
  assert.equal(delta.database.reviewBefore+1,delta.database.reviewAfter)
  assert.equal(delta.database.cases,archive.database.cases-1)
  assert.deepEqual(delta.improvements.map(s=>s.reason),['write-resolved','write-resolved'])
  assert.deepEqual(delta.regressions.map(s=>s.reason).sort(),['new-false-block','source-replaced','write-lost'])
})

test('lost deterministic diagnoses, weakened PR behavior, replaced observations and larger budgets block',()=>{
  const other=copy()
  other.get('policy/relax-only').observed.review=false
  other.get('stock/retry').observed.quantities[2]++
  other.get('jvm/openReceiver').observed.alternate[1]++
  other.get('jvm/variableWrite').observed.gate=['UNRESOLVED@1:1']
  other.get('project/java/unknown').observed.exit=0
  other.get('project/native/direct').observed.fail[0]='OWNER_WRITE@src/catalog/available.c:6:5#default'
  other.get('database/rusqlite/rollback').runtime.remaining++
  other.manifest.budget.warehouse+=0.001
  other.manifest.measurements.mixed.fullTokens++
  other.get('navigation/documentation').observed.routeFiles++
  const delta=compareEvaluations(base,other)
  assert.equal(delta.blocked,true)
  assert.deepEqual(delta.regressions.map(r=>r.reason).sort(),['behavior-changed','confirmed-rule-changed','confirmed-rule-changed',
    'extra-files','navigation-budget-relaxed','navigation-corpus-replaced','pr-obligations-changed',
    'runtime-replaced','runtime-replaced','verdict-changed'])
})

test('report changes to first-query cost separately from gate results and exact improvements',()=>{
  const other=copy()
  const row=other.report.rows.find(r=>r.id.startsWith('database/')&&!attempts(r.runtime.operation)&&r.observed.classification==='review')
  assert(row)
  row.observed={classification:'none',gate:[],sites:[]}
  other.get('navigation/warehouse').observed.mcp.full.first+=198
  other.get('project/java/direct').observed.fail[0]='OWNER_WRITE@src/orders/Checkout.java:99:1'
  const delta=compareEvaluations(base,other)
  assert.equal(delta.blocked,false)
  assert.deepEqual(delta.improvements,[{id:row.id,reason:'false-block-cleared'}])
  assert.deepEqual(delta.changed,[{id:'project/java/direct',reason:'gate-evidence'}])
  assert.equal(delta.navigationCostDelta.find(s=>s.id==='navigation/warehouse').fullFirst,198)
})

test('a retained case cannot shed its PR scope, pinned signature, proof reason or frozen cohort',()=>{
  const other=copy()
  other.get('policy/relax-only').observed.files=['src/orders/checkout.ts']
  other.get('policy/repair').observed.files=[]
  delete other.get('policy/no-test').observed.reason
  other.get('project/java/pin').observed.signature='()'
  other.baselineHash='f'.repeat(64)
  assert.deepEqual(compareEvaluations(base,other).regressions.map(r=>r.reason).sort(),[
    'historical-cohort-replaced','pinned-signature-changed','pr-obligations-changed','pr-obligations-changed','verification-reason-changed'])
})

test('preserve JVM lookup, finite alternatives, unresolved sites and the reported operation',()=>{
  const other=copy()
  const probe=key=>other.get('jvm/'+key).observed
  delete probe('exact').lookup
  delete probe('finiteReceiver').candidates
  probe('finiteName').candidates[0]='Api#Hold:entry'
  probe('escaped').gate.shift()
  probe('dynamicName').gate=[]
  probe('staticWrite').sites=['write.put@71:23','read.get@71:9']
  probe('staticWrite').gate=['OWNER_WRITE@71:23']
  assert.deepEqual(compareEvaluations(base,other).regressions.map(r=>r.reason).sort(),[
    ...Array(4).fill('dispatch-evidence-changed'),...Array(2).fill('dispatch-obligations-changed')])
})

test('retained SQL must keep its read sites, write operation, marks and execution origin',()=>{
  const other=copy()
  const db=key=>other.get('database/'+key)
  db('sqlalchemy/delete').observed.sites.pop()
  db('sqlalchemy/session_execute').observed.sites[0][1]='delete'
  const r=db('rusqlite/rollback')
  const line=r.observed.sites[0][2]
  const col=r.snippet.code.split('\n')[line-r.snippet.line].indexOf('tx.rollback')+1
  assert(col>0)
  r.observed.sites[0][3]=r.observed.gate[0][2]=r.snippet.marks[0][2]=col
  db('sqlalchemy/getattr_dynamic').observed.gate.shift()
  db('sqlalchemy/getattr_dynamic').snippet.marks.shift()
  delete db('async-sqlalchemy/probe_debit').snippet.origin
  delete db('rusqlite/replace').snippet.detail
  assert.deepEqual(compareEvaluations(base,other).regressions.map(r=>r.reason).sort(),[
    ...Array(2).fill('database-proof-changed'),...Array(4).fill('database-site-changed')])
})

test('moving an entire method, excerpt and its marks does not change what was demonstrated',()=>{
  const other=copy()
  const r=other.get('database/rusqlite/rollback')
  r.snippet.line+=100
  r.snippet.origin.line+=100
  r.observed.sites[0][2]+=100
  r.observed.gate[0][1]+=100
  r.snippet.marks[0][1]+=100
  const j=other.get('jvm/exact').observed
  j.lookup+=10
  j.sites=['Api#Reserve@19:25']
  other.get('project/java/navigate').observed.write='src/inventory/Api.java:15'
  const delta=compareEvaluations(base,other)
  assert.deepEqual(delta.regressions,[])
  assert.equal(delta.changed.length,3)
})

test('changing a method probe cannot drop a receiver or promote candidates to certain calls',()=>{
  const other=copy()
  other.get('go-method/ReflectedConditional').observed.gate=[]
  other.get('go-method/Direct').observed.alternate[1]++
  other.get('go-method/Bound').observed.sourceSHA256='0'.repeat(64)
  assert.deepEqual(compareEvaluations(base,other).regressions.map(r=>r.reason).sort(),
    ['language-evidence-changed','runtime-replaced','source-replaced'])
})

test('retained builder preparation, execution and committed effects are compared independently',()=>{
  const other=copy()
  other.get('database/drizzle/clientPrepared').runtime.prepared=[]
  other.get('drizzle-audit/rolledBack').observed.runtime[4]++
  other.get('drizzle-audit/twiceAwait').observed.sites.pop()
  assert.deepEqual(compareEvaluations(base,other).regressions.map(r=>r.reason).sort(),
    ['language-evidence-changed','runtime-replaced','runtime-replaced'])
})

test('implicit C++ calls, build flags, source and measured effects remain inseparable',()=>{
  const other=copy()
  other.get('native/localDestructor').observed.trace.pop()
  other.get('native/macroGuard').observed.flag=1
  other.get('native/contextOff').observed.runtime[2]--
  other.get('native/arrayZero').observed.sourceSHA256='0'.repeat(64)
  assert.deepEqual(compareEvaluations(base,other).regressions.map(r=>r.reason).sort(),
    ['language-evidence-changed','language-evidence-changed','runtime-replaced','source-replaced'])
})
