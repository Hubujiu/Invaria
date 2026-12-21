// Recompute acceptance from individual observations. The table in the guide
// and the producer's summary are never used as the oracle for a row.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {root} from './fixture.mjs'
import {json,hash} from '../snapshot.mjs'
import {cases as orm, session} from './sqlalchemy-cases.mjs'
import {asyncCases,asyncSource,callers,ownerSource} from './async-sqlalchemy-cases.mjs'
import {cases as kysely,specimen} from './kysely-cases.mjs'
import * as tags from './tag-cases.mjs'
import * as builders from './builder-cases.mjs'
import * as knex from './knex-cases.mjs'
import * as drizzle from './drizzle-cases.mjs'
import * as aio from './aiosqlite-cases.mjs'
import * as jdbc from './jdbc-cases.mjs'
import * as go from './gosql-cases.mjs'
import * as rust from './rusqlite-cases.mjs'
import {nativeSQL} from './native-sql-cases.mjs'

const suites=[
  ['sqlalchemy',orm,orm.map(c=>session(c.code,c.id))],
  ['async-sqlalchemy',asyncCases,[asyncSource,callers,ownerSource]],
  ['kysely',kysely,kysely.map(specimen)],
  ['tag',tags.cases,tags.probes],
  ['builder',builders.cases,builders.probes],
  ['knex',knex.cases,knex.probes],
  ['drizzle',drizzle.cases,drizzle.probes],
  ['aiosqlite',aio.cases,[aio.probes,aio.actual]],
  ['jdbc',jdbc.cases,jdbc.probes],['gosql',go.cases,go.probes],
  ['rusqlite',rust.cases,rust.probes],
  ...nativeSQL.map(s=>[s.ext+'-sql',s.cases,s.probes])
]
const metrics=()=>({cases:0,writes:0,preciseWrites:0,uncertainWrites:0,nonWrites:0,reviewNonWrites:0})
function check(data,cases){
  const totals=metrics()
  const {records}=data
  assert.equal(records.length,cases.length)
  assert.equal(new Set(records.map(x=>x.id)).size,cases.length)
  for(const [i,r] of records.entries()) {
    const c=cases[i], id=c.id
    assert.equal(r.id,id)
    const operations=r.operation??r.sql.map(s=>s.trim().split(/\s+/)[0].toUpperCase()).join(' ')
    assert.equal(operations,c.operation??c.operations??c.op,id)
    assert.equal(r.remaining,'left' in c?c.left:c.qty,id)
    assert.equal(r.classification,c.expect,id)
    const attempted=/\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/.test(operations)
    const rules=r.gate.map(x=>typeof x==='string'?x:x[0])
    const writes=r.sites.filter(a=>a[0]==='write')
    totals.cases++
    if(attempted) {
      totals.writes++
      if(r.classification==='review') {
        assert(rules.length && rules.every(k=>['UNCERTAIN','UNRESOLVED'].includes(k)),id)
        assert.equal(writes.length,0,id)
        totals.uncertainWrites++
      } else {
        assert.equal(r.classification,'write',id)
        assert.deepEqual(rules,['OWNER_WRITE'],id)
        assert.equal(writes.length,1,id)
        assert(writes[0][2]>0 && writes[0][3]>0,id)
        totals.preciseWrites++
      }
    } else if(r.classification==='review'){
      // Opaque builders may execute eagerly or lazily. Report the cost of
      // this uncertainty separately from both writes and clean passes.
      assert(rules.length && rules.every(k=>k==='UNRESOLVED'),id)
      assert.equal(r.sites.length,0,id)
      totals.nonWrites++
      totals.reviewNonWrites++
    } else {
      assert(['none','read'].includes(r.classification),id)
      assert.deepEqual(rules,[],id)
      assert.equal(writes.length,0,id)
      totals.nonWrites++
    }
  }
  for(const [k,value] of Object.entries(totals)){
    if(k==='reviewNonWrites' && !value && !(k in data.summary))continue
    assert.equal(data.summary[k],value,k)
  }
  return totals
}

