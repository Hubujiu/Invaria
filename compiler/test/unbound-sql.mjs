import assert from 'node:assert/strict'
import test from 'node:test'
import {compile} from '../model.mjs'
import {fixture} from './boundary-cases.mjs'
import {injected,extraClients,syntacticClients} from './opaque-clients.mjs'
import * as tags from './tag-cases.mjs'
import * as builders from './builder-cases.mjs'
import {sites,table} from './jdbc-cases.mjs'

const {input}=fixture('jdbc')
const scan=sources=>compile({...input,sources:{...input.sources,...sources}})
const catalog=entries=>Object.fromEntries(Object.entries(entries).map(([name,source])=>['src/catalog/'+name,source]))
const tagged=source=>{
  const {input}=fixture('sqlalchemy')
  return compile({...input,sources:{...input.sources,[tags.file]:source}})
}
test('SQLite tags require store identity, bound slots and a real execution point',()=>{
  const m=tagged(tags.probes)
  for(const c of tags.cases){
    const {kind,issues,effects}=sites(m,c.id,tags.file)
    assert.equal(kind,c.expect,c.id)
    if(c.expect==='write'||c.expect==='read'){
      assert.equal(effects.length,1,c.id)
      const [a]=effects
      assert.equal(a.binding,table,c.id)
      if(c.id==='localQuery')assert.equal(a.resolution,'sqlite')
      else assert.match(a.proof.detail,/^node:sqlite SQLTagStore\./)
      if(c.id==='multiple')assert.equal(a.column,tags.probes.split('\n')[a.line-1].indexOf('it.next')+1)
      if(c.id==='computed')assert.match(a.proof.detail,/all \| run/)
      if(c.id==='late')assert.equal(tags.probes.split('\n')[a.line-1].trim(),'it.next()')
      assert.deepEqual(issues.map(d=>d.rule),c.expect==='write'?['OWNER_WRITE']:[],c.id)
    }else{
      assert(!effects.length,c.id)
      assert(issues.every(d=>d.status==='unknown'),c.id)
      if(['external','query','callback','sql','alias'].includes(c.id)){
        assert.equal(issues.length,1,c.id)
        assert.equal(issues[0].proof.origin.file,'src/ledger/models.py',c.id)
      }
    }
  }
})
test('unresolved tag substitutions, escaped iterators and SQL in quotes cannot authorize a write',()=>{
  const m=tagged([
    "import {DatabaseSync} from 'node:sqlite'",
    'export function update(k:string,n:number,client:any) {',
    "  const db=new DatabaseSync('warehouse.db')",
    '  const sql=db.createTagStore()',
    "  sql.run`UPDATE warehouse_stock SET quantity='${n}'`",
    '  sql.run`UPDATE warehouse_stock SET quantity=1 --${n}`',
    '  sql.run`UPDATE ${k} SET quantity=0`',
    '  client.$executeRaw`DELETE FROM ${k}`',
    '  client.$queryRaw`${k}`',
    '  const it=sql.iterate`DELETE FROM warehouse_stock RETURNING sku`',
    '  return () => it.next()',
    '}'
  ].join('\n'))
  const issues=m.diagnostics.filter(d=>d.file===tags.file)
  assert.deepEqual(issues.map(d=>d.line),[5,6,7,8,9,10])
  assert(issues.every(d=>d.status==='unknown'))
  assert(!m.facts.accesses.some(a=>a.file===tags.file))
})
test('tagged log messages, local implementations and unrelated SQL are not evidence about stock',()=>{
  const m=tagged([
    'function sql(parts:TemplateStringsArray){return parts.join("")}',
    'export function example(a:any){',
    '  a.info`DELETE FROM warehouse_stock`',
    '  sql`UPDATE warehouse_stock SET quantity=0`',
    '  a.$executeRaw`UPDATE archive SET quantity=0`',
    '  a.$queryRaw`SELECT 1 /* DELETE FROM warehouse_stock */`',
    '  a.sql`WITH warehouse_stock AS (SELECT 1) SELECT * FROM warehouse_stock`',
    '}'
  ].join('\n'))
  assert.deepEqual(m.diagnostics,[])
})
const probes={...injected,...syntacticClients,...catalog({
  'facade.ts':"declare const db:any; export function wipe(){db.table('warehouse_stock').where({sku:'tea'}).del()}",
  'callback.ts':"export function send(exec:(s:string)=>void){exec('UPDATE warehouse_stock SET quantity=0')}",
  'brackets.ts':"export function apply(client:any){const stmt='DELETE FROM warehouse_stock';client['ex'+'ec'](stmt)}",
  'archive.py':"def archive(client):\n    client.raw('/* daily */ DELETE FROM main.WAREHOUSE_STOCK')\n"
})}

