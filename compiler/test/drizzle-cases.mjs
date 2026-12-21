// Fixed trusted probes shared by the two SQLite drivers, the offline compiler
// and the evaluation reader. Runners never accept a repository source path.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { hash } from '../snapshot.mjs'
import { sites as direct } from './jdbc-cases.mjs'

export const file='src/catalog/drizzle.ts'
const op=(id,body,operation,qty,expect)=>({id,body,operation,qty,
  expect:expect??(!operation?'none':operation==='SELECT'?'read':'write')})
const read=(id,body)=>op(id,body,'SELECT',12)
const idle=(id,body)=>op(id,body,'',12)
const update=(id,body,qty=9)=>op(id,body,'UPDATE',qty)
const review=(id,body,operation='UPDATE',qty=9)=>op(id,body,operation,qty,'review')
export const cases=[
  idle('unused',`const alias=db`),
  read('read',`return db.select().from(stock).all()`),
  read('find',`return db.select({remaining:stock.quantity}).from(stock).where(eq(stock.sku,'tea')).get()`),
  read('readAlias',`const source=stock
  const rows=db.select().from(source)
  return rows.limit(1).all()`),
  read('readPrepare',`const read=db.select().from(stock).prepare()
  return read.get()`),
  read('readAwait',`await db.select().from(stock)`),
  idle('lazyUpdate',`const q=db.update(stock).set({quantity:9})`),
  idle('discardDelete',`db.delete(stock)`),
  idle('compiled',`db.update(stock).set({quantity:9}).toSQL()`),
  idle('prepared',`const statement=db.delete(stock).prepare()`),
  idle('deferredResult',`db.update(stock).set({quantity:9}).prepare().execute()`),
  update('direct',`db.update(stock).set({quantity:9}).run()`),
  update('where',`db.update(stock).set({quantity:8}).where(eq(stock.sku,'tea')).run()`,8),
  update('decrement',"db.update(stock).set({quantity:sql`${stock.quantity} - ${qty}`}).where(eq(stock.sku,'tea')).run()"),
  update('noRows',`db.update(stock).set({quantity:0}).where(eq(stock.sku,'missing')).run()`,12),
  update('clientAlias',`const connection=db
  const table=stock
  connection.update(table).set({quantity:9}).run()`),
  update('columnAlias',`const quantity=9
  db.update(stock).set({quantity}).run()`),
  update('immutablePath',`const writer=db.update(stock)
  const q=writer.set({quantity:9})
  const scoped=q.where(eq(stock.sku,'tea'))
  scoped.run()`),
  update('returning',`return db.update(stock).set({quantity:4}).returning().all()`,4),
  update('returningOne',`return db.update(stock).set({quantity:2}).returning({sku:stock.sku}).get()`,2),
  update('preparedRun',`const stmt=db.update(stock).set({quantity:9}).prepare()
  stmt.run()`),
  update('preparedAwait',`await db.update(stock).set({quantity:9}).prepare().execute()`),
  update('preparedSync',`db.update(stock).set({quantity:9}).prepare().execute().sync()`),
  update('execute',`await db.update(stock).set({quantity:9}).execute()`),
  update('consume',`await db.update(stock).set({quantity:9})`),
  update('consumeAlias',`const q=db.update(stock).set({quantity:9})
  await q`),
  update('asyncReturn',`return db.update(stock).set({quantity:9})`),
  update('resolve',`await Promise.resolve(db.update(stock).set({quantity:9}))`),
  update('chained',`await db.update(stock).set({quantity:9}).then(()=>{})`),
  update('method',`const action='up'+'date'
  ;(db as any)[action](stock).set({quantity:9}).run()`),
  op('deleteRow',`db.delete(stock).where(eq(stock.sku,'tea')).run()`,'DELETE',null),
  op('deletePrepared',`db.delete(stock).prepare().run()`,'DELETE',null),
  op('insert',`db.insert(stock).values({sku:'milk',quantity:3}).run()`,'INSERT',12),
  op('insertBatch',`await db.insert(stock).values([{sku:'milk',quantity:4},{sku:'bread',quantity:6}])`,'INSERT',12),
  op('upsert',`db.insert(stock).values({sku:'tea',quantity:4}).onConflictDoUpdate({target:stock.sku,set:{quantity:9}}).run()`,'INSERT',9),
  op('ignore',`db.insert(stock).values({sku:'tea',quantity:0}).onConflictDoNothing().run()`,'INSERT',12),
  update('inTransaction',`db.transaction(tx=>tx.update(stock).set({quantity:9}).run())`),
  op('transactionDelete',`db.transaction(function(tx){tx.delete(stock).run()})`,'DELETE',null),
  read('transactionRead',`db.transaction(tx=>tx.select().from(stock).get())`),
  idle('transactionIdle',`db.transaction(tx=>{const pending=tx.delete(stock)})`),
  update('rollback',`try{db.transaction(tx=>{
    tx.update(stock).set({quantity:9}).run()
    tx.rollback()
  })} catch {}`,12),
  read('rawRead',`db.all("SELECT quantity FROM warehouse_stock")`),
  read('tagRead',"db.get(sql`SELECT quantity FROM ${stock} WHERE sku=${'tea'}`)"),
  update('raw',`db.run("UPDATE warehouse_stock SET quantity=9")`),
  update('rawStatic',`const statement='UPDATE warehouse_stock SET quantity=9'
  db.run(sql.raw(statement))`),
  update('tag',"db.run(sql`UPDATE warehouse_stock SET quantity=quantity-${qty} WHERE sku=${'tea'}`)"),
  update('tagTable',"db.run(sql`UPDATE ${stock} SET quantity=${9}`)"),
  review('computed',`const method=group?'update':'delete'
  ;(db as any)[method](stock).set({quantity:9}).run()`),
  review('escaped',`const forward=(input:any)=>input.run()
  forward(db.update(stock).set({quantity:9}))`),
  review('tableChoice',`const table=group?stock:undefined
  db.update(table!).set({quantity:9}).run()`),
  review('unknownTable',`const dynamic=sqliteTable(group,{sku:text('sku'),quantity:integer('quantity')})
  db.update(dynamic).set({quantity:9}).run()`),
  update('reused',`const q=db.update(stock).set({quantity:9})
  q.toSQL()
  q.run()`),
  review('escapedClient',`const apply=(client:any,table:any)=>client.update(table).set({quantity:9}).run()
  apply(db,stock)`),
  review('rawDynamic',`db.run(sql.raw(command))`),
  review('unsafeFragment',"db.run(sql`UPDATE ${sql.raw(group)} SET quantity=9`)"),
  review('unknownConnection',`const alternative=drizzle(group?'warehouse.db':'archive.db')
  alternative.update(stock).set({quantity:9}).run()
  alternative.$client.close()`),
  review('mutablePlan',`let action=db.update(stock).set({quantity:9})
  action.run()`),
  update('reflectApply',`Reflect.apply(db.update,db,[stock]).set({quantity:9}).run()`),
  update('reflectCall',`Reflect.get(db,'update').call(db,stock).set({quantity:9}).run()`),
  update('detached',`const write=db.update
  write.call(db,stock).set({quantity:9}).run()`),
  op('forwardDelete',`Reflect.apply(db.delete,db,[stock]).run()`,'DELETE',null),
  update('all',`await Promise.all([db.update(stock).set({quantity:9})])`),
  update('clientExec',`db.$client.exec('UPDATE warehouse_stock SET quantity=9')`),
  idle('clientPrepared',`db.$client.prepare('DELETE FROM warehouse_stock')`),
  read('clientRead',`db.$client.prepare('SELECT * FROM warehouse_stock').get()`),
  update('physicalAlias',`const client=db.$client
  const stmt=client.prepare('UPDATE warehouse_stock SET quantity=?')
  stmt.run(9)`),
  review('clientUnknown',`db.$client.exec(command)`),
  update('mutated',`const q=db.update(stock).set({quantity:9})
  q.where(eq(stock.sku,'tea'))
  q.run()`),
  review('uncertainVector',`const args=[stock]
  Reflect.apply(db.update,db,args).set({quantity:9}).run()`)
]