const mode=process.argv[2]??'--verify'
assert(process.argv.length<=3 && ['--verify','--record','--live'].includes(mode))
const archive=path.join(root,'docs/gate/evidence')
const input=mode==='--verify'?archive:path.join(root,'output/boundary')
const files=new Map()
const receipt={totals:metrics(),suites:{}}
for(const [name,cases,source] of suites){
  const file=name+'-runtime.json'
  const bytes=fs.readFileSync(path.join(input,file))
  const data=JSON.parse(bytes)
  const summary=check(data,cases)
  if(name==='drizzle'){
    drizzle.verifyEvidence(data)
    if(mode!=='--verify')assert.deepEqual(fs.readFileSync(path.join(input,'drizzle-audit.json')),
      fs.readFileSync(path.join(root,'compiler/eval/drizzle-audit-runtime.json')),'Drizzle supplemental runtime changed')
  }
  if(name==='knex'||name==='builder')
    assert.equal(data.knex,JSON.parse(fs.readFileSync(path.join(root,'package.json'))).devDependencies.knex)
  if(name==='rusqlite'){
    assert.equal(data.lockSHA256,hash(fs.readFileSync(path.join(root,'compiler/test/rusqlite/Cargo.lock'))))
    assert.equal(data.driver,'0.40.2')
    assert.equal(data.sqlite,'3.53.2')
    assert.equal(data.fromJDBC,9)
    for(const r of data.records){
      const verbs=r.sql.map(s=>s.trim().split(/\s+/)[0].toUpperCase())
      assert.deepEqual(verbs.filter(v=>['UPDATE','INSERT','DELETE'].includes(v)),r.operation?[r.operation]:[],r.id)
      assert.equal(r.hook,r.id==='no_rows'?'':r.operation,r.id)
      if(r.classification==='write')assert.equal(r.sites[0][1],r.operation,r.id)
      if(r.classification==='read')assert(verbs.includes('SELECT'),r.id)
      if(['rollback','implicit_rollback'].includes(r.id))assert.deepEqual(verbs,['BEGIN','UPDATE','ROLLBACK'])
      if(['query_inert','no_step','no_map_step','raw_no_step','cached_only','drop_rows'].includes(r.id))
        assert.deepEqual(verbs,[],r.id)
    }
  }
  if(name==='knex')for(const r of data.records) {
    const statements=r.sql.map(s=>s.trim().split(/[\s;]/)[0].toUpperCase())
    const tx=['inTransaction','transactionRead','transactionReturn','transactionIdle'].includes(r.id)
    const verbs=r.operation?[r.operation]:[]
    assert.deepEqual(statements,tx?['BEGIN',...verbs,'COMMIT']:verbs,r.id)
    assert.deepEqual(r.rows,r.id==='noRows'||r.operation==='SELECT'?[]:
      r.id==='aliasInsert'?['INSERT','INSERT']:verbs,r.id)
    if(r.classification==='write')assert.equal(r.sites[0][1],r.operation,r.id)
  }
  if(name==='builder'){
    for(const r of data.records){
      assert.equal(r.archive,r.id==='similar'?0:12,r.id)
      const verbs=r.sql.map(([s])=>s.trim().split(/\s+/)[0].toUpperCase()).filter(s=>['UPDATE','DELETE','INSERT'].includes(s))
      assert.deepEqual(verbs,r.id==='similar'?['UPDATE']:r.operation?[r.operation]:[],r.id)
      if(r.classification==='review'){
        assert.equal(r.gate.length,1,r.id)
        assert(r.gate[0][1]>0 && r.gate[0][2]>0,r.id)
      }
    }
  }
  if(name==='aiosqlite')for(const row of data.records)
    assert.equal(row.operation,row.sql.map(s=>s.trim().split(/\s+/)[0].toUpperCase()).join(' '),row.id)
  if(name==='tag'){
    for(const r of data.records){
      const suspended=['step','late'].includes(r.id)
      assert.deepEqual(r.otherConnection,suspended?{operation:'',remaining:12}:
        {operation:r.operation,remaining:r.remaining},r.id)
    }
  }
  if(name==='async-sqlalchemy'){
    assert.deepEqual(data.callers.map(c=>[c.id,c.remaining,c.sql.length,c.gate]),callers.map(c=>[
      c.id,c.runs?11:12,Number(c.runs),({private:['PRIVATE_ENTRY'],review:['UNCERTAIN']})[c.expect]??[]
    ]))
  }
  for(const k of Object.keys(summary))receipt.totals[k]+=summary[k]
  files.set(file,bytes)
  receipt.suites[name]={...summary,caseSHA256:hash(json([cases,source])),file,sha256:hash(bytes)}
}
const manifest=path.join(archive,'database-reports.json')
if(mode==='--record'){
  // Only this explicit maintainer operation replaces reviewed evidence.
  for(const [file,bytes] of files)fs.writeFileSync(path.join(archive,file),bytes)
  fs.writeFileSync(manifest,json(receipt))
}else{
  assert.deepEqual(receipt,JSON.parse(fs.readFileSync(manifest)),
    'Stale database observations or changed cases. Replay the trusted fixtures before recording.')
}
console.log('PASS database evidence',mode,JSON.stringify(receipt.totals))
