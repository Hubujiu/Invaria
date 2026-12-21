import {test} from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {snapshot} from '../snapshot.mjs'
import {compile} from '../model.mjs'
import {draft} from '../architecture.mjs'
import {route} from '../route.mjs'
import {root} from './fixture.mjs'
import {cases,session,imports} from './sqlalchemy-cases.mjs'
import {file as asyncFile,asyncSource,asyncCases,asyncIntro,ownerFile,ownerSource,callers} from './async-sqlalchemy-cases.mjs'
import {sites as getSites} from './jdbc-cases.mjs'
import * as aio from './aiosqlite-cases.mjs'

const sample=snapshot(path.join(root,'examples/boundaries/sqlalchemy'))
const file='src/orders/checkout.py', db='src/ledger/models.py'
const testCase=(text,others={})=>compile({...sample,sources:{...sample.sources,[file]:text,...others}})
test('direct aiosqlite distinguishes executing a coroutine from handing it off or closing it',()=>{
  const m=compile({...sample,sources:{...sample.sources,[aio.file]:aio.probes}})
  for(const c of aio.cases){
    const {issues,effects,kind}=getSites(m,c.id,aio.file)
    assert.equal(kind,c.expect,c.id)
    if(c.expect==='review')assert(issues.length && issues.every(d=>d.status==='unknown'),c.id)
    else assert.deepEqual(issues.map(d=>d.rule),c.expect==='write'?['OWNER_WRITE']:[],c.id)
    assert.equal(effects.length,Number(c.expect==='write'||c.expect==='read'),c.id)
    for(const site of effects){
      assert.equal(site.binding,db+'#Stock')
      assert.equal(site.database,'warehouse.db')
      assert.equal(site.proof.kind,'framework')
      assert.match(site.proof.detail,/^aiosqlite /)
      if(c.id==='bound_write'){
        const lines=aio.probes.split('\n')
        assert.equal(lines[site.line-1].trim(),'await job')
        assert.match(lines[site.proof.spelling.line-1],/job = alias/)
        assert.match(site.proof.detail,/Connection\.execute via alias/)
      }
      if(c.id==='delayed'){
        const lines=aio.probes.split('\n')
        assert.equal(lines[site.line-1].trim(),'await alias')
        assert.match(lines[site.proof.spelling.line-1],/job = db.execute/)
        assert.match(lines[site.proof.origin.line-1],/async with driver.connect/)
      }
    }
  }
})
test('expired, shadowed, indirect and rebound aiosqlite handles cannot prove statement execution',()=>{
  for(const text of [
    'async with io.connect("warehouse.db") as db:\n    pass\nawait db.execute(sql)',
    'async with io.connect("warehouse.db") as db:\n    db=opaque\n    await db.execute(sql)',
    'async with io.connect("warehouse.db") as db:\n    async def deferred():\n        await db.execute(sql)\n    await deferred()',
    'async with io.connect("warehouse.db") as db:\n    job=db.execute(sql)\n    print(job)\n    await job',
    'conn=io.connect("warehouse.db")\nasync with conn as db:\n    await db.execute(sql)',
    'async with io.connect("warehouse.db") as db:\n    await db.execute(query=sql)',
    'async with io.connect("warehouse.db") as db:\n    await db.execute(sql,sql=sql)',
    'async with io.connect("warehouse.db") as db:\n    await db.executemany(sql=sql)',
    'async with io.connect("warehouse.db") as db:\n    send=db.execute\nawait send(sql)',
    'async with io.connect("warehouse.db") as db:\n    job=db.execute(sql)\nawait job',
    'async with io.connect("warehouse.db") as db:\n    other=db\n    await other.close()\n    await db.execute(sql)',
    'async with io.connect("warehouse.db") as db:\n    other=db\n    job=other.execute(sql)\n    await db.close()\n    await job',
    'async with io.connect("warehouse.db") as db:\n    c=await db.cursor()\n    send=c.execute\n    await c.close()\n    await send(sql)',
    'async with io.connect("warehouse.db") as db:\n    other=db\n    return other',
    'async with io.connect("warehouse.db") as db:\n    return db.execute'
  ]){
    const m=testCase('import aiosqlite as io\nasync def request(opaque):\n    sql="UPDATE warehouse_stock SET quantity=0"\n    '+text.replaceAll('\n','\n    '))
    assert(m.diagnostics.some(d=>d.rule==='UNRESOLVED'),text)
    assert(!m.facts.accesses.some(a=>a.file===file && a.kind==='write'),text)
  }
})
test('closing an unrelated Python parameter does not invalidate a local connection',()=>{
  const m=testCase(`import aiosqlite as io
async def request():
    async with io.connect("warehouse.db") as db:
        async def shutdown(db):
            await db.close()
        await db.execute(sql="UPDATE warehouse_stock SET quantity=9")
`)
  assert.deepEqual(m.diagnostics.map(d=>d.rule),['OWNER_WRITE'])
})
test('SQLAlchemy source bindings feed the same logical draft, owner path and route',()=>{
  const m=compile(sample)
  assert.deepEqual(m.diagnostics,[])
  assert.deepEqual(draft(m.facts,m.sources).entities.Stock,JSON.parse(sample.policy).entities.stock)
  assert.deepEqual(m.facts.accesses.map(a=>[a.kind,a.method,a.line,a.column,a.database]),
    [['read','select',8,24,'warehouse.db'],['read','select',15,39,'warehouse.db'],['write','update',15,24,'warehouse.db']])
  assert.equal(m.facts.symbols.find(s=>s.id===db+'#Stock').table,'warehouse_stock')
  assert.match(route(m,'stock','Reserve'),/WRITE via Reserve → Hold src\/inventory\/api.py:15 .*SQLAlchemy/)
})
for(const c of cases)test('SQLAlchemy '+c.id+' → '+c.expect,()=>{
  const m=testCase(session(c.code))
  const accesses=m.facts.accesses.filter(a=>a.file===file)
  const writes=accesses.filter(a=>a.kind==='write')
  const info=JSON.stringify({accesses,diagnostics:m.diagnostics})
  if(c.expect==='review') {
    assert(m.diagnostics.some(d=>d.status==='unknown'),info)
    if(!c.operations.includes('UPDATE'))assert.equal(writes.length,0,info)
  } else if(c.expect==='write') {
    assert.deepEqual(m.diagnostics.map(d=>d.rule),['OWNER_WRITE'],info)
    assert.equal(writes.length,1)
    assert.equal(writes[0].binding,db+'#Stock')
    assert.equal(writes[0].database,'warehouse.db')
    assert.equal(writes[0].proof.kind,'framework')
  } else {
    assert.deepEqual(m.diagnostics,[],info)
    assert.deepEqual(accesses.map(a=>a.kind),c.expect==='read'?['read']:[],info)
  }
})
test('untrusted connection, statement, session and row hand-offs require review',()=>{
  for(const text of [
    session('return sa.update(Stock)'),
    session('return s'),
    session('return s.get(Stock,"tea")'),
    session('submit(sa.delete(Stock))'),
    session('statement=sa.update(Stock)\nstatement=sa.select(Stock)\ns.execute(statement)'),
    session('if method:\n    cmd=sa.delete(Stock)\ns.execute(cmd)'),
    session('s.execute(sa.text("UPDATE another SET x=1"))'),
    session('s.execute(sa.select(Stock).join(other))'),
    session('return Stock.__table__'),
    session('s.execute(sa.delete(Stock).cte())'),
    imports+'def f(s: Session):\n    s.execute(sa.update(Stock))',
    imports+'def f(engine):\n    with Session(engine) as s:\n        s.execute(sa.delete(Stock))',
    imports+'def f():\n    with Session(engine).begin() as tx:\n        tx.execute(sa.delete(Stock))',
    imports+'def f(Stock):\n    with Session(engine) as s:\n        s.execute(sa.delete(Stock))',
    imports+'def f():\n    c=sa.create_engine("sqlite:///other.db")\n    with c.begin() as s:\n        s.execute(sa.delete(Stock))',
    imports+'def f(row: Stock):\n    row.quantity=1',
    imports+'def f():\n    with Session(engine) as s:\n        s.execute(sa.text(input()))'
  ]){
    const m=testCase(text)
    assert(m.diagnostics.some(d=>d.status==='unknown'),text+' '+JSON.stringify(m.diagnostics))
  }
})
test('lightweight SQL clauses cannot provide their own table identity, schema or executable SQL',()=>{
  for(const query of ['sa.table("other")','sa.table("warehouse_stock",schema="attached")',
    'sa.table("warehouse_stock",sa.column("other"))',
    'sa.table("warehouse_stock",sa.column("quantity",is_literal=True))',
    'sa.table("warehouse_stock",sa.column("sku"),sa.column("sku"))']) {
    const m=testCase(session('s.execute('+query+'.delete())'))
    assert(m.diagnostics.some(d=>d.status==='unknown'),query)
    assert(!m.facts.accesses.some(a=>a.file===file && a.kind==='write'))
  }
  const effect=testCase(session('s.execute(sa.select(Stock).where(sa.func.debit(1)))'))
  assert(effect.diagnostics.some(d=>d.status==='unknown'))
})
test('one SQLAlchemy Core declaration binds ORM clients, sqlite3, node:sqlite and SQL by actual table name',()=>{
  const ledger=`import sqlalchemy as sql
engine = sql.create_engine('sqlite:///warehouse.db')
metadata = sql.MetaData()
Stock = sql.Table("warehouse_stock",metadata,
    sql.Column("sku",sql.String,primary_key=True),sql.Column("quantity",sql.Integer))
`
  const m=testCase('import sqlite3\ndef f():\n    c=sqlite3.connect("warehouse.db")\n    c.execute("DELETE FROM WAREHOUSE_STOCK")',{
    [db]:ledger,
    'src/orders/receipt.mjs':`import {DatabaseSync} from 'node:sqlite'
const db=new DatabaseSync("warehouse.db")
db.prepare('UPDATE warehouse_stock SET quantity=0').run()`,
    'src/orders/reset.sql':'UPDATE warehouse_stock SET quantity=0;',
    'src/inventory/api.py':`from ledger.models import Stock, engine
def Reserve(sku,qty):
    stmt=Stock.update().where(Stock.c.sku==sku).values(quantity=Stock.c.quantity-qty)
    with engine.begin() as c:
        return c.execute(stmt).rowcount
`,
    'src/catalog/lookup.py':`import sqlalchemy as sa
from ledger.models import Stock, engine
def Available(sku):
    with engine.connect() as db:
        return db.scalar(sa.select(Stock.c.quantity).where(Stock.c.sku==sku))
`
  })
  assert.deepEqual(m.diagnostics.map(d=>[d.file,d.rule]),[file,'src/orders/receipt.mjs','src/orders/reset.sql'].map(f=>[f,'OWNER_WRITE']))
  assert(m.entities[0].paths[0])
  assert.equal(m.facts.accesses.filter(a=>a.binding===db+'#Stock').length,6)
})
test('a second ORM mapping, DDL collision, nonliteral table and fake package cannot claim authority',()=>{
  for(const other of [
    {'src/orders/other.py':`import sqlalchemy as sa
m=sa.MetaData()
Other=sa.Table("WAREHOUSE_STOCK",m,sa.Column("quantity",sa.Integer))`},
    {'src/ledger/schema.sql':'CREATE TABLE warehouse_stock (quantity INTEGER);'},
    {[db]:sample.sources[db].replace('"warehouse_stock"','input()')},
    {[db]:sample.sources[db].replace('primary_key=True','primary_key=False')},
    {'src/sqlalchemy.py':'def update(x): pass'}
  ])assert(testCase(sample.sources[file],other).diagnostics.some(d=>d.status==='unknown'))
})

