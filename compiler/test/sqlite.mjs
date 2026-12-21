import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { root } from './fixture.mjs'
import { snapshot } from '../snapshot.mjs'
import { compile } from '../model.mjs'
import { extract, reviewExtractor } from '../facts.mjs'
import { sqlStatements } from '../adapters/native.mjs'
import { draft } from '../architecture.mjs'
import { variations } from './variations.mjs'
import { route } from '../route.mjs'

const repo=snapshot(path.join(root,'examples/polyglot/sqlite'))
const py='src/orders/checkout.py',js='src/catalog/available.mjs',table='src/ledger/stock.sql'
const ddl=repo.sources[table]
const scan=(files)=>extract({[table]:ddl,...files})
const run=(files)=>compile({...repo,sources:{...repo.sources,...files}})
const summary=m=>m.diagnostics.map(d=>[d.rule,d.file,d.line,d.column])
const script=code=>'from sqlite3 import connect as open_db\ndef f():\n    d = open_db("./warehouse.db")\n    '+code.replaceAll('\n','\n    ')+'\n'

test('Python and node:sqlite query the same declared SQLite entity without a handwritten edge',()=>{
  const m=compile(repo)
  assert.deepEqual(summary(m),[])
  assert.deepEqual(m.facts.accesses.map(a=>[a.file,a.line,a.column,a.kind,a.method,a.database,a.binding]),[
    [js,7,12,'read','SELECT','warehouse.db',table+'#Stock'],
    ['src/inventory/api.py',13,20,'write','UPDATE','warehouse.db',table+'#Stock']])
  assert.equal(m.facts.symbols.find(s=>s.id===table+'#Stock').storage,'sqlite-table')
  assert.deepEqual(draft(m.facts,m.sources).entities.Stock,JSON.parse(repo.policy).entities.stock)
  assert.match(route(m,'stock','Reserve'),/WRITE via Reserve → Hold src\/inventory\/api\.py:13/)
  const v=variations('sqlite',repo.sources[py])
  assert.deepEqual(summary(run({[py]:v.direct})),[['OWNER_WRITE',py,10,13]])
  assert.deepEqual(summary(run({[py]:v.uncertain})),[['UNRESOLVED',py,10,13]])
  assert.deepEqual(summary(run({[py]:v.privateCall})),[['PRIVATE_ENTRY',py,1,1]])
})

test('actual SQL operations determine access, even when run from a reader and when existing imports are unchanged',()=>{
  const body=repo.sources[js].replace('const lookup =','db.prepare("UPDATE Stock SET quantity = 0 WHERE sku = ?").run(sku)\n    const lookup =')
  assert.deepEqual(summary(run({[js]:body})),[['OWNER_WRITE',js,6,5]])
  const file='src/orders/migration.sql'
  const m=run({[file]:'/*🍊*/ UPDATE "STOCK" SET quantity=0; -- current batch\nDELETE FROM main.stock WHERE sku IN (SELECT sku FROM Stock);'})
  assert.deepEqual(summary(m),[['OWNER_WRITE',file,1,15],['OWNER_WRITE',file,2,18]])
  assert.deepEqual(m.facts.accesses.filter(a=>a.file===file).map(a=>a.kind),['write','write','read'])
})

test('SQLite client aliases, cursor reads, prepared writes, scripts and nested closures preserve exact callers',()=>{
  const module=`import { DatabaseSync as DB } from 'node:sqlite'
export function direct(sku) {
  const conn = new DB('./warehouse.db')
  const q = conn.prepare('UPDATE main.stock SET quantity = 0 WHERE sku = ? RETURNING quantity')
  q.get(sku)
  conn.exec('DELETE FROM Stock; SELECT * FROM Stock;')
  conn.close()
}`
  const pyBody=script('cur = d.cursor()\ncur.execute("select * from [STOCK]").fetchall()\ncur.executemany("INSERT INTO Stock (sku,quantity) VALUES (?, ?)", [("a",1)])\ncur.close()\nd.executescript("DELETE FROM Stock; SELECT * FROM Stock;")\nd.commit()\nd.close()')
  const g=scan({[py]:pyBody,[js]:module})
  assert.deepEqual(g.problems,[])
  assert.deepEqual(g.accesses.map(a=>[a.line,a.kind,a.method]),[
    [5,'write','UPDATE'],[6,'read','SELECT'],[6,'write','DELETE'],[5,'read','SELECT'],
    [6,'write','INSERT'],[8,'read','SELECT'],[8,'write','DELETE']])
  const nested=scan({[py]:script('def inner():\n    d.execute("DELETE FROM Stock")\ninner()')})
  assert(nested.accesses.some(a=>a.kind==='write' && a.from.includes('inner')))
})

