import {test} from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {snapshot} from '../snapshot.mjs'
import {compile} from '../model.mjs'
import {root} from './fixture.mjs'
import {cases,clientFile,specimen} from './kysely-cases.mjs'

const sample=snapshot(path.join(root,'examples/boundaries/sqlalchemy'))
const source=sample.sources[clientFile]
const run=(text,extra={})=>compile({...sample,...extra,sources:{...sample.sources,[clientFile]:text}})
for(const c of cases)test('Kysely '+c.id+' → '+c.expect,()=>{
  const m=run(source+specimen(c))
  const d=m.diagnostics
  const uses=m.facts.accesses.filter(a=>a.from===clientFile+'#'+c.id)
  if(c.expect==='review') {
    assert(d.some(x=>x.status==='unknown'),JSON.stringify(d))
    assert(!uses.length)
  } else if(c.expect==='write') {
    assert.deepEqual(d.map(x=>x.rule),['OWNER_WRITE'],JSON.stringify(d))
    assert.equal(uses.length,1)
    const [a]=uses
    assert.equal(a.method,c.op.toLowerCase())
    assert.equal(a.proof.kind,'framework')
    assert.equal(a.database,'warehouse.db')
    assert.equal(a.binding,'src/ledger/models.py#Stock')
    assert.equal(a.line,d[0].line)
    assert.match(m.sources[a.file].split('\n')[a.line-1].slice(a.column-1),/^execute/)
    assert(a.proof.origin.line<=a.line)
  } else {
    assert.deepEqual(d,[])
    assert.deepEqual(uses.map(a=>a.kind),c.expect==='read'?['read']:[])
  }
})
test('each use of a compiled query needs a real executor and is classified at the terminal only',()=>{
  const m=run(source+specimen({id:'twice',body:`const q=db.deleteFrom('warehouse_stock').compile()
  await db.executeQuery(q)
  await db.executeQuery(q)`}))
  assert.deepEqual(m.diagnostics.map(d=>d.rule),['OWNER_WRITE','OWNER_WRITE'])
  assert.equal(m.diagnostics[1].line,m.diagnostics[0].line+1)
  for(const body of [
    "return db.deleteFrom('warehouse_stock').compile()",
    "const q=db.deleteFrom('warehouse_stock').compile(); await (q as any).execute()",
    "await db.executeQuery({} as any)",
    "const q=db.deleteFrom('warehouse_stock').compile(); await (db as any).executeQuery?.(q)"
  ])assert(run(source+specimen({id:'escape',body})).diagnostics.some(d=>d.status==='unknown'),body)
})
test('named aliases and a real, local DatabaseSync can construct a Kysely connection',()=>{
  const m=run(source.replace('const db =','const handle=new DatabaseSync("warehouse.db")\nconst db =')
    .replace("new DatabaseSync('warehouse.db')",'handle')
    .replace('{ Kysely }','{ Kysely as Sql }').replace('new Kysely','new Sql')
    .replace('{ SqliteDialect }','{ SqliteDialect as Native }').replace('new SqliteDialect','new Native'))
  assert.deepEqual(m.diagnostics,[])
  assert.equal(m.facts.accesses.find(a=>a.file===clientFile).method,'select')
})
test('untrusted dialects, plugins, ambiguous connections and escaped builders cannot become trusted table effects',()=>{
  for(const text of [
    source.replace('warehouse.db','archive.db'),
    source.replace('database: new DatabaseSync','extra: true, database: new DatabaseSync'),
    source.replace("new DatabaseSync('warehouse.db')",'{}'),
    source.replace('dialect:', 'plugins: [], dialect:'),
    source.replace("'warehouse_stock'","'other'"),
    source.replace("select('quantity')","select(()=>'quantity')"),
    source.replace('const db =','export const db ='),
    source+'\nexport {db}',
    source+'\nfunction borrow(){return db}',
    source+'\nfunction use(db:any) { db.deleteFrom("warehouse_stock").execute() }',
    source+'\nconst method=db.updateTable',
    source+'\nconst q=db.deleteFrom("warehouse_stock"); export {q}',
    source+'\nconst hidden=db.deleteFrom("warehouse_stock"); const other = {hidden}'
  ])assert(run(text).diagnostics.some(d=>d.status==='unknown'),text)
})
