// Only the fixed probes in this package run here. The analyzer has no DB
// connection. Row triggers record changes by any connection in the sandbox.
import fs from 'node:fs'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {root} from './fixture.mjs'
import {json,snapshot} from '../snapshot.mjs'
import {compile} from '../model.mjs'
import {compare} from './database-oracle.mjs'
import {cases,probes,file} from './tag-cases.mjs'

const runner=`
import {mkdirSync} from 'node:fs'
const initial=process.cwd()
const close=DatabaseSync.prototype.close
const inspect=db=>({
  operation:db.prepare("SELECT op FROM audit ORDER BY rowid").all().map(x=>x.op).join(" "),
  remaining:db.prepare("SELECT quantity FROM warehouse_stock WHERE sku='tea'").get()?.quantity??null
})
const records=[]
for(const action of [${cases.map(c=>c.id).join(',')}]){
  // A partially stepped iterator can retain a write lock even after close.
  // Never let an uncommitted statement affect the following experiment.
  mkdirSync(action.name)
  process.chdir(action.name)
  const conn=new DatabaseSync("warehouse.db")
  conn.exec("CREATE TABLE warehouse_stock(sku TEXT PRIMARY KEY,quantity INTEGER NOT NULL); CREATE TABLE audit(op TEXT); INSERT INTO warehouse_stock VALUES('tea',12)")
  for(const op of ["INSERT","UPDATE","DELETE"])
    conn.exec("CREATE TRIGGER log_"+op+" AFTER "+op+" ON warehouse_stock BEGIN INSERT INTO audit VALUES ('"+op+"'); END")
  const store=conn.createTagStore()
  const send=store.run.bind(store)
  const client={$executeRaw:send,$queryRaw:send,sql:send}
  let local
  DatabaseSync.prototype.close=function(){
    local=inspect(this)
    close.call(this)
  }
  action(client,send,"tea",3)
  DatabaseSync.prototype.close=close
  records.push({id:action.name,...local,otherConnection:inspect(conn)})
  conn.close()
  process.chdir(initial)
}
console.log(JSON.stringify(records))
`

const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-sql-tags-'))
try{
  const input=snapshot(path.join(root,'examples/boundaries/sqlalchemy'))
  const m=compile({...input,sources:{...input.sources,[file]:probes}})
  fs.writeFileSync(path.join(cwd,'probes.mts'),probes+runner)
  const records=JSON.parse(execFileSync(process.execPath,['--no-warnings','probes.mts'],{cwd,timeout:30000,encoding:'utf8'}))
  assert.deepEqual(records.map(r=>r.id),cases.map(c=>c.id))
  for(const [i,c] of cases.entries()){
    const suspended=['step','late'].includes(c.id)
    assert.deepEqual(records[i].otherConnection,suspended?{operation:'',remaining:12}:
      {operation:c.operation,remaining:c.qty},c.id)
  }
  const report={node:process.version,sqlite:process.versions.sqlite,
    ...compare(m,{cases,file},c=>records.find(r=>r.id===c.id))}
  const dest=path.join(root,'output/boundary')
  fs.mkdirSync(dest,{recursive:true})
  fs.writeFileSync(path.join(dest,'tag-runtime.json'),json(report))
  console.log('PASS node:sqlite tag store, actual row triggers and injected tags',json(report.summary).trim())
}finally{
  fs.rmSync(cwd,{recursive:true,force:true})
}
