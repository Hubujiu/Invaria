import test from 'node:test'
import assert from 'node:assert/strict'
import { context, identity } from '../eval/inputs.mjs'
import { receipt, validateReceipt, capabilityCheck, expectations } from '../eval/oracle.mjs'
import { strictJSON } from '../snapshot.mjs'
import { summarize } from '../eval/database-observations.mjs'
import { dashboard, markdown } from '../eval/presentation.mjs'

const active=context(), {manifest,inputs,database}=active
const {capabilities:c}=manifest
const observed={versions:{test:manifest.release},commands:c.commands,rules:c.rules,policyFields:c.policyFields,
  projects:Object.keys(manifest.projects),stock:Object.keys(manifest.stock),
  adapters:Object.entries(c.adapters).map(([id,[languages,extensions]])=>({id,languages,extensions}))}

test('reviewed evaluation has the exact current package versions, surfaces, input tree and observations',()=>{
  const report=active.verify()
  assert.equal(report.rows.length,expectations(manifest).size)
  assert.equal(report.summary.projects.top1,observed.projects.length)
  assert.equal(report.summary.projects.direct,observed.projects.length)
  assert.equal(report.summary.projects.unknown,observed.projects.length)
  assert.equal(report.summary.categories.cli,observed.commands.length)
  assert.equal(report.summary.categories.database,database.cases)
  assert.equal(report.summary.categories.jvm,Object.keys(manifest.jvm).length)
  assert(report.summary.jvm.runs>report.summary.categories.jvm)
  assert.equal(database.cohort.cases+database.cohort.added,database.cases)
  assert(database.cohort.after>=database.cohort.before)
  assert.equal(report.summary.categories.mcp,c.mcpTools.length)
  assert(report.summary.cost.warehouse.compactFirst<report.summary.cost.warehouse.fullTokens)
})

test('sync detects new or removed commands, rules, projects, extensions, adapters and field names in either direction',()=>{
  capabilityCheck(manifest,observed)
  for(const key of ['commands','rules','projects','adapters','policyFields','stock']){
    const list=observed[key]
    for(const next of [list.slice(1),[...list,list[0]],[...list,key==='adapters'?{id:'new'}:'new']])
      assert.throws(()=>capabilityCheck(manifest,{...observed,[key]:next}),/changed|duplicates/)
  }
  const changed=structuredClone(observed)
  changed.adapters[0].extensions.push('.future')
  assert.throws(()=>capabilityCheck(manifest,changed),/extensions changed/)
  assert.throws(()=>capabilityCheck(manifest,{...observed,versions:{mcp:'0.0.0'}}),/mcp release/)
  assert.throws(()=>strictJSON('{"id":"a","\\u0069d":"b"}','manifest'),/duplicate/)
})

test('one changed byte invalidates the evaluation, even with the same version, filenames and lengths',()=>{
  const source={names:['a','b'],get:k=>Buffer.from(k)}
  const a=identity(source),b=identity({...source,names:['b','a']})
  assert.deepEqual(a,b)
  assert.notEqual(a.sha256,identity({...source,get:k=>Buffer.from(k.toUpperCase())}).sha256)
  const report=active.verify()
  assert.throws(()=>validateReceipt(report,manifest,{...inputs,sha256:'0'.repeat(64)},database),/Stale eval inputs/)
  assert.throws(()=>validateReceipt({...report,release:'1.1.1'},manifest,inputs,database),/Stale eval release/)
})

