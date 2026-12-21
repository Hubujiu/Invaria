// Trusted probe runner. The gate never loads either package or executes SQL.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {compile} from '../model.mjs'
import {hash,json,snapshot} from '../snapshot.mjs'
import {compare} from './database-oracle.mjs'
import {root} from './fixture.mjs'
import * as suite from './drizzle-cases.mjs'
import * as audit from './drizzle-audit.mjs'

const out=path.join(root,'output/boundary')
const vendor=path.join(root,'compiler/test/drizzle')
const lock=fs.readFileSync(path.join(vendor,'package-lock.json'))
const require=createRequire(import.meta.url)
const first=sql=>sql.trim().split(/[\s;]/)[0].toUpperCase()

async function execute(cwd,native){
  const mod=native?'drizzle-stable':'drizzle-orm'
  const client=path.join(vendor,'node_modules',mod)
  assert(fs.existsSync(client),'Install the locked compiler/test/drizzle dependencies with scripts disabled')
  const drizzle=require(path.join(client,'package.json')).version
  assert.equal(drizzle,JSON.parse(lock).packages['node_modules/'+mod].version)
  const nm=path.join(cwd,'node_modules')
  fs.mkdirSync(nm)
  // Test the exact upstream import identities in the program passed to L2.
  fs.cpSync(client,path.join(nm,'drizzle-orm'),{recursive:true})
  if(native)fs.symlinkSync(native,path.join(nm,'better-sqlite3'),'dir')
  const Driver=native?require(native):require('node:sqlite').DatabaseSync
  const driver=native?'better-sqlite3 '+require(path.join(native,'package.json')).version:'node:sqlite'
  // Use separate connections but a single SQLite library per worker. Two
  // libraries in one process may not coordinate locks on the same file.
  const observer=new Driver('warehouse.db')
  const archive=new Driver('archive.db')
  const observers=new Set([observer,archive])
  for(const db of observers)assert(db instanceof Driver,'Drizzle observer driver mismatch')
  archive.exec("CREATE TABLE warehouse_stock(sku TEXT PRIMARY KEY,quantity INTEGER); INSERT INTO warehouse_stock VALUES('tea',12)")
  const history=archive.prepare("SELECT quantity FROM warehouse_stock WHERE sku='tea'")
  const reset=archive.prepare('UPDATE warehouse_stock SET quantity=12')
  observer.exec('CREATE TABLE warehouse_stock(sku TEXT PRIMARY KEY,quantity INTEGER); CREATE TABLE audit(op TEXT)')
  for(const op of ['INSERT','UPDATE','DELETE'])observer.exec(
    `CREATE TRIGGER log_${op} AFTER ${op} ON warehouse_stock BEGIN INSERT INTO audit VALUES ('${op}'); END`)
  const version=db=>db.prepare('SELECT sqlite_version() AS v').get().v
  const sqlite=version(observer)
  const driverProbe=new Driver('warehouse.db')
  const engine=version(driverProbe)
  driverProbe.close()
  assert.equal(version(archive),engine,'Drizzle archive engine mismatch')

  // Preparing a statement does not submit it. Observe each actual step,
  // then independently verify committed rows with another connection.
  const {prepare,exec}=Driver.prototype
  const prepared=[],sql=[]
  Driver.prototype.exec=function(text,...rest){
    if(!observers.has(this))sql.push(text)
    return exec.call(this,text,...rest)
  }
  Driver.prototype.prepare=function(text,...rest){
    const stmt=prepare.call(this,text,...rest)
    if(observers.has(this))return stmt
    prepared.push(text)
    return new Proxy(stmt,{get(target,key,receiver){
      const value=Reflect.get(target,key,target)
      if(typeof value!=='function')return value
      return (...args)=>{
        if(['get','all','run'].includes(key))sql.push(text)
        const result=Reflect.apply(value,target,args)
        return result===target?receiver:result
      }
    }})
  }
  // Keep the second database's direct operations in a separate specimen.
  // The compiler reads exactly the same source text as the runtime.
  const groups=[suite.cases,audit.cases,audit.separate]
  const files=groups.map((rows,i)=>{
    const file=path.join(cwd,'probes-'+i+'.mts')
    fs.writeFileSync(file,i?audit.source(native,rows):native?suite.stable:suite.probes)
    return file
  })
  // Check the specimens against the installed upstream declarations too.
  execFileSync(process.execPath,[require.resolve('typescript/bin/tsc'),'--strict','--skipLibCheck',
    '--target','ES2022','--module','NodeNext','--moduleResolution','NodeNext','--noEmit',...files],
    {encoding:'utf8',timeout:60000,stdio:['ignore',2,2]})
  const actions=[],records=[],supplement=[]
  try {
    for(const file of files)actions.push(await import(pathToFileURL(file).href))
    for(const [i,group] of groups.entries())for(const c of group){
      if(i)reset.run()
      observer.exec("DELETE FROM warehouse_stock; INSERT INTO warehouse_stock VALUES('tea',12); DELETE FROM audit")
      prepared.length=sql.length=0
      try{await actions[i][c.id]('warehouse_stock',"UPDATE warehouse_stock SET quantity=9 WHERE sku='tea'",3)}
      catch(e){throw Error(c.id,{cause:e})}
      const operation=sql.map(first).filter(v=>['INSERT','UPDATE','DELETE','SELECT'].includes(v)).join(' ')
      const rows=observer.prepare('SELECT op FROM audit ORDER BY rowid').all().map(r=>r.op)
      const remaining=observer.prepare("SELECT quantity FROM warehouse_stock WHERE sku='tea'").get()?.quantity??null
      const row={id:c.id,prepared:prepared.slice(),sql:sql.slice(),operation,rows,remaining}
      if(!i)records.push(row)
      else {
        row.archive=history.get().quantity
        audit.verifyExecution(row,native)
        supplement.push(row)
      }
    }
    return {node:process.version,drizzle,driver,sqlite:engine,observer:sqlite,lockSHA256:hash(lock),records,supplement}
  }finally {
    Driver.prototype.prepare=prepare
    Driver.prototype.exec=exec
    for(const run of actions){
      run.close()
      run.closeHistory?.()
    }
    archive.close()
    observer.close()
  }
}