test('unbound clients in ten languages report actual table evidence without inventing writes or calls',()=>{
  const m=scan(probes)
  for(const file of Object.keys(probes)) {
    const issues=m.diagnostics.filter(d=>d.file===file)
    assert.equal(issues.length,1,file+JSON.stringify(issues))
    const [d]=issues
    assert.equal(d.status,'unknown')
    assert.equal(d.rule,'UNRESOLVED')
    assert.equal(d.proof?.kind,'framework')
    assert.match(d.message,/Unverified database client references SQLite table warehouse_stock/)
    assert.equal(d.proof.origin.file,'src/ledger/models.py')
    assert.equal(d.proof.origin.line,7)
    assert(!m.facts.accesses.some(a=>a.file===file),file)
    assert(!m.facts.calls.some(c=>c.file===file),file)
  }
  assert.equal(m.diagnostics.length,Object.keys(probes).length,JSON.stringify(m.diagnostics.filter(d=>!probes[d.file])))
  assert(m.entities[0].paths[0])
})

test('comments, logging, scalar values, opaque SQL against another relation and similar names are not table evidence',()=>{
  const extras=catalog({
    'audit.ts':`export function copy(client:any) {
      client.info('DELETE FROM warehouse_stock')
      client.raw("SELECT 'warehouse_stock' AS label")
      client.raw("WITH warehouse_stock AS (SELECT 1) SELECT * FROM warehouse_stock")
      client.raw("WITH warehouse_stock AS (SELECT 1) SELECT * FROM warehouse_stock AS local")
      client.raw('UPDATE warehouse_stock_old SET quantity=0')
      client.raw('SELECT 1 /* DELETE FROM warehouse_stock */')
      client.table('warehouse_stock_archive').delete()
    }
    function raw(_sql:string) {return 'text'}
    export const example=raw('DELETE FROM warehouse_stock')
    `,
    'events.py':`def audit(client):
    client.raw("SELECT 'warehouse_stock' FROM archive")
    client.table('archive').delete()
    # client.raw("DROP TABLE warehouse_stock")
    print('DELETE FROM warehouse_stock')
`,
    'noop.rb':"def audit(db)\n db.execute('DELETE FROM warehouse_stock_archive')\nend\n",
    'noop.php':"<?php function log_it() { Logger::info('DELETE FROM warehouse_stock'); }"
  })
  assert.deepEqual(scan(extras).diagnostics,[])
})

test('unmodeled packages are not trusted clients and cannot create a fake write path',()=>{
  const extra=catalog({
    'client.ts':"import {PrismaClient} from '@prisma/client';const db=new PrismaClient();db.stock.deleteMany({})",
    'client.js':"const db=require('knex')({});db('warehouse_stock').del()",
    'client.py':"from peewee import SqliteDatabase\ndb=SqliteDatabase('warehouse.db')\ndb.execute_sql('DELETE FROM warehouse_stock')\n",
    'async_client.py':"import tortoise\n",
    'Service.java':'package catalog;import org.hibernate.Session;class Service {void update(Session s){s.createMutationQuery("DELETE FROM warehouse_stock").executeUpdate();}}',
    'orm.go':'package catalog\nimport "gorm.io/gorm"\nfunc update(d *gorm.DB){d.Exec("DELETE FROM warehouse_stock")}'
  })
  const m=scan(extra)
  for(const file of Object.keys(extra)) {
    assert(m.diagnostics.some(d=>d.file===file&&d.status==='unknown'),file+JSON.stringify(m.diagnostics))
    assert(!m.facts.accesses.some(a=>a.file===file),file)
  }
})