test('async handles record writes at await, preserve delayed creation evidence and distinguish synchronous add',()=>{
  const m=testCase(asyncSource)
  let count=0
  for(const c of asyncCases) {
    const {effects,issues,kind}=getSites(m,c.id,asyncFile)
    assert.equal(kind,c.expect,c.id)
    count+=issues.length
    if(kind==='review'){
      assert(issues.every(d=>d.status==='unknown'),c.id)
      assert(!effects.some(a=>a.kind==='write'),c.id)
    } else {
      assert.deepEqual(issues.map(d=>d.rule),c.expect==='write'?['OWNER_WRITE']:[],c.id)
      for(const a of effects) {
        assert.equal(a.database,'warehouse.db')
        assert(a.binding.endsWith('#Stock'))
      }
    }
  }
  assert.equal(m.diagnostics.length,count)
  const find=id=>getSites(m,'probe_'+id,asyncFile).effects.find(a=>a.kind==='write')
  for(const id of ['debit','stored','alias','returned','wrapped','driver','connection','reflected']){
    const site=find(id)
    assert.match(site.proof.detail,/await /)
    const line=asyncSource.split('\n')[site.line-1]
    assert.match(line.slice(site.column-1),/^await /)
    assert.equal(site.line-site.proof.origin.line,{stored:1,alias:2}[id]??0,id)
  }
  const lines=asyncSource.split('\n')
  for(const id of ['bridge','bridge_later','bridge_driver','bridge_insert','bridge_query','bridge_reflected']){
    const site=find(id),{origin,spelling}=site.proof
    assert.match(site.proof.detail,/await run_sync/)
    assert.match(lines[site.line-1].slice(site.column-1),/^await /)
    assert.match(lines[origin.line-1].slice(origin.column-1),/^(s|c)\.run_sync|getattr\(s,/)
    assert.match(lines[spelling.line-1].slice(spelling.column-1),/^(execute|add|exec_driver_sql|update)\(/)
    assert.equal(site.line-origin.line,id==='bridge_later'?2:0,id)
  }
  assert(!find('add').proof.origin)
  assert.match(find('add').proof.detail,/Session.add/)
})

test('run_sync anchors a consumed result chain at await and leaves closed jobs unexecuted',()=>{
  const text=asyncIntro+`
async def delayed():
    async with AsyncSession(pool) as s:
        update=sa.update(Stock).values(quantity=5).returning(Stock.quantity)
        active=s.run_sync(lambda sync: sync.execute(update).scalar_one())
        closed=s.run_sync(lambda sync: sync.execute(update).scalar_one())
        closed.close()
        await active
        await s.commit()
`
  const m=testCase(text)
  assert.deepEqual(m.diagnostics.map(d=>d.rule),['OWNER_WRITE'])
  const [site]=m.facts.accesses.filter(a=>a.file===asyncFile&&a.kind==='write')
  const line=point=>text.split('\n')[point.line-1].slice(point.column-1)
  assert.equal(line(site),'await active')
  assert.match(line(site.proof.origin),/^s\.run_sync/)
  assert.match(line(site.proof.spelling),/^execute\(update\)/)
})

test('untrusted async handles, hidden execution, reused coroutines and wrong adapters cannot authorize a write',()=>{
  const query='s.execute(sa.update(Stock).values(quantity=1))'
  const ctx='async with AsyncSession(pool) as s:'
  function scan(body,header=asyncIntro,manager=ctx,files={}){
    return testCase(header+`\nasync def run(client):
    ${manager}
        ${body.replaceAll('\n','\n        ')}
`,files)
  }
  for(const body of [`return ${query}`,`job=${query}\njob.close()\nawait job`,
    'await s.execute(client)','await s.run_sync(client)',
    'await s.run_sync(lambda db: db.execute(client))',
    'await s.run_sync(lambda db: db.execute(sa.update(Stock)), client)',
    'await s.run_sync(lambda db: db.execute(sa.update(Stock)) if client else db.commit())',
    'await s.run_sync(lambda db: db.unknown(sa.update(Stock)))',
    'await s.run_sync(lambda db: db.execute(sa.update(Stock)) or client())',
    'job=s.run_sync(lambda db: db.execute(sa.update(Stock)))\njob.close()\nawait job',
    'job=s.run_sync(lambda db: db.execute(sa.update(Stock)))\nreturn job',
    'await s.query(Stock).delete()','await s.bulk_save_objects([])']) {
    const m=scan(body)
    assert(m.diagnostics.some(d=>d.status==='unknown'),body)
    assert(!m.facts.accesses.some(a=>a.file===asyncFile && a.kind==='write'),body)
  }
  for(const m of [
    scan('await '+query,asyncIntro.replace('sqlite+aiosqlite:','sqlite:')),
    scan('await '+query,asyncIntro.replace('warehouse.db','second.db')),
    scan('await '+query,asyncIntro,'with AsyncSession(pool) as s:'),
    scan('await '+query,asyncIntro,ctx,{'src/ledger/aiosqlite.py':'def connect(): return False\n','src/aiosqlite.py':'def connect(): return False\n'})
  ])assert(m.diagnostics.some(d=>d.status==='unknown'),JSON.stringify(m.diagnostics))
})
test('discarded async execute without a scheduler has no DML effect',()=>{
  const m=testCase(asyncIntro+`
async def example():
    async with AsyncSession(pool) as s:
        s.execute(sa.update(Stock).values(quantity=1))
        await s.commit()
`)
  assert.deepEqual(m.diagnostics,[])
  assert(!m.facts.accesses.some(a=>a.file===asyncFile))
})

test('deferred owner calls preserve reflection and distinguish consumption, cancellation and escape',()=>{
  for(const c of callers){
    const m=testCase(c.code,{[ownerFile]:ownerSource})
    const calls=m.facts.calls.filter(call=>call.file===file)
    assert.equal(calls.length,Number(c.expect==='pass'||c.expect==='private'),c.id)
    assert.deepEqual(m.diagnostics.map(d=>d.rule),({review:['UNCERTAIN'],private:['PRIVATE_ENTRY']})[c.expect]??[],c.id)
    assert(m.entities[0].paths[0])
    assert.match(route(m,'stock','Reserve'),/WRITE via Reserve → Hold /)
    if(c.id==='stored')assert.deepEqual([calls[0].line,calls[0].proof.origin.line],[5,3])
    if(c.id==='reflection')assert.equal(calls[0].proof.kind,'reflection')
    if(c.expect==='review'){
      const last=m.diagnostics[0].trace.at(-1)
      assert.equal(last.binding,db+'#Stock')
      assert(m.facts.accesses.some(a=>a.file===last.file && a.line===last.line && a.kind==='write'))
    }
  }
})

test('a discarded coroutine cannot establish a path from a public entry to a private writer',()=>{
  for(const [body,status] of [['Hold()', 'none'], ['Hold().close()', 'none'],
    ['job=Hold()\n    await job','pass'],['job=Hold()\n    await job\n    await job','review'],
    ['job=Hold()\n    if job: await job','review'],['return Hold()', 'review']]){
    const m=testCase(callers[0].code,{[ownerFile]:ownerSource.replace('return await Hold()',body)})
    assert.equal(!!m.entities[0].paths[0],status==='pass',body)
    assert.deepEqual(m.diagnostics.map(d=>d.rule),status==='review'?['UNCERTAIN']:[],body)
  }
})

test('a generator starts on iteration, never at construction',()=>{
  const s=snapshot(path.join(root,'examples/polyglot/python'))
  for(const [tag,start,expected] of [
    ['','Hold()','none'],['','for item in Hold(): pass','pass'],['','return Hold()','review'],
    ['async ','Hold()','none'],['async ','async for item in Hold(): pass','pass'],
    ['async ','await Hold()','review']
  ]){
    const m=compile({...s,sources:{...s.sources,[file]:'',[ownerFile]:`from ledger.data import Stock
${tag}def Reserve():
    ${start}
${tag}def Hold():
    Stock['tea']=0
    yield True
`}})
    assert.equal(!!m.entities[0].paths[0],expected==='pass',start)
    assert.deepEqual(m.diagnostics.map(d=>d.rule),expected==='review'?['UNCERTAIN']:[],start)
  }
})
