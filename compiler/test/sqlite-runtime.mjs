// Execute only the reviewed SQLite fixture (never a pull-request tree).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { root } from './fixture.mjs'
import { variations } from './variations.mjs'
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-sql-'))
const src=path.join(temp,'src')
const invoke=(exe,args)=>JSON.parse(execFileSync(exe,args,{cwd:temp,encoding:'utf8',timeout:40000}))
const python=program=>invoke(process.env.INVARIA_PYTHON??'python3',['-ISB','-c',
  'import sys, json, sqlite3\nsys.path.insert(0,"src")\nfrom orders.checkout import Checkout\n'+program])
const catalog=()=>invoke(process.execPath,['--input-type=module','-e',
  'import {Available} from "./src/catalog/available.mjs"; console.log(JSON.stringify([Available("tea"),Available("absent")]))'])
try {
  fs.cpSync(path.join(root,'examples/polyglot/sqlite/src'),src,{recursive:true})
  const file=path.join(src,'orders/checkout.py')
  const good=fs.readFileSync(file,'utf8')
  const versions={good,...variations('sqlite',good)}
  const db=new DatabaseSync(path.join(temp,'warehouse.db'))
  db.exec(fs.readFileSync(path.join(src,'ledger/stock.sql'),'utf8'))
  const reset=()=>db.prepare('INSERT OR REPLACE INTO Stock VALUES (?,?)').run('tea',12)
  for(const [scenario,qty,ok,stock] of [['good',3,true,9],['good',13,false,12],['good',-2,false,12],
    ['good',1.5,false,12],['direct',3,false,0],['privateCall',-2,true,14],['uncertain',3,true,9],['uncertain',-2,false,0]]) {
    reset()
    fs.writeFileSync(file,versions[scenario])
    assert.deepEqual(catalog(),[12,0])
    const accepted=python('print(json.dumps(Checkout("tea",'+qty+')))')
    assert.equal(accepted,ok)
    assert.deepEqual(catalog(),[stock,0])
    console.log(JSON.stringify({scenario,qty,accepted,initial:12,final:stock}))
  }
  reset()
  fs.writeFileSync(file,good)
  const result=python(`from concurrent.futures import ThreadPoolExecutor
with ThreadPoolExecutor(max_workers=8) as pool:
    accepted = sum(pool.map(lambda _: Checkout("tea",1), range(32)))
print(json.dumps(dict(accepted=accepted, runtime=sqlite3.sqlite_version)))`)
  assert.equal(result.accepted,12)
  assert.deepEqual(catalog(),[0,0])
  console.log(JSON.stringify({scenario:'concurrent',workers:8,requests:32,...result,initial:12,final:0}))
  const js=path.join(src,'catalog/available.mjs')
  const original=fs.readFileSync(js,'utf8')
  fs.writeFileSync(js,original.replace('const lookup =','db.prepare("UPDATE Stock SET quantity = 0 WHERE sku = ?").run(sku)\n    const lookup ='))
  reset()
  assert.deepEqual(catalog(),[0,0])
  assert.equal(python('print(json.dumps(Checkout("tea",3)))'),false)
  console.log(JSON.stringify({scenario:'node-direct',initial:12,final:0,sqlite:process.versions.sqlite}))
  db.close()
} finally { fs.rmSync(temp,{recursive:true,force:true}) }
