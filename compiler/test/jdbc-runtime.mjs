// Optional oracle for maintained examples only. Never run a PR or accept
// its classpath. The compiler itself does not load any JDBC driver.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {root} from './fixture.mjs'
import {fixture} from './boundary-cases.mjs'
import {cases,file,probes} from './jdbc-cases.mjs'
import {compare} from './database-oracle.mjs'
import {compilerDriver} from './drivers.mjs'
import {injected} from './opaque-clients.mjs'
import * as go from './gosql-cases.mjs'
import {verifyGoSQL} from './gosql-runtime.mjs'
import * as rust from './rusqlite-cases.mjs'
import {verifyRusqlite} from './rusqlite-runtime.mjs'
import {nativeSources} from './native-sql-cases.mjs'
import {verifyNativeSQL} from './native-sql-runtime.mjs'
import {hash,json} from '../snapshot.mjs'
import {compile} from '../model.mjs'

const {input,bad,unknown}=fixture('jdbc')
const python=process.env.INVARIA_PYTHON||'python3'
const java=process.env.INVARIA_JAVA||'java'
const assets=name=>path.join(root,fs.existsSync(path.join(root,'vendor',name))?'vendor':'.invaria/assets',name)
const dir=path.join(root,'output/boundary')
fs.mkdirSync(dir,{recursive:true})
const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-jdbc-'))
const run=(bin,args,extra={})=>execFileSync(bin,args,{cwd,timeout:180000,encoding:'utf8',
  env:{...process.env,...extra}}).trim()
