import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {root} from './fixture.mjs'
import {compile} from '../model.mjs'
import {json} from '../snapshot.mjs'
import {file,asyncSource,asyncCases,ownerFile,ownerSource,callers} from './async-sqlalchemy-cases.mjs'
import {sites} from './jdbc-cases.mjs'

export function verifyAsync({cwd,dir,input,python}){
  // Keep the synchronous concurrency test's final balance for the Kysely
  // reader. The two Python processes share packages, never a database.
  const working=path.join(cwd,'async')
  fs.mkdirSync(working)
  fs.cpSync(path.join(cwd,'src'),path.join(working,'src'),{recursive:true})
  fs.writeFileSync(path.join(working,'src/async_checks.py'),asyncSource)
  fs.writeFileSync(path.join(working,ownerFile),ownerSource)
  fs.writeFileSync(path.join(working,file),callers.map(c=>c.code).join('\n'))
  const report=JSON.parse(execFileSync(python,['-ISB',path.join(root,'compiler/test/async_sqlalchemy_runtime.py')],
    {cwd:working,input:json({cases:asyncCases,callers}),encoding:'utf8',timeout:90000}))
  const model=compile({...input,sources:{...input.sources,[file]:asyncSource}})
  const summary={cases:asyncCases.length,writes:0,preciseWrites:0,uncertainWrites:0,nonWrites:0}
  assert.equal(report.records.length,asyncCases.length)
  for(const [i,row] of report.records.entries()) {
    const c=asyncCases[i]
    assert.equal(row.id,c.id)
    const {issues,effects,kind}=sites(model,row.id,file)
    row.sites=effects.map(a=>[a.kind,a.method,a.line,a.column,a.proof.origin?.line??null])
    row.gate=issues.map(d=>[d.rule,d.line,d.column])
    row.classification=kind
    assert.equal(kind,c.expect,c.id)
    if(row.sql.some(s=>/^(UPDATE|INSERT|DELETE) /.test(s))){
      summary.writes++
      assert(issues.length,c.id)
      if(kind==='review') {
        assert(issues.every(d=>d.status==='unknown'),c.id)
        assert(!effects.some(a=>a.kind==='write'),c.id)
        summary.uncertainWrites++
      }else {
        assert.equal(kind,'write',c.id)
        assert.deepEqual(issues.map(d=>d.rule),['OWNER_WRITE'],c.id)
        summary.preciseWrites++
      }
    }else {
      summary.nonWrites++
      assert.deepEqual(issues,[],c.id)
      assert.equal(kind,row.sql.length?'read':'none',c.id)
    }
  }
  assert.equal(model.diagnostics.length,report.records.flatMap(r=>r.gate).length)
  assert.equal(report.callers.length,callers.length)
  for(const [i,row] of report.callers.entries()){
    const c=callers[i]
    const m=compile({...input,sources:{...input.sources,[file]:c.code,[ownerFile]:ownerSource}})
    row.gate=m.diagnostics.map(d=>d.rule)
    row.calls=m.facts.calls.filter(a=>a.file===file).map(a=>[a.to,a.line,a.column,a.proof.detail])
    assert.equal(row.id,c.id)
    assert.equal(row.sql.length,c.runs?1:0,c.id)
    assert.equal(row.remaining,c.runs?11:12,c.id)
    assert.equal(row.calls.length,Number(['pass','private'].includes(c.expect)),c.id)
    assert.deepEqual(row.gate,({private:['PRIVATE_ENTRY'],review:['UNCERTAIN']})[c.expect]??[],c.id)
    assert(m.entities[0].paths[0])
  }
  fs.writeFileSync(path.join(dir,'async-sqlalchemy-runtime.json'),json({...report,summary}))
  console.log('PASS async SQLAlchemy',report.sqlalchemy,'aiosqlite',report.aiosqlite,'SQLite',report.sqlite,json(summary).trim())
  console.log('PASS',report.callers.length,'await/close/handoff owner chains')
}