if(process.argv[2]==='--worker'){
  const cwd=process.cwd()
  assert.equal(path.dirname(cwd),out)
  assert(/^drizzle-[a-zA-Z0-9]+$/.test(path.basename(cwd)))
  process.stdout.write(json(await execute(cwd,process.argv[3])))
}else{
  const native=process.argv[2]==='--native'&&process.argv[3]
  assert(process.argv.length===2 || native&&path.isAbsolute(native)&&process.argv.length===4)
  const input=snapshot(path.join(root,'examples/boundaries/sqlalchemy'))
  const model=compile({...input,sources:{...input.sources,[suite.file]:native?suite.stable:suite.probes}})
  fs.mkdirSync(out,{recursive:true})
  const cwd=fs.mkdtempSync(path.join(out,'drizzle-'))
  try{
    const {supplement,...report}=JSON.parse(execFileSync(process.execPath,[fileURLToPath(import.meta.url),'--worker',...(native?[native]:[])],
      {cwd,encoding:'utf8',timeout:120000}))
    const observed=[audit.cases,audit.separate].flatMap(rows=>{
      const sources={...input.sources,[suite.file]:audit.source(native,rows)}
      return audit.verify(compile({...input,sources}),rows)
    })
    assert.deepEqual(supplement.map(r=>r.id),observed.map(r=>r.id))
    const additional={...report,records:supplement.map((r,i)=>({...r,...observed[i]}))}
    let i=0
    Object.assign(report,compare(model,suite,()=>report.records[i++]))
    suite.verifyEvidence(report,!!native)
    assert.equal(model.diagnostics.length,report.records.reduce((n,r)=>n+r.gate.length,0))
    if(native){
      const actual=JSON.parse(fs.readFileSync(path.join(out,'drizzle-runtime.json')))
      suite.verifyEvidence(actual)
      const common=r=>r.records.map(({sql,prepared,...row})=>row)
      assert.deepEqual(common(report),common(actual))
      assert.deepEqual(common(additional),common(JSON.parse(fs.readFileSync(path.join(out,'drizzle-audit.json')))))
      assert.deepEqual(report.summary,actual.summary)
    }
    fs.writeFileSync(path.join(out,native?'drizzle-audit-native.json':'drizzle-audit.json'),json(additional))
    console.log('PASS Drizzle supplemental execution cases',supplement.length)
    fs.writeFileSync(path.join(out,native?'drizzle-native.json':'drizzle-runtime.json'),json(report))
    console.log('PASS Drizzle',report.drizzle,report.driver,'SQLite',report.sqlite,'independent observer',report.observer,
      'statement steps and committed row triggers',json(report.summary).trim())
  }finally{
    fs.rmSync(cwd,{recursive:true,force:true})
  }
}