test('ambiguous datasets, escaped handles, computed SQL, missing DDL and decorated local lookalikes stay unresolved',()=>{
  const changed=repo.sources[js].replace('warehouse.db','second.db')
  const two=scan({[js]:changed,[py]:script('d.execute("DELETE FROM Stock")')})
  assert.equal(two.accesses.length,0)
  assert.equal(two.problems.filter(p=>p.message.includes('Multiple SQLite')).length,2)
  const missing=extract({[py]:script('d.execute("DELETE FROM Stock")')})
  assert(missing.problems.some(p=>p.message.includes('Missing SQLite')))
  const ambiguous=scan({'src/ledger/copy.sql':'CREATE TABLE stock (a INT);',[py]:script('d.execute("DELETE FROM Stock")')})
  assert.equal(ambiguous.accesses.length,0)
  assert(ambiguous.problems.some(p=>p.message.includes('Ambiguous SQLite')))
  const jsExtra=`import { DatabaseSync } from 'node:sqlite'
export function dangerous(filename,sql) {
  const unknown = new DatabaseSync(filename)
  const db = new DatabaseSync('warehouse.db')
  db.exec(sql)
  const stmt = db.prepare('UPDATE Stock SET quantity=1')
  return {db,stmt}
}`
  const unsafe=scan({[js]:jsExtra,[py]:script('d.execute(input())\nd.execute("SELECT 1; DELETE FROM Stock")\nreturn d')})
  for(const [file,lines] of [[js,[3,5,7]],[py,[4,5,6]]])for(const line of lines)
    assert(unsafe.problems.some(p=>p.file===file&&p.line===line),file+':'+line)
  const injected={[py]:'def run(db):\n    db.execute("DELETE FROM Stock")\n',
    [js]:'export function run(db) {db.prepare("DELETE FROM Stock").run()}'}
  const fake=scan(injected)
  assert.deepEqual(fake.accesses,[])
  assert.deepEqual(fake.problems.map(p=>p.file),[js,py])
  for(const p of fake.problems) {
    assert.match(p.message,/Unverified database client references SQLite table stock/)
    assert.equal(p.proof.kind,'framework')
    assert.equal(p.proof.origin.file,table)
  }
  const opaque=scan({[js]:'export function run(db,sql) {db.prepare(sql).run()}',
    [py]:'def run(db,sql):\n    db.execute(sql)\n'})
  assert.deepEqual(opaque.accesses,[])
  assert.deepEqual(opaque.problems.filter(p=>p.message.includes('Unbound database')).map(p=>p.file),[js,py])
  assert.deepEqual(extract(injected).problems,[])
})

test('unsupported SQL never produces a speculative write path or a silently empty batch',()=>{
  const bad=['ATTACH DATABASE "unsafe" AS external','SELECT * FROM external.Stock','DROP TABLE Stock',
    'SELECT unknown_function(1) FROM Stock','WITH Stock AS (SELECT 1) SELECT * FROM Stock',
    'SELECT 1; DELETE FROM Stock','SELECT FROM Stock','UPDATE Stock SET','-- empty','UPDATE * @','\n']
  const results=sqlStatements(bad.map(sql=>({sql,multi:false})))
  for(const [i,row] of results.entries())assert(row.problem,bad[i])
  const g=scan({'src/ledger/indirect.sql':'CREATE TABLE Child (sku TEXT REFERENCES Stock ON DELETE CASCADE);',
    'src/orders/trigger.sql':'CREATE TRIGGER changed AFTER DELETE ON Stock BEGIN UPDATE Stock SET quantity=0; END;'})
  assert(g.problems.some(p=>p.file.endsWith('indirect.sql')))
  assert(g.problems.some(p=>p.file.endsWith('trigger.sql')))
})