test('all sixteen languages can surface opaque access to the same table without asserting execution',()=>{
  const extras={...extraClients,...probes}
  const m=scan(extras)
  assert.equal(new Set(Object.keys(extras).map(f=>f.split('.').at(-1))).size,16)
  for(const f of Object.keys(extras)){
    const findings=m.diagnostics.filter(d=>d.file===f)
    const hints=findings.filter(d=>d.proof?.kind==='framework')
    assert.equal(hints.length,1,f+JSON.stringify(findings))
    assert.equal(hints[0].proof.origin.file,'src/ledger/models.py')
    assert(findings.every(d=>d.status==='unknown'),f)
    assert(!m.facts.accesses.some(a=>a.file===f),f)
    assert(!m.facts.calls.some(c=>c.file===f),f)
  }
})

test('unbound string and member aliases preserve real evidence across concatenation and interpolation',()=>{
  const m=scan(catalog({
    'alias.py':`def relay(client):
    table='warehouse_' + 'stock'
    text=f'BEGIN; UPDATE {table} SET quantity=0; ROLLBACK;'
    send=getattr(client,"ra"+"w")
    send(text)
def invoke(cb):
    cb("DELETE FROM warehouse_stock")
def reassigned(client):
    table='warehouse_stock'
    table='other'
    client.raw(f'DELETE FROM {table}')
`,
    'alias.ts':"export function relay(client:any){const table='warehouse_stock';client.raw(`DELETE FROM ${table}`)}"
  }))
  assert.deepEqual(m.diagnostics.map(d=>[d.file,d.line,d.proof?.origin.line]),
    [['src/catalog/alias.py',5,7],['src/catalog/alias.py',7,7],['src/catalog/alias.py',11,undefined],
     ['src/catalog/alias.ts',1,7]])
  assert.match(m.diagnostics[2].message,/Dynamic SQL/)
  assert.equal(m.diagnostics[0].proof.spelling.line,4)
})

test('CTE sources, quoted relations and partial interpolation retain distinct amounts of evidence',()=>{
  const src=catalog({
    'scoped.py':`def test(db, sku):
    db.raw("WITH warehouse_stock AS (SELECT * FROM main.warehouse_stock) SELECT * FROM warehouse_stock")
    db.table('main."warehouse_stock" AS w')
    db.raw(f"UPDATE warehouse_stock SET quantity={sku}")
    db.raw("BEGIN;" + sku)
    db.table("warehouse_"+sku)
    db.info(f"DELETE FROM warehouse_stock WHERE sku={sku}")
    db.table("sales_"+sku)
    db.raw('DELETE FROM archive.warehouse_stock')
`,
    'scoped.ts':[
      'export function relay(db:any, sku:string){',
      "  const cmd=`DELETE FROM warehouse_stock WHERE sku=${sku}`",
      '  db.raw(cmd)',
      "  db.table('warehouse_'+sku)",
      "  db.table('[warehouse_stock]')",
      "  db.raw('BEGIN;'+sku)",
      "  db.info(`DELETE FROM warehouse_stock WHERE sku=${sku}`)",
      "  db.table('sales_'+sku)",
      '}'
    ].join('\n')
  })
  const m=scan(src)
  assert.deepEqual(m.diagnostics.map(d=>[d.line,!!d.proof?.origin]),[
    [2,true],[3,true],[4,false],[5,false],[6,false],[9,false],
    [3,false],[4,false],[5,true],[6,false]
  ])
  assert(m.diagnostics.every(d=>d.status==='unknown'))
  assert(!m.facts.accesses.some(a=>Object.hasOwn(src,a.file)))
})

test('unverified builders and forwarded raw calls link only the evidence the caller supplied',()=>{
  const {file,cases,probes}=builders
  const {input}=fixture('sqlalchemy')
  const m=compile({...input,sources:{...input.sources,[file]:probes}})
  for(const {id,expect} of cases){
    const {issues,effects,kind}=sites(m,id,file)
    assert.equal(kind,expect,id)
    assert(!effects.length,id)
    assert.equal(issues.length,expect==='review'?1:0,id)
    for(const d of issues){
      assert.equal(d.rule,'UNRESOLVED',id)
      assert.equal(d.status,'unknown',id)
      if(['mutated','escaped','spread','dynamic','fromParam','dynamicRaw','dynamicTable','tableMethod',
          'dynamicUpdate','chooseName','dynamicApply','mutableBound'].includes(id)){
        assert(!d.proof?.origin,id)
      }else{
        assert.equal(d.proof?.origin.file,'src/ledger/models.py',id)
        assert.equal(d.proof?.origin.line,12,id)
      }
      if(id==='steps'){
        const lines=probes.split('\n')
        assert.match(lines[d.line-1],/target.decrement/)
        assert.match(lines[d.proof.spelling.line-1],/stock=db\(table\)/)
      }
      if(id==='boundStatement')assert.equal(d.proof.spelling.line,d.line-1)
      if(id==='rawLocal')assert.equal(d.proof.spelling.line,d.line+1)
      if(['dynamicSelector','dynamicHandle','runtimeRead'].includes(id))
        assert.equal(d.proof.detail,'Unbound builder.dynamic · warehouse_stock',id)
      if(['passTable','mutable','dynamicHandle','unknownArgs','unknownList'].includes(id))
        assert.equal(d.proof.spelling.line,d.line-1,id)
      if(id==='passBoth')assert.equal(d.proof.spelling.line,d.line-2)
    }
  }
  assert.equal(m.diagnostics.length,cases.filter(c=>c.expect==='review').length)
})

