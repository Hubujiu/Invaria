// Only maintained probes run here. The worker has its own cwd, module cache
// and database. Optional native comparison uses a separately installed driver.
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {createRequire} from 'node:module'
import {DatabaseSync} from 'node:sqlite'
import SQLiteClient from 'knex/lib/dialects/better-sqlite3/index.js'
import {SQLiteDriver} from './knex-fixture.mjs'
import {root} from './fixture.mjs'
import {compile} from '../model.mjs'
import {json,snapshot} from '../snapshot.mjs'
import {compare} from './database-oracle.mjs'
import * as suite from './knex-cases.mjs'

async function run(dir,native) {
  const require=createRequire(import.meta.url)
  const Driver=native?require(native):SQLiteDriver
  const version=native?require(path.join(native,'package.json')).version:'node:sqlite'
  const events=[]
  class Traced extends Driver {
    prepare(sql){
      events.push(sql)
      return super.prepare(sql)
    }
  }
  SQLiteClient.prototype._driver=()=>Traced
  const Observer=native?Driver:DatabaseSync
  const conn=new Observer('warehouse.db')
  const sqlite=conn.prepare('SELECT sqlite_version() AS version').get().version
  const sample=path.join(dir,'probes.mts')
  fs.writeFileSync(sample,suite.probes)
  const actions=await import(pathToFileURL(sample).href)
  try {
    conn.exec('CREATE TABLE warehouse_stock(sku TEXT PRIMARY KEY,quantity INTEGER); CREATE TABLE audit(op TEXT)')
    for(const op of ['INSERT','UPDATE','DELETE'])conn.exec(
      `CREATE TRIGGER log_${op} AFTER ${op} ON warehouse_stock BEGIN INSERT INTO audit VALUES ('${op}'); END`)
    const records=[]
    for(const c of suite.cases) {
      conn.exec("DELETE FROM warehouse_stock;INSERT INTO warehouse_stock VALUES('tea',12);DELETE FROM audit")
      events.length=0
      await actions[c.id]('warehouse_stock',"UPDATE warehouse_stock SET quantity=9 WHERE sku='tea'")
      const sql=events.slice()
      const operation=sql.map(s=>s.trim().split(/[\s;]/)[0].toUpperCase()).filter(op=>op!=='BEGIN'&&op!=='COMMIT').join(' ')
      const rows=conn.prepare('SELECT op FROM audit ORDER BY rowid').all().map(r=>r.op)
      const affected=c.id==='noRows'||!operation||operation==='SELECT'?[]:
        c.id==='aliasInsert'?['INSERT','INSERT']:[operation]
      assert.deepEqual(rows,affected,c.id)
      const remaining=conn.prepare("SELECT quantity FROM warehouse_stock WHERE sku='tea'").get()?.quantity??null
      records.push({id:c.id,operation,remaining,rows,sql})
    }
    return {driver:native?'better-sqlite3 '+version:'node:sqlite via synchronous statement bridge',
      knex:require('knex/package.json').version,node:process.version,sqlite,records}
  }finally{
    await actions.close()
    conn.close()
  }
}

if(process.argv[2]==='--worker') {
  // The public command never accepts candidate source or case files.
  const dir=process.cwd()
  assert.equal(path.dirname(dir),path.join(root,'output/boundary'))
  assert(/^knex-[a-zA-Z0-9]+$/.test(path.basename(dir)))
  process.stdout.write(json(await run(dir,process.argv[3])))
}else{
  const native=process.argv[2]==='--native' && process.argv[3]
  assert(process.argv.length===2||process.argv.length===4&&native&&path.isAbsolute(native))
  const out=path.join(root,'output/boundary')
  fs.mkdirSync(out,{recursive:true})
  const input=snapshot(path.join(root,'examples/boundaries/sqlalchemy'))
  const model=compile({...input,sources:{...input.sources,[suite.file]:suite.probes}})
  const cwd=fs.mkdtempSync(path.join(out,'knex-'))
  try {
    const report=JSON.parse(execFileSync(process.execPath,[fileURLToPath(import.meta.url),'--worker',...(native?[native]:[])],
      {cwd,timeout:40000,encoding:'utf8'}))
    assert.equal(report.records.length,suite.cases.length)
    let i=0
    Object.assign(report,compare(model,suite,()=>report.records[i++]))
    assert.equal(model.diagnostics.length,report.records.reduce((n,r)=>n+r.gate.length,0))
    if(native) {
      const stored=JSON.parse(fs.readFileSync(path.join(out,'knex-runtime.json')))
      for(const k of ['knex','summary','records'])assert.deepEqual(report[k],stored[k],k)
    }
    fs.writeFileSync(path.join(out,native?'knex-native.json':'knex-runtime.json'),json(report))
    console.log('PASS Knex',report.knex,report.driver,'SQLite',report.sqlite,'driver statements + row triggers',json(report.summary).trim())
  }finally{
    fs.rmSync(cwd,{recursive:true,force:true})
  }
}
