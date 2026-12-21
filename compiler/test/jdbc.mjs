import {test} from 'node:test'
import assert from 'node:assert/strict'
import {compile} from '../model.mjs'
import {fixture} from './boundary-cases.mjs'
import {cases,file,probes,sites,table} from './jdbc-cases.mjs'
import * as go from './gosql-cases.mjs'
import {nativeSources,nativeSQL} from './native-sql-cases.mjs'

const {input,file:report,unknown}=fixture('jdbc')
const scan=sources=>compile({...input,sources:{...input.sources,...sources}})
const model=scan({[file]:probes,[go.file]:go.probes,...nativeSources})

test('JDBC, database/sql, Kysely and native clients share the table declared in SQLAlchemy',()=>{
  const probes=new Set([file,go.file,...Object.keys(nativeSources)])
  assert(model.diagnostics.every(d=>probes.has(d.file)))
  const uses=model.facts.accesses.filter(a=>!probes.has(a.file))
  assert.deepEqual(uses.map(a=>[a.file,a.kind,a.line,a.proof.origin.line]),[
    [report,'read',11,9],
    ['src/catalog/audit.go','read',18,11],
    ['src/catalog/view.ts','read',16,15],
    ['src/inventory/Api.java','write',21,17]
  ])
  assert(uses.every(a=>a.binding===table && a.database==='warehouse.db'))
  assert(model.facts.calls.some(c=>c.proof?.kind==='reflection' && c.proof.detail==='inventory.Api.Reserve'))
})

for(const suite of [{driver:'JDBC',cases,file,probes},{driver:'database/sql',...go},
  ...nativeSQL.map(s=>({driver:'SQLite C API',...s}))])
for(const c of suite.cases)test(suite.driver+' '+c.id+' → '+c.expect,()=>{
  const {effects,issues,kind}=sites(model,c.id,suite.file)
  assert.equal(kind,c.expect,JSON.stringify(issues))
  if(kind==='review') {
    assert.equal(effects.length,0)
    assert(issues.every(d=>d.status==='unknown' && d.rule==='UNRESOLVED'))
    assert(issues.some(d=>d.proof?.detail.startsWith(suite.driver)))
    return
  }
  assert.deepEqual(issues.map(d=>d.rule),kind==='write'?['OWNER_WRITE']:[])
  if(kind==='none')return
  assert.equal(effects.length,1)
  const [a]=effects
  assert.equal(a.method,c.operation||'SELECT')
  assert.equal(a.binding,table)
  assert.equal(a.database,'warehouse.db')
  assert.equal(a.proof.kind,c.base==='macro'?'macro':'framework')
  assert(a.proof.origin.line<=a.line)
  const terminal=suite.probes.split('\n')[a.line-1].slice(a.column-1)
  if(suite.ext) {
    assert.match(terminal,/^(?:sqlite3_(?:step|exec)|WRITE_STOCK)\(/)
    if(terminal.startsWith('sqlite3_step')) {
      const {line,column}=a.proof.origin
      assert.match(suite.probes.split('\n')[line-1].slice(column-1),/^sqlite3_prepare/)
    }
  } else if (['Indirect','MethodAlias','PreparedMethod','InterfaceMethod'].includes(c.id)) {
    assert.match(terminal,/^(?:invoke|action)\(/)
    assert.match(a.proof.detail,/database\/sql/)
  } else if (c.id==='indirect') {
    assert.match(terminal,/^fn\.call\(\)/)
    assert.match(a.proof.detail,/method reference/)
  } else {
    assert.match(terminal,/^[^;]+\.(?:execute|Exec|Query)/)
    if(terminal.startsWith('s.executeBatch(') || terminal.startsWith('p.executeBatch(') || terminal.startsWith('alias.executeBatch(')) {
      const {line,column}=a.proof.origin
      assert.match(suite.probes.split('\n')[line-1].slice(column-1),/^[sp]\.addBatch\(/)
    }
  }
  if(kind==='write'){
    assert.equal(issues[0].line,a.line)
    assert.equal(issues[0].column,a.column)
    assert.deepEqual(issues[0].proof,a.proof)
  }
})

test('ambiguity stays local and carries evidence, unrelated Java classes with the same method names stay clear',()=>{
  const extra=`package catalog;
import java.sql.*;
public final class Probes {
    static void executeUpdate(String sql) {}
    static void imitation() { executeUpdate("UPDATE warehouse_stock SET quantity=0"); }
    static Statement share(Connection db) throws Exception { return db.createStatement(); }
    static void escape() throws Exception {
        try(var db=DriverManager.getConnection("jdbc:sqlite:warehouse.db")) {
            share(db).execute("SELECT 1");
        }
    }
    static void foreign() throws Exception {
        DriverManager.getConnection("jdbc:custom:warehouse.db").createStatement().execute("SELECT 1");
    }
    static void undeclared() throws Exception {
        DriverManager.getConnection("jdbc:sqlite:warehouse.db").createStatement().execute("DELETE FROM missing");
    }
    static void vendor(Statement s) throws Exception { s.unwrap(Object.class); }
    static void row(ResultSet r) throws Exception { r.deleteRow(); }
    static void multi() throws Exception {
        DriverManager.getConnection("jdbc:sqlite:warehouse.db").createStatement()
            .execute("SELECT 1; UPDATE warehouse_stock SET quantity=0");
    }
    static void unknownHandle(javax.sql.DataSource pool) throws Exception {
        pool.getConnection().prepareStatement("DELETE FROM warehouse_stock").executeUpdate();
    }
}`
  const m=scan({[file]:extra,[report]:unknown})
  const at=m.diagnostics.filter(d=>d.file===report)
  assert.deepEqual(at.map(d=>[d.status,d.line,d.proof?.origin?.line]),[['unknown',12,10]])
  assert.equal(sites(m,'imitation').kind,'none')
  for(const id of ['escape','share','foreign','undeclared','vendor','row','multi','unknownHandle']){
    const {kind,issues,effects}=sites(m,id)
    assert.equal(kind,'review',id+JSON.stringify(issues))
    assert.equal(effects.length,0,id)
    assert(issues.some(d=>d.rule==='UNRESOLVED'&&d.proof?.kind==='framework'),id)
  }
})

test('JDBC queries do not merge unrelated database files by table name',()=>{
  const m=scan({[report]:input.sources[report].replace('warehouse.db','archive.db')})
  assert(m.diagnostics.some(d=>d.file===report && d.status==='unknown' && d.message.includes('Multiple SQLite')))
  assert(!m.facts.accesses.some(a=>a.file===report))
})