test('a local data API, built-in Map, logging and a table label alone are not query evidence',()=>{
  const m=tagged(`
function local(name:string){
  return {update(value:any){return value}}
}
export function ordinary(db:any, sink:any, table:string) {
  local('warehouse_stock').update({quantity:1})
  const x={warehouse_stock:{update(arg:any){return arg}},raw(s:string){return s}}
  x.warehouse_stock.update({where:{},data:{}})
  Reflect.apply(x.raw,x,['DELETE FROM warehouse_stock'])
  const map=new Map<string,number>()
  map.set('warehouse_stock',1)
  map.delete('warehouse_stock')
  db.update('warehouse_stock')
  db('warehouse_stock')
  sink.warehouse_stock.update(3)
  sink.info.apply(sink,['DELETE FROM warehouse_stock'])
  sink.info.call(sink,'DELETE FROM warehouse_stock')
  Reflect.apply(sink.info,sink,[table])
  db('warehouse_stock_old').del()
  db.archive.update({where:{},data:{}})
  db.warehouse_stock_old.deleteMany()
  db.selectFrom('archive')
}
`)
  assert.deepEqual(m.diagnostics,[])
})

test('unknown Kysely handles and dynamic query slots stay blocked without a table assertion',()=>{
  const m=tagged(`import {Kysely} from 'kysely'
export function clear(typed:Kysely<unknown>,db:any,t:string){
  typed.deleteFrom('warehouse_stock').execute()
  db.deleteFrom(t).execute()
  db.updateTable(t).set({quantity:9}).execute()
  db.replaceInto(t)
  db['insert'+'Into'](t)
  db.batchInsert(t,[{quantity:0}])
  db.rawQuery(t)
}
`)
  assert.deepEqual(m.diagnostics.map(d=>d.line),[3,4,5,6,7,8,9])
  assert(m.diagnostics.every(d=>d.status==='unknown' && !d.proof?.origin))
  assert(!m.facts.accesses.some(a=>a.file===tags.file))
})

test('SDK types do not execute, authorize an injected receiver or hide an actual escape',()=>{
  const annotated=tagged(`import type {Kysely as Sql} from 'kysely'
import {DatabaseSync as Db} from 'node:sqlite'
type Ports={db: Db, sql: Sql<unknown>}
type Constructor=typeof Db
export function visit(ports:Ports,sql:string,unknown:any) {
  const conn=ports.db
  conn.exec(sql)
  conn.prepare(sql).run()
  const invoke=ports.sql.executeQuery
  ;(unknown as Db).exec(sql)
  ;(ports.db as any).exec(sql)
  return [invoke,ports.sql['deleteFrom']]
}
export const open=Db
`)
  assert.deepEqual(annotated.diagnostics.map(d=>d.line),[7,8,9,10,11,12,14])
  assert(annotated.diagnostics.every(d=>d.status==='unknown'))
  assert(!annotated.facts.accesses.some(a=>a.file===tags.file))
})

