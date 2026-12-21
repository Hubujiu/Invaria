// Test-only. Load the fixed example functions *after* analysis. Use Knex's
// SQLite query compiler, transactions, bindings and execution path. The
// only driver shim adapts the synchronous statement ABI to node:sqlite.
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import {pathToFileURL} from 'node:url'
import {observe} from './knex-fixture.mjs'
import {root} from './fixture.mjs'
import {compile} from '../model.mjs'
import {json,snapshot} from '../snapshot.mjs'
import {sites} from './jdbc-cases.mjs'
import {file,cases,probes} from './builder-cases.mjs'

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-builder-'))
try {
  const input=snapshot(path.join(root,'examples/boundaries/sqlalchemy'))
  const m=compile({...input,sources:{...input.sources,[file]:probes}})
  const sample=path.join(dir,'probes.mts')
  fs.writeFileSync(sample,probes)
  const actions=await import(pathToFileURL(sample).href)
  const records=[]
  for(const c of cases){
    const cwd=path.join(dir,c.id)
    fs.mkdirSync(cwd)
    const result=await observe(cwd,c,actions[c.id])
    const {issues,effects,kind}=sites(m,c.id,file)
    assert.equal(kind,c.expect,c.id)
    assert.equal(effects.length,0,c.id)
    assert.equal(issues.length,c.expect==='review'?1:0,c.id)
    for(const d of issues)assert.equal(d.status,'unknown',c.id)
    records.push({...result,sites:[],gate:issues.map(d=>[d.rule,d.line,d.column]),classification:kind})
  }
  const writes=records.filter(r=>r.operation).length
  const reviewNonWrites=records.filter(r=>!r.operation && r.classification==='review').length
  const summary={cases:records.length,writes,preciseWrites:0,uncertainWrites:writes,nonWrites:records.length-writes,reviewNonWrites}
  const report={node:process.version,sqlite:process.versions.sqlite,driver:'node:sqlite via synchronous statement bridge',
    knex:JSON.parse(fs.readFileSync(path.join(root,'package.json'))).devDependencies.knex,records,summary}
  const dest=path.join(root,'output/boundary')
  fs.mkdirSync(dest,{recursive:true})
  fs.writeFileSync(path.join(dest,'builder-runtime.json'),json(report))
  console.log('PASS injected Knex',report.knex,'node:sqlite',report.sqlite,'row triggers',json(summary).trim())
} finally {
  fs.rmSync(dir,{recursive:true,force:true})
}
