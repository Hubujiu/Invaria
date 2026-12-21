// The oracle executes maintained fixtures in a temporary project. No root,
// revision or client-provided code is accepted by this optional test command.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {root} from './fixture.mjs'
import {cases,session} from './sqlalchemy-cases.mjs'
import {snapshot,json} from '../snapshot.mjs'
import {compile} from '../model.mjs'
import {verifyKysely} from './kysely-runtime.mjs'
import {verifyAsync} from './async-sqlalchemy-runtime.mjs'
import * as aio from './aiosqlite-cases.mjs'
import {compare} from './database-oracle.mjs'

const python=process.env.INVARIA_PYTHON||'python3'
const wheels=path.join(root,fs.existsSync(path.join(root,'vendor/sqlalchemy'))?'vendor/sqlalchemy':'.invaria/assets/sqlalchemy')
const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-sa-'))
const sample=path.join(root,'examples/boundaries/sqlalchemy')
const file='src/orders/checkout.py'
try {
  execFileSync(python,['-I','-m','pip','--isolated','--disable-pip-version-check','install','--no-index',
    '--no-compile','--no-cache-dir','--find-links',wheels,'--target',path.join(cwd,'deps'),
    '--require-hashes','--only-binary=:all:','--no-deps','-r',path.join(root,'compiler/test/sqlalchemy.lock')],
    {cwd,timeout:120000})
  fs.cpSync(path.join(sample,'src'),path.join(cwd,'src'),{recursive:true})
  fs.writeFileSync(path.join(cwd,'src/checks.py'),cases.map(c=>session(c.code,c.id)).join('\n'))
  const report=JSON.parse(execFileSync(python,['-ISB',path.join(root,'compiler/test/sqlalchemy_runtime.py')],
    {cwd,input:json(cases),encoding:'utf8',timeout:90000}))
  const input=snapshot(sample)
  let writes=0,uncertainWrites=0
  for(const [i,record] of report.records.entries()) {
    const c=cases[i]
    assert.equal(c.id,record.id)
    const model=compile({...input,sources:{...input.sources,[file]:session(c.code,c.id)}})
    const d=model.diagnostics
    record.sites=model.facts.accesses.filter(a=>a.file===file).map(a=>[a.kind,a.method,a.line,a.column])
    record.gate=d.map(r=>r.rule)
    record.observed=record.sql.some(s=>/^(UPDATE|INSERT|DELETE) /.test(s))?'write':record.sql.length?'read':'none'
    record.classification=d.some(r=>r.status==='unknown')?'review':d.some(r=>r.rule==='OWNER_WRITE')?'write':
      record.sites.length?'read':'none'
    assert.equal(record.classification,c.expect,c.id)
    if(record.observed==='write') {
      writes++
      if(record.classification==='review')uncertainWrites++
      assert(d.length>0,c.id)
    } else assert(!record.gate.includes('OWNER_WRITE'),c.id)
    if(record.classification!=='review')assert.equal(record.classification,record.observed,c.id)
  }
  assert.equal(report.records.length,cases.length)
  report.summary={cases:cases.length,writes,preciseWrites:writes-uncertainWrites,uncertainWrites,
    nonWrites:cases.length-writes,review:report.records.filter(x=>x.classification==='review').length}
  const dir=path.join(root,'output/boundary')
  fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(path.join(dir,'sqlalchemy-runtime.json'),json(report))
  console.log('PASS SQLAlchemy',report.sqlalchemy,'SQLite',report.sqlite,json(report.summary).trim(),json(report.concurrent).trim())
  verifyAsync({cwd,dir,input,python})
  const aioRoot=path.join(cwd,'direct')
  fs.mkdirSync(aioRoot)
  fs.writeFileSync(path.join(aioRoot,'async_db.py'),aio.probes)
  const {records,...versions}=JSON.parse(execFileSync(python,['-ISB',path.join(root,'compiler/test/aiosqlite_runtime.py')],
    {cwd:aioRoot,input:json({...aio.actual,cases:aio.cases.map(c=>c.id)}),encoding:'utf8',timeout:30000}))
  assert.deepEqual(records.map(r=>r.id),aio.cases.map(c=>c.id))
  const direct=compile({...input,sources:{...input.sources,[aio.file]:aio.probes}})
  const measured={...versions,...compare(direct,aio,c=>records.find(r=>r.id===c.id))}
  assert.equal(direct.diagnostics.length,measured.records.flatMap(r=>r.gate).length)
  fs.writeFileSync(path.join(dir,'aiosqlite-runtime.json'),json(measured))
  console.log('PASS direct aiosqlite',measured.aiosqlite,'SQLite',measured.sqlite,json(measured.summary).trim())
  verifyKysely(cwd,dir)
}finally{
  fs.rmSync(cwd,{recursive:true,force:true})
}