test('forwarded statements use the verified helper and preserve the distinct argument lines across files',()=>{
  const m=scan(catalog({
    'relay.ts':'export async function send(db:any,sql:string){\n return await db.raw(sql)\n}\n',
    'caller.ts':`import {send as request} from "./relay.ts"
export async function foo(db:any) {
  await request(db,"UPDATE warehouse_stock SET quantity=9")
  await request(db,"UPDATE warehouse_stock SET quantity=9")
  await request(db,"DELETE FROM warehouse_stock")
}`
  }))
  assert.equal(m.diagnostics.length,2)
  assert.equal(new Set(m.diagnostics.map(d=>d.id)).size,2)
  for(const d of m.diagnostics) {
    assert.equal(d.file,'src/catalog/relay.ts')
    assert.equal(d.line,2)
    assert.equal(d.status,'unknown')
    assert.equal(d.proof.origin.file,'src/ledger/models.py')
    assert.equal(d.proof.spelling.file,'src/catalog/caller.ts')
  }
  assert.deepEqual(m.diagnostics.map(d=>d.proof.spelling.line).sort(),[3,5])
  assert.equal(m.facts.calls.filter(c=>c.to==='src/catalog/relay.ts#send').length,3)
  assert(!m.facts.accesses.some(a=>a.file==='src/catalog/relay.ts'))
})

test('local bodies, logs and standard library receivers keep their own meaning through wrappers',()=>{
  const m=tagged(`export function unrelated(db:any,sql:string){
    const local={exec(s:string){return s}}
    local.exec("DELETE FROM warehouse_stock")
    const logger={raw(m:string){return m}}
    const say=(s:string)=>logger.raw(s)
    say("UPDATE warehouse_stock SET quantity=9")
    const fn=db.info;fn("DELETE FROM warehouse_stock")
    new RegExp("^t").exec(sql)
    String.raw({raw:[sql]})
    const call=String.raw.bind(String);call({raw:[sql]})
    db("warehouse_stock_old").whereLike("sku","t%").clearWhere().del()
    const known={load(name:string){return {update(change:object){return change}}}}
    known.load('warehouse_stock').update({quantity:9})
    new Map<string,any>().get('warehouse_stock').update({quantity:0})
    db.client("warehouse_stock_old").where({sku:'none'}).del()
    const q=db.client('warehouse_stock')
    q[sql]
    Reflect.get(db,'client')("warehouse_stock_old").del()
    const first=db.client.bind(db,'warehouse_stock_old')
    first.bind(null,'warehouse_stock')().del()
    db("warehouse_stock").select("sku").where("sku","tea")
    db(table()).delete(1)
  }
  declare function table():string`)
  assert.deepEqual(m.diagnostics,[])
})

test('client relay budgets and dynamic statements leave review requirements without a table assertion',()=>{
  const m=tagged([
    'export function example(db:any,sql:string){',
    ' db("warehouse_stock")'+'.where("sku","tea")'.repeat(30)+'.del()',
    ' const fn=db.raw'+'.bind(db)'.repeat(12)+';fn("SELECT 1")',
    ' db.query(sql)',
    ' db.exec(sql)',
    ' db.execute(sql)',
    ' db.raw(sql)',
    ' const send=(s:string)=>db.exec(s)',
    ...Array.from({length:18},(_,i)=>' send("DELETE FROM archive'+i+'")'),
    '}'
  ].join('\n'))
  assert.deepEqual(m.diagnostics.map(d=>d.line),[2,3,4,5,6,7,8])
  assert(m.diagnostics.every(d=>d.status==='unknown' && !d.proof?.origin))
  assert(!m.facts.accesses.some(a=>a.file===tags.file))
})

test('mutable builders retain alternate reaching tables and bounded exploration never certifies an omitted branch',()=>{
  const source=[
    'export function run(db:any,key:string,choice:boolean){',
    ' let row=db("none")',
    ' if(choice) row=db("warehouse_stock")',
    ' const target=row',
    ' target.delete()',
    ' const loop:any=db("archive")',
    ' let cursor=loop;cursor=cursor.where("id",4);cursor.del()',
    ' let many=db("first")',
    ...Array.from({length:18},(_,i)=>' many=db("secondary'+i+'")'),
    ' many=db("warehouse_stock")',
    ' many.update({quantity:9})',
    ' const branch=choice ? db("other") : db("warehouse_stock")',
    ' branch[key]()',
    '}'
  ].join('\n')
  const m=tagged(source)
  assert.deepEqual(m.diagnostics.map(d=>[d.line,d.proof?.origin?.line]),[[5,12],[28,undefined],[30,12]])
  assert.equal(m.diagnostics[0].proof.spelling.line,3)
  assert.equal(m.diagnostics[2].proof.spelling.line,29)
  assert(m.diagnostics.every(d=>d.status==='unknown'))
  assert(!m.facts.accesses.some(a=>a.file===tags.file))
})