test('recomputing a checksum cannot bless a missed rule, wrong column, duplicate or removed case',()=>{
  const {rows}=active.verify()
  const reissue=data=>receipt(manifest,inputs,data,database)
  assert.throws(()=>reissue(rows.slice(1)),/scenarios changed/)
  assert.throws(()=>reissue([rows[1],...rows.slice(1)]),/duplicates/)
  for(const [caseId,change] of [
    ['policy/direct',o=>{o.fail[0]=o.fail[0].replace(':17',':18')}],
    ['policy/relax-only',o=>{o.pr=[1,0,0]}],
    ['stock/retry',o=>{o.quantities[2]=9}],
    ['go-method/ReflectedConditional',o=>{o.candidates.pop()}],
    ['drizzle-audit/twiceAwait',o=>{o.runtime[3]--}],
    ['drizzle-audit/elsewhere',o=>{o.gate=[]}],
    ['database/drizzle/rollback',o=>{o.sites=[]}],
    ['probe-typescript/readModifyWrite',o=>{o.sites.pop()}],
    ['probe-javascript/reflectSetter',o=>{o.runtime[0]++}],
    ['probe-typescript/assignmentNamed',o=>{o.sites.pop()}],
    ['probe-javascript/nestedAssignment',o=>{o.gate=[]}],
    ['probe-typescript/paramDirect',o=>{o.sites[0][2]='4:18'}],
    ['probe-javascript/paramChoice',o=>{o.runtime[1]=10}],
    ['probe-csharp/BoundChoice',o=>{o.candidates.pop()}],
    ['probe-csharp/InjectedMethod',o=>{o.alternate[3]--}],
    ['probe-python/member',o=>{o.alternate[3]--}],
    ['probe-python/alternatives',o=>{o.candidates.pop()}],
    ['probe-python/method',o=>{o.sites[0][0]='read'}],
    ['native/lambdaObjectCopy',o=>{o.unknown=[]}],
    ['native/lambdaInitCtor',o=>{o.fail=[]}],
    ['native/lambdaAlgorithm',o=>{o.trace.pop()}],
    ['native/lambdaUnknownRange',o=>{o.unknown=[]}],
    ['native/constexprInitOn',o=>{o.flag=0}],
    ['probe-program/unknown-c-designators',o=>{o.fail.pop()}],
    ['probe-program/unknown-method-handle',o=>{o.unknown=[]}],
    ['probe-program/good-native',o=>{o.runtime[0].reverse()}],
    ['probe-program/unknown-c-designators',o=>{o.runtime[0].readSlot=11}],
    ['native/localDestructor',o=>{o.trace.pop()}],
    ['native/arrayEmbedded',o=>{o.proof=[]}],
    ['native/contextOff',o=>{o.runtime[2]--}],
    ['native/macroBypass',o=>{o.flag=0}],
    ['go-method/Direct',o=>{o.runtime[1]++}],
    ['jvm/finiteName',o=>{o.candidates[0]='Api#Hold:entry'}],
    ['jvm/variableWrite',o=>{o.gate=[]}],
    ['jvm/openReceiver',o=>{o.alternate[3]=11}],
    ['jvm/exactWide',o=>{o.runtime[0]='true'}],
    ['project/native/direct',o=>{o.fail[0]=o.fail[0].replace('#fast','#default')}],
    ['project/java/unknown',o=>{o.exit=0;o.unknown=[]}],
    ['database/jdbc/statementBatch',o=>{o.classification='review'}],
    ['database/tag/multiple',o=>{o.sites[0][3]++}],
    ['database/rusqlite/next',o=>{o.sites[0][2]--}],
    ['database/rusqlite/no_step',o=>{o.classification='write'}],
    ['navigation/stale-guide',o=>{o.after=1}],
    ['navigation/fts-unicode',o=>{o.rows[0][2]--}],
    ['navigation/fts-rename',o=>{o.counts.removed=0}],
    ['navigation/graph-possible',o=>{o.certain++}],
    ['navigation/ref-pages',o=>{o.sites--;o.pages--}],
    ['navigation/graph-refs',o=>{o.sites.pop()}],
    ['navigation/graph-address',o=>{o.calls++}],
    ['navigation/graph-unknown',o=>{o.writes++}],
    ['navigation/graph-candidates',o=>{o.candidates[0]++}],
    ['policy/private-reference',o=>{o.fail[0]=o.fail[0].replace('#fast','#default')}],
    ['navigation/policy-private-reference',o=>{o.unmatched=[]}],
    ['policy/lost-build-path',o=>{o.proposal.shift();o.exit=3}],
    ['navigation/policy-moved-write',o=>{o.baselineOnly=0}],
    ['navigation/policy-sdk',o=>{o.review=false}],
    ['navigation/policy-build',o=>{o.rows[0][1]='default'}],
    ['navigation/policy-waive-in-pr',o=>{o.unmatched=[]}],
    ['project/python/public',o=>{o.exit=1;o.unknown=['UNCERTAIN@src/orders/checkout.py:1:1']}]
  ]){
    const copy=structuredClone(rows)
    change(copy.find(r=>r.id===caseId).observed)
    assert.throws(()=>reissue(copy),/Mismatched evidence/)
  }
})

