import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {test} from 'node:test'
import {compile} from '../model.mjs'
import {review} from '../pr.mjs'
import {reviewExtractor} from '../facts.mjs'
import {snapshot} from '../snapshot.mjs'
import {verdict} from '../verdict.mjs'
import {sarif} from '../report.mjs'
import {repository} from './fixture.mjs'
import {fixture} from './boundary-cases.mjs'
import {cases,file,probes} from './rusqlite-cases.mjs'
import {sites,table} from './jdbc-cases.mjs'

const {dir,input,relaxation}=fixture('sqlalchemy')
const extract=reviewExtractor()
function run(text) {
  const sources={...input.sources,[file]:text}
  return compile({...input,sources},extract(sources,input.analysis,input.sourceRoots))
}
const m=run(probes)
const lines=probes.split('\n')
test('no unattributed Rust diagnostics across the mixed SQLAlchemy fixture',()=>{
  const all=cases.flatMap(c=>sites(m,c.id,file).issues)
  assert.equal(new Set(all.map(d=>d.id)).size,m.diagnostics.length)
  assert.equal(m.facts.accesses.filter(a=>a.file===file).length,cases.filter(c=>['write','read'].includes(c.expect)).length)
})

for(const c of cases)test('rusqlite '+c.id+' → '+c.expect,()=>{
  const {issues,effects,kind}=sites(m,c.id,file)
  assert.equal(kind,c.expect,JSON.stringify(issues))
  if(kind==='review') {
    assert(!effects.length)
    assert(issues.every(d=>d.status==='unknown'&&d.rule==='UNRESOLVED'&&d.proof?.detail.startsWith('rusqlite')))
    return
  }
  assert.deepEqual(issues.map(d=>d.rule),kind==='write'?['OWNER_WRITE']:[])
  if(kind==='none')return
  assert.equal(effects.length,1)
  const [a]=effects
  assert.deepEqual([a.method,a.binding,a.database],[c.operation||'SELECT',table,'warehouse.db'])
  const call=lines[a.line-1].slice(a.column-1)
  if(c.id.startsWith('macro_')||['rule','named_argument','generic_argument','generic_statement',
    'generic_ufcs','generic_chain','closure_argument'].includes(c.id)) {
    assert.equal(a.proof.kind,'macro')
    assert.match(call,/^(?:debit|params|named_params|submit|forward)!/)
    if(c.id==='macro_forward')assert.equal(a.proof.detail,'forward! → submit!')
    assert(a.proof.spelling)
  } else {
    assert.equal(a.proof.kind,'framework')
    assert.match(a.proof.detail,/^rusqlite/)
    assert(a.proof.origin.line<=a.line)
    if(['next','next_mapped','await_step','raw_step','read_next'].includes(c.id))
      assert.match(call,/^\w+\.next\(/)
    if(c.id==='for_rows')assert.match(call,/^for row in /)
    if(c.id==='indirect')assert.match(call,/^action\(/)
    if(c.id==='prepared')assert.match(call,/^stmt\.execute\(/)
  }
  if(kind==='write'){
    assert.deepEqual([issues[0].line,issues[0].column,issues[0].proof],[a.line,a.column,a.proof])
  }
})

const setup=`use rusqlite::Connection as Db;
pub fn report(command:&str) -> rusqlite::Result<()> {
    let db=Db::open("warehouse.db")?;
`
const query=s=>setup+`    db
        .prepare(${s})?
        .query_row([], |r| r.get::<_, i32>(0))?;
    Ok(())
}
`
const ok=query('"SELECT quantity FROM warehouse_stock"')
const bad=query('"UPDATE warehouse_stock SET quantity=0 RETURNING quantity"')

test('match guards inherit pattern bindings and do not shadow the receiver in the arm',()=>{
  const model=run(`${setup}    let q="SELECT quantity FROM warehouse_stock";
    match Some(command) {
        Some(q) if db.execute_batch(q).is_ok()=>(),
        _ if db.is_autocommit()=>db.execute_batch(command)?,
        _=>(),
    }
    match 1 { _ if db.execute_batch(q).is_ok()=>(), _=>() }
    match 1 { _ if db.execute_batch("UPDATE warehouse_stock SET quantity=0").is_ok()=>(), _=>() }
    Ok(())
}`)
  const {issues,effects}=sites(model,'report',file)
  assert.deepEqual(issues.map(d=>[d.rule,d.line]),[['UNRESOLVED',6],['UNRESOLVED',7],['OWNER_WRITE',11]])
  assert.deepEqual(effects.map(a=>[a.kind,a.line]),[['read',10],['write',11]])
})

test('mixed Git snapshots keep the Rust execution line, reject a rule-only bypass and verify repair',t=>{
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-rusqlite-pr-'))
  t.after(()=>fs.rmSync(scratch,{force:true,recursive:true}))
  const repo=path.join(scratch,'repo')
  const {commit}=repository(repo,dir)
  const read=body=>({[file]:body})
  const base=snapshot(repo,commit('good',read(ok)))
  const bypass=snapshot(repo,commit('bad',read(bad)))
  const restored=snapshot(repo,commit('fixed',read(ok)))
  const dynamic=snapshot(repo,commit('unknown',read(query('command'))))
  const waive=snapshot(repo,commit('relax',{...read(bad),...relaxation}))
  const good=compile(base)
  assert.equal(verdict(good).exit,0)
  assert.deepEqual(good.facts.accesses.filter(a=>a.file===file).map(a=>[a.kind,a.line]),[['read',6]])
  const pr=review(base,bypass)
  assert.equal(verdict(pr).exit,1)
  const [issue]=pr.pr.added
  assert.deepEqual([issue.rule,issue.file,issue.line,issue.column,issue.proof.origin.line],
    ['OWNER_WRITE',file,6,10,5])
  assert.equal(sarif(pr).runs[0].results[0].locations[0].physicalLocation.region.startLine,6)
  const fixed=review(bypass,restored)
  assert.equal(verdict(fixed).exit,0)
  assert.deepEqual(fixed.pr.fixed,[issue])
  const unknown=review(restored,dynamic)
  assert.equal(verdict(unknown).exit,1)
  assert.deepEqual(unknown.diagnostics.map(d=>[d.rule,d.line]),[['UNRESOLVED',6]])
  const relax=review(bypass,waive)
  assert.equal(verdict(relax).exit,1)
  assert(relax.pr.policy.requiresApproval)
  assert.deepEqual(relax.pr.policy.candidate,[])
  assert.deepEqual(relax.pr.patches,[])
  assert.deepEqual(relax.pr.retained,[issue])
})

test('escaping handles, dynamic parameters and ambiguous identities stay unbound',()=>{
  const extra=run(`use rusqlite::Connection;
fn injected(c:&rusqlite::Connection,sql:&str) { c.execute(sql, []); }
fn elude(c:&Connection) { c.execute("DELETE FROM warehouse_stock", []); }
fn leak() { let d=Connection::open("warehouse.db").unwrap();
    let mut s=d.prepare("DELETE FROM warehouse_stock").unwrap();
    sink(s.query([]).unwrap());
}
fn rebinding() { let mut d=Connection::open("warehouse.db").unwrap();
    d=Connection::open("elsewhere.db").unwrap(); d.execute("DELETE FROM warehouse_stock",[]);
}
fn other() { Connection::open("warehouse.db").unwrap().execute("DELETE FROM warehouse_stock WHERE sku=?0",["tea"]); }
fn opaque() { Connection::open("warehouse.db").unwrap().unknown(); }
`)
  for(const id of ['injected','elude','leak','rebinding','other','opaque']){
    const {kind,effects}=sites(extra,id,file)
    assert.equal(kind,'review',id)
    assert.equal(effects.length,0,id)
  }
  const mixed=run(bad.replace('warehouse.db','other.db'))
  assert(mixed.diagnostics.some(d=>d.file===file && d.message.includes('Multiple SQLite')))
  assert(!mixed.facts.accesses.some(a=>a.file===file))
})

test('same names in a project or dependency cannot create a rusqlite access',()=>{
  const foreign=run(bad.replace('use rusqlite','use customer'))
  assert(foreign.diagnostics.some(d=>d.file===file&&d.status==='unknown'))
  assert(!foreign.facts.accesses.some(a=>a.file===file))
  const shadow=run('mod rusqlite { pub struct Connection; }\n'+bad)
  assert(!shadow.facts.accesses.some(a=>a.file===file))
  const fake=run(`struct Fake;
impl Fake { fn execute(&self, p:&str) {} }
fn report() { let t=Fake; t.execute("UPDATE warehouse_stock SET quantity=0"); }
`)
  assert.deepEqual(fake.diagnostics,[])
  assert(fake.facts.calls.some(c=>c.to===file+'#Fake.execute'))
  assert(!fake.facts.accesses.some(a=>a.file===file))
})

test('a block-local type shadows the driver only in its own scope',()=>{
  const model=run(`use rusqlite::Connection as Db;
struct Fake;
fn local() { type Db=Fake; Db::open("warehouse.db").unwrap().execute_batch("UPDATE warehouse_stock SET quantity=0"); }
fn outside(sql:&str) { let c=Db::open("warehouse.db").unwrap(); c.execute_batch(sql); }
`)
  assert(!model.facts.accesses.some(a=>a.file===file))
  const {issues,kind}=sites(model,'outside',file)
  assert.equal(kind,'review')
  assert.deepEqual(issues.map(i=>i.rule),['UNRESOLVED'])
  assert.match(issues[0].proof.detail,/^rusqlite/)
})

test('a replacement can lose the database identity while stringify! stays inert',()=>{
  const model=run(`use rusqlite::Connection;
fn lost(sql:&str, mut pool:Vec<Connection>) {
    let mut d=Connection::open("warehouse.db").unwrap();
    d=pool.pop().unwrap();
    d.execute_batch(sql);
}
fn inert() {
    let mut d=Connection::open("warehouse.db").unwrap();
    let _=stringify!(d=opaque());
    d.execute_batch("SELECT quantity FROM warehouse_stock");
}
`)
  const {issues,kind,effects}=sites(model,'lost',file)
  assert.equal(kind,'review')
  assert.deepEqual(effects,[])
  assert.deepEqual(issues.map(i=>[i.rule,i.line]),[['UNRESOLVED',5]])
  assert.equal(sites(model,'inert',file).kind,'read')
})
