// Offline replay. The trusted runner owns the SQLite observations. This
// suite re-extracts every source position without importing either driver.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {reviewExtractor} from '../facts.mjs'
import {compile} from '../model.mjs'
import {hash,strictJSON} from '../snapshot.mjs'
import {fixture} from '../test/boundary-cases.mjs'
import {file} from '../test/drizzle-cases.mjs'
import {cases,separate,source,verify,verifyExecution} from '../test/drizzle-audit.mjs'
import {table} from '../test/jdbc-cases.mjs'

const read=name=>readFileSync(new URL(name,import.meta.url),'utf8')
const updates=sql=>sql.filter(s=>/^\s*UPDATE\b/i.test(s))

export function drizzleAudit(record){
  const name='./drizzle-audit-runtime.json',data=strictJSON(read(name),name)
  const lock=read('../test/drizzle/package-lock.json')
  assert.equal(data.lockSHA256,hash(lock))
  assert.equal(data.drizzle,JSON.parse(lock).packages['node_modules/drizzle-orm'].version)
  assert.equal(data.driver,'node:sqlite')
  assert.equal(data.sqlite,data.observer)
  assert.deepEqual(data.records.map(r=>r.id),[...cases,...separate].map(c=>c.id))
  const input=fixture('sqlalchemy').input,extract=reviewExtractor()
  let i=0
  for(const rows of [cases,separate]){
    const sources={...input.sources,[file]:source(false,rows)}
    const model=compile({...input,sources},extract(sources,input.analysis,input.sourceRoots))
    const observed=verify(model,rows)
    const accesses=model.facts.accesses.filter(a=>a.file===file)
    assert(accesses.every(a=>a.binding===table))
    assert.equal(observed.flatMap(r=>r.sites).length,accesses.length,'Unattributed Drizzle access')
    assert.equal(observed.flatMap(r=>r.gate).length,model.diagnostics.filter(d=>d.file===file).length,
      'Unattributed Drizzle diagnostic')
    for(const {id,sites,gate} of observed){
      const r=data.records[i++]
      verifyExecution(r,false)
      assert.deepEqual({id,sites,gate},{id:r.id,sites:r.sites,gate:r.gate},id)
      const prepared=updates(r.prepared),executed=updates(r.sql)
      assert.equal(r.operation,executed.map(()=>'UPDATE').join(' '),id)
      // Bind the method and its entire module, including connection and schema.
      const sourceSHA256=hash(JSON.stringify([file,id,model.sources[file]]))
      const traceSHA256=hash(JSON.stringify([r.prepared,r.sql,r.rows]))
      // Inventory balance, archive balance, UPDATE preparations, UPDATE
      // submissions on either connection, committed inventory row events.
      const runtime=[r.remaining,r.archive,prepared.length,executed.length,r.rows.length]
      record('drizzle-audit/'+id,{sourceSHA256,traceSHA256,runtime,sites,gate})
    }
  }
}