const save=(name,text)=>{
  const dest=path.join(cwd,name)
  fs.mkdirSync(path.dirname(dest),{recursive:true})
  fs.writeFileSync(dest,text)
}
try {
  for(const line of fs.readFileSync(path.join(root,'compiler/test/jdbc.lock'),'utf8').trim().split('\n')){
    const [digest,relative]=line.split(/\s+/)
    const archive=path.join(assets('jdbc'),path.basename(relative))
    assert.equal(hash(fs.readFileSync(archive)),digest,relative)
    run('dpkg-deb',['-x',archive,'tree'])
  }
  const jar=path.join(cwd,'tree/usr/share/java/xerial-sqlite-jdbc.jar')
  const jni=path.join(cwd,'tree/usr/lib/x86_64-linux-gnu/jni')
  run(python,['-I','-m','pip','--isolated','--disable-pip-version-check','install','--no-index',
    '--no-compile','--no-cache-dir','--find-links',assets('sqlalchemy'),'--target',path.join(cwd,'deps'),
    '--require-hashes','--only-binary=:all:','--no-deps','-r',path.join(root,'compiler/test/sqlalchemy.lock')])
  const withRust=process.argv.includes('--rust')
  const sources={...input.sources,...injected,...nativeSources,[file]:probes,[go.file]:go.probes,
    ...(withRust?{[rust.file]:rust.probes}:{})}
  const model=compile({...input,sources})
  const variants={
    'src/catalog/Bypass.java':bad.replace('class Report','class Bypass'),
    'src/catalog/Switch.java':unknown.replace('class Report','class Switch')
  }
  const trusted={...sources,...variants}
  for(const [f,body] of Object.entries(trusted))save(f,body)
  const sqlalchemy=run(python,['-ISB','-c',`import sys
sys.path[:0] = ['deps','src']
import sqlalchemy
from ledger.models import Stock,metadata,engine
metadata.create_all(engine)
with engine.begin() as c:
    c.execute(Stock.insert(), {"sku": "tea", "quantity": 12})
print(sqlalchemy.__version__)`])
  save('Compile.java',compilerDriver)
  run(java,['Compile.java','-proc:none','-encoding','UTF-8','-d','classes','-cp',jar,
    path.join(root,'compiler/test/JdbcOracle.java'),...Object.keys(trusted).filter(f=>f.endsWith('.java'))])
  const rows=run(java,['-Djava.library.path='+jni,'-Dorg.sqlite.lib.path='+jni,'-ea','-cp','classes:'+jar,
    'JdbcOracle',...cases.map(c=>c.id)]).split('\n')
  const [jvm,driver,sqlite]=rows.shift().split('\t')
  const take=(expected,op,qty)=>{
    const [id,hook,balance]=rows.shift().split('\t')
    assert.equal(id,expected)
    const remaining=JSON.parse(balance)
    // SQLite can truncate an unfiltered DELETE without per-row callbacks.
    // Each test begins with exactly one row. Verify absence independently
    // and retain the raw callback, including the missing one.
    const operation=hook || (remaining===null?'DELETE':'')
    assert.equal(operation,op,id)
    assert.equal(remaining,qty,id)
    return {id,hook,operation,remaining}
  }
  const fromPython=take('fromPython','',12).remaining
  const {summary,records}=compare(model,{cases,file},c=>take(c.id,c.operation,c.qty))
  assert.equal(records.find(r=>r.id==='removeOne').hook,'DELETE')
  assert.equal(records.find(r=>r.id==='rollback').hook,'UPDATE')
  const scenarios=[
    take('bypass','UPDATE',0),take('choiceRead','',12),take('choiceWrite','UPDATE',0),
    take('concurrent',Array(12).fill('UPDATE').join(','),0),take('rejected','',12),take('owner','UPDATE',9)
  ]
  assert.deepEqual(rows,[])
  const temp=fs.mkdtempSync(path.join(dir,'trusted-'))
  let storefront
  try {
    const script=path.join(temp,'view.mts')
    fs.writeFileSync(script,input.sources['src/catalog/view.ts']+
      '\nconsole.log(JSON.stringify(await Available()))\nawait Close()\n')
    storefront=JSON.parse(run(process.execPath,[script]))
    assert.deepEqual(storefront,[{sku:'tea',quantity:9}])
  } finally {fs.rmSync(temp,{force:true,recursive:true})}
  fs.writeFileSync(path.join(dir,'jdbc-runtime.json'),json({jvm,driver,sqlite,sqlalchemy,
    node:process.version,fromPython,scenarios,storefront,concurrency:{attempts:32,accepted:12,remaining:0},
    summary,records}))
  console.log('PASS JDBC',driver,'SQLite',sqlite,'row events including rollback',json(summary).trim())
  console.log('PASS SQLAlchemy seed → reflected Java reservation → Kysely storefront',fromPython,'→',storefront[0].quantity)
  console.log('PASS bypass and both runtime choices, 12 successful reservations in 32 concurrent attempts, no overdraft')
  if(withRust)verifyRusqlite({cwd,assets,run,save,dir,model,python})
  const sqliteSource=verifyGoSQL({cwd,assets,run,save,dir,model})
  verifyNativeSQL({driver:sqliteSource,run,save,model,dir})
  const evidence=Object.keys(injected).map(file=>{
    const findings=model.diagnostics.filter(d=>d.file===file)
    assert.equal(findings.length,1,file)
    const [d]=findings
    assert.equal(d.status,'unknown')
    assert.equal(d.proof.origin.file,'src/ledger/models.py')
    assert(!model.facts.accesses.some(a=>a.file===file))
    return {file,line:d.line,rule:d.rule,status:d.status,proof:d.proof}
  })
  save('opaque.mts',injected['src/catalog/gateway.ts']+`
import {DatabaseSync} from 'node:sqlite'
const db=new DatabaseSync('warehouse.db')
db.exec("INSERT OR REPLACE INTO warehouse_stock VALUES ('tea',12)")
const sql:string[]=[]
discount({raw:(q:string)=>{sql.push(q);db.exec(q)}})
console.log(JSON.stringify({remaining:db.prepare("SELECT quantity FROM warehouse_stock WHERE sku='tea'").get()?.quantity,sql}))
db.close()
`)
  const discount=JSON.parse(run(process.execPath,['opaque.mts']))
  assert.equal(discount.remaining,9)
  assert.equal(discount.sql.length,1)
  const clear=JSON.parse(run(python,['-ISB','-c',`import sys,sqlite3,types,json
sys.path.insert(0,'src')
from catalog.gateway import clear_report
db=sqlite3.connect('warehouse.db')
assert db.execute("SELECT quantity FROM warehouse_stock WHERE sku='tea'").fetchone()==(9,)
queries=[]
def lookup(name):
    assert name=='warehouse_stock'
    return types.SimpleNamespace(delete=lambda: db.execute("DELETE FROM warehouse_stock"))
db.set_trace_callback(queries.append)
clear_report(types.SimpleNamespace(table=lookup))
db.commit()
db.set_trace_callback(None)
print(json.dumps(dict(rows=db.execute("SELECT COUNT(*) FROM warehouse_stock").fetchone()[0],sql=queries)))
db.close()`]))
  assert.equal(clear.rows,0)
  assert(clear.sql.includes('DELETE FROM warehouse_stock'))
  fs.writeFileSync(path.join(dir,'opaque-runtime.json'),json({initial:12,discount,clear,evidence}))
  console.log('PASS injected TypeScript and Python clients, two review findings, no fabricated write edges')
} finally {fs.rmSync(cwd,{force:true,recursive:true})}