test('same-size aggregate tampering and edited SDK observations invalidate the archive',()=>{
  const report=active.verify()
  for(const change of [
    r=>{r.summary.states.pass++;r.summary.states.unknown--},
    r=>{r.rows.find(x=>x.id==='navigation/compact-route').observed.calls++},
    r=>{r.database.preciseWrites++;r.database.uncertainWrites--},
    r=>{r.sha256='f'.repeat(64)}
  ]){
    const altered=structuredClone(report)
    change(altered)
    assert.throws(()=>validateReceipt(altered,manifest,inputs,database),/Corrupt evaluation/)
  }
  const overspend=structuredClone(report.rows)
  overspend.find(r=>r.id==='navigation/warehouse').observed.routeTokens=100000
  assert.throws(()=>receipt(manifest,inputs,overspend,database),/budget exceeded/)
  for(const [field,message] of [['fullTokens',/corpus/],['lookup',/Inconsistent navigation cost/]]) {
    const fabricated=structuredClone(report.rows)
    fabricated.find(r=>r.id==='navigation/warehouse').observed[field]++
    assert.throws(()=>receipt(manifest,inputs,fabricated,database),message)
  }
})

test('database counts come from individual traces, including rollback and conservative false blocks',()=>{
  const report=active.verify()
  const measured=summarize(report.rows)
  const {cohort,...totals}=report.database
  assert.deepEqual(measured.totals,totals)
  assert.deepEqual([...measured.groups.keys()].sort(),[...manifest.databaseSuites].sort())
  assert.equal(measured.groups.get('builder').reviewNonWrites,3)
  const get=id=>report.rows.find(r=>r.id==='database/rusqlite/'+id)
  assert.equal(get('rollback').runtime.remaining,get('no_step').runtime.remaining)
  assert.equal(get('rollback').runtime.hook,'UPDATE')
  assert.equal(get('no_rows').runtime.hook,'')
  assert.equal(get('no_rows').runtime.operation,'UPDATE')
  assert.deepEqual(get('no_step').runtime.sql,[])
  const forged=structuredClone(get('rollback'))
  forged.observed={classification:'none',sites:[],gate:[]}
  assert.throws(()=>summarize([forged]),/rollback/)
  for(const change of [
    r=>r.runtime.sql.pop(),r=>r.runtime.hook='',r=>r.runtime.remaining=0,
    r=>r.snippet.line++,r=>r.snippet.marks[0][2]++,r=>r.snippet.code+=';'
  ]){
    const copy=structuredClone(report.rows)
    const row=copy.find(r=>r.id===get('rollback').id)
    change(row)
    assert.throws(()=>receipt(manifest,inputs,copy,database),/Mismatched execution|diagnostic positions|source excerpt/)
  }
  assert(markdown(report).includes('Rust rusqlite'))
  const html=dashboard(report)
  assert.equal((html.match(/class="proof-grid"/g)??[]).length,database.cases)
  assert(html.includes('<mark>tx.execute</mark>'))
  const changed=structuredClone(report)
  const row=changed.rows.find(r=>r.id===get('rollback').id)
  row.runtime.sql[0]='</code><script>throw 0</script>'
  row.snippet.detail='<img src=x>'
  const safe=dashboard(changed)
  assert(!safe.includes('<script>throw 0')&&!safe.includes('<img src=x>'))
})