test('changed DDL invalidates unchanged frontend facts across language groups',()=>{
  const log=[],analyze=reviewExtractor(x=>log.push(x))
  assert.deepEqual(analyze(repo.sources),extract(repo.sources))
  const change={...repo.sources,[table]:ddl.replace('Stock','Other')}
  const head=analyze(change)
  assert.deepEqual(head,extract(change))
  assert.equal(head.accesses.length,0)
  assert.equal(head.problems.filter(p=>p.message.includes('Unresolved SQLite table')).length,2)
  assert.deepEqual(log.filter(x=>x.reused).map(x=>x.id),['ecmascript','python'])
})

test('plain transaction wrappers do not erase an attempted write, even on rollback',()=>{
  const values=['BEGIN;UPDATE Stock SET quantity=0;END TRANSACTION',
    'BEGIN DEFERRED; UPDATE Stock SET quantity=0; COMMIT',
    'BEGIN IMMEDIATE TRANSACTION; UPDATE Stock SET quantity=0; ROLLBACK',
    'BEGIN EXCLUSIVE; UPDATE Stock SET quantity=0; ROLLBACK TRANSACTION']
  for (const {uses} of sqlStatements(values.map(sql=>({sql,multi:true}))))
    assert.deepEqual(uses,[{table:'Stock',kind:'write',method:'UPDATE'}])
  for(const {problem} of sqlStatements(['SAVEPOINT a','ROLLBACK TO a','RELEASE a'].map(sql=>({sql,multi:true}))))
    assert(problem)
})

test('C API nested macros preserve repeated executions, physical positions and real caller',()=>{
  const f='src/catalog/audit.cpp'
  const g=scan({[f]:`#include <sqlite3.h>
#define WIPE(d) sqlite3_exec(d,"DELETE FROM Stock",nullptr,nullptr,nullptr)
#define TWICE(db) do{ WIPE(db); WIPE(db); }while(0)
void Review() {
    sqlite3 *db;
    sqlite3_open("warehouse.db",&db);
    TWICE(db);
    sqlite3_close(db);
}`})
  assert.deepEqual(g.problems,[])
  assert.deepEqual(g.accesses.map(a=>[a.from,a.method,a.line,a.column,a.proof.kind,a.proof.origin.line,
      a.proof.occurrence??1]),[1,2].map(i=>[f+'#Review','DELETE',7,5,'macro',3,i]))
})

test('untrusted declarations, partial buffers and escaped or recycled C API handles never claim exact execution',()=>{
  const client='src/catalog/preview.c'
  const s=`"UPDATE Stock SET quantity=0"`
  const src=body=>`#include <sqlite3.h>
void run(void) {
    sqlite3 *db=0; sqlite3_stmt *q=0;
    sqlite3_open("warehouse.db",&db);
    ${body}
    sqlite3_close(db);
}`
  for(const text of [
    `sqlite3_prepare_v2(db,${s},12,&q,0); sqlite3_step(q);`,
    `sqlite3_prepare_v2(db,${s},-1,&q,0); sqlite3_finalize(q); sqlite3_step(q);`,
    `sqlite3_prepare_v2(db,${s},-1,&q,0); sqlite3_prepare_v2(db,"SELECT * FROM Stock",-1,&q,0); sqlite3_step(q);`,
    `sqlite3 *copy=db; sqlite3 **out=&copy; *out=db; sqlite3_exec(db,${s},0,0,0);`,
    `sqlite3 *copy=db; sqlite3_close(copy); sqlite3_exec(db,${s},0,0,0);`,
    `sqlite3_open("warehouse.db",&db); sqlite3_exec(db,${s},0,0,0);`,
    `sqlite3_blob_open(db,"main","Stock","quantity",1,1,0);`
  ]) {
    const g=scan({[client]:src(text)})
    assert.deepEqual(g.accesses,[],text)
    assert(g.problems.some(p=>p.proof?.kind==='framework'),text)
  }
  const shadow=scan({'src/sqlite3.h':`static int sqlite3_exec(void *db,const char *s,void *f,void *ctx,void *msg){return 0;}`,
    [client]:`#include <sqlite3.h>
int preview(void) { return sqlite3_exec(0,${s},0,0,0); }`})
  assert.deepEqual(shadow.accesses,[])
  assert.equal(shadow.calls[0].to,'src/sqlite3.h#sqlite3_exec')
})
