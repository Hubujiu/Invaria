// Trusted two-process oracle. The Python owner has already committed data
// to warehouse.db. Do not accept a path, snippet or plugin from a PR.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import {root} from './fixture.mjs'
import {cases,clientFile,specimen} from './kysely-cases.mjs'
import {snapshot,json} from '../snapshot.mjs'
import {compile} from '../model.mjs'

export function verifyKysely(cwd,dir) {
  const sample=snapshot(path.join(root,'examples/boundaries/sqlalchemy'))
  const source=sample.sources[clientFile]
  const fixture=fs.mkdtempSync(path.join(dir,'trusted-'))
  const run=path.join(fixture,'oracle.mts')
  try {
    fs.writeFileSync(run,source+cases.map(specimen).join('')+`
const conn=new DatabaseSync('warehouse.db')
const prepare=DatabaseSync.prototype.prepare
const statements:string[]=[]
DatabaseSync.prototype.prepare=function (sql) {
  if(/^\\s*(SELECT|UPDATE|DELETE|INSERT|REPLACE)\\b/i.test(sql))statements.push(sql)
  return prepare.call(this,sql)
}
const left=()=>prepare.call(conn,"SELECT quantity FROM warehouse_stock WHERE sku='tea'").get()?.quantity??null
const fromPython=(await Preview('tea')).quantity
const records=[]
for (const testCase of [${cases.map(c=>c.id).join(',')}]) {
  conn.exec("DELETE FROM warehouse_stock;INSERT INTO warehouse_stock VALUES('tea',12)")
  statements.length=0
  await testCase()
  records.push({id:testCase.name,sql:statements.slice(),remaining:left()})
}
await Close()
conn.close()
console.log(JSON.stringify({node:process.version,sqlite:process.versions.sqlite,fromPython,records}))
`)
    const report=JSON.parse(execFileSync(process.execPath,[run],{cwd,timeout:30000,encoding:'utf8'}))
    assert.equal(report.fromPython,0)
    const versions=JSON.parse(fs.readFileSync(path.join(root,'package.json'))).devDependencies
    report.kysely=versions.kysely
    report.driver=versions['kysely-node-sqlite']
    assert.equal(report.records.length,cases.length)
    let writes=0,uncertainWrites=0
    for(const [i,c] of cases.entries()) {
      const rec=report.records[i]
      assert.equal(rec.id,c.id)
      assert.equal(rec.remaining,c.left,c.id)
      assert.equal(rec.sql.map(s=>s.split(' ')[0].toUpperCase()).join(' '),c.op,c.id)
      rec.observed=!c.op?'none':c.op==='SELECT'?'read':'write'
      const m=compile({...sample,sources:{...sample.sources,[clientFile]:source+specimen(c)}})
      rec.sites=m.facts.accesses.filter(a=>a.from===clientFile+'#'+c.id).map(a=>[a.kind,a.method,a.line,a.column])
      rec.gate=m.diagnostics.map(d=>d.rule)
      rec.classification=m.diagnostics.some(d=>d.status==='unknown')?'review':rec.gate.includes('OWNER_WRITE')?'write':
        rec.sites.length?'read':'none'
      assert.equal(rec.classification,c.expect,c.id)
      if(rec.observed==='write') {
        writes++
        assert(rec.gate.length,c.id)
        if(rec.classification==='review')uncertainWrites++
      } else assert(!rec.gate.includes('OWNER_WRITE'),c.id)
      if(rec.classification!=='review')assert.equal(rec.observed,rec.classification,c.id)
    }
    report.summary={cases:cases.length,writes,preciseWrites:writes-uncertainWrites,uncertainWrites,
      nonWrites:cases.length-writes,review:report.records.filter(x=>x.classification==='review').length}
    fs.writeFileSync(path.join(dir,'kysely-runtime.json'),json(report))
    console.log('PASS Kysely',report.kysely,'node:sqlite',report.sqlite,json(report.summary).trim())
  }finally{fs.rmSync(fixture,{recursive:true,force:true})}
}