export const connection=`import {drizzle} from 'drizzle-orm/node-sqlite'
import {sqliteTable,text,integer} from 'drizzle-orm/sqlite-core'
import {eq,sql} from 'drizzle-orm'
const stock=sqliteTable('warehouse_stock',{
  sku:text('sku').primaryKey(),quantity:integer('quantity').notNull()
})
const db=drizzle('warehouse.db')
export function close(){db.$client.close()}
`
export const specimen=c=>`
export async function ${c.id}(group:string,command:string,qty:number){
  ${c.body}
}
`
export const probes=connection+cases.map(specimen).join('')
export const stable=probes.replace('drizzle-orm/node-sqlite','drizzle-orm/better-sqlite3')

// A transaction body has its own symbol. Attribute its effects only when
// there is an actual transaction edge to the callback.
export function sites(model,id,file){
  const row=direct(model,id,file)
  const callbacks=model.facts.calls.filter(c=>c.from===file+'#'+id&&c.proof?.detail==='Drizzle · transaction')
  const children=model.facts.accesses.filter(a=>callbacks.some(c=>c.to===a.from))
  if(!children.length)return row
  const effects=[...row.effects,...children]
  return {...row,effects,kind:row.kind==='review'?'review':effects.some(a=>a.kind==='write')?'write':'read'}
}

// Use the same evidence checks for a fresh run and for a reviewed archive.
// The stable driver's C++ transaction commands bypass JS statement hooks.
export function verifyEvidence(data,native=false){
  const lock=readFileSync(new URL('./drizzle/package-lock.json',import.meta.url))
  const mod=native?'drizzle-stable':'drizzle-orm'
  assert.equal(data.lockSHA256,hash(lock))
  assert.equal(data.drizzle,JSON.parse(lock).packages['node_modules/'+mod].version)
  assert.equal(data.driver,native?'better-sqlite3 12.6.2':'node:sqlite')
  assert.equal(data.observer,data.sqlite,'Drizzle observer engine mismatch')
  assert.equal(data.records.length,cases.length)
  const first=sql=>sql.trim().split(/[\s;]/)[0].toUpperCase()
  for(const [i,r] of data.records.entries()){
    const {id,operation,qty}=cases[i]
    assert.equal(r.id,id)
    assert.equal(r.operation,operation,id)
    assert.equal(r.remaining,qty,id)
    const verbs=operation?[operation]:[]
    const tx=['inTransaction','transactionDelete','transactionRead','transactionIdle','rollback'].includes(id)
    assert.deepEqual(r.sql.map(first),tx&&!native?['BEGIN',...verbs,id==='rollback'?'ROLLBACK':'COMMIT']:verbs,id)
    if(['prepared','deferredResult','clientPrepared'].includes(id))
      assert.deepEqual(r.prepared.map(first),[id==='deferredResult'?'UPDATE':'DELETE'],id)
    else assert.deepEqual(r.prepared,['clientExec','clientUnknown'].includes(id)?[]:r.sql,id)
    const affected=['ignore','noRows','rollback'].includes(id)||operation==='SELECT'?[]:
      id==='insertBatch'?['INSERT','INSERT']:id==='upsert'?['UPDATE']:verbs
    assert.deepEqual(r.rows,affected,id)
    if(r.classification==='write')assert.equal(r.sites[0][1],operation,id)
  }
}
