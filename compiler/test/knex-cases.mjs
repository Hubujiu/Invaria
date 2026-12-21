// Reuse the same statements as the injected-client suite where possible.
// The extra evidence here is the local connection, not a different policy.
import {cases as injected} from './builder-cases.mjs'
import {sites as direct} from './jdbc-cases.mjs'
export const file='src/catalog/knex.ts'
const shared=(id,expect)=>{
  const c=injected.find(c=>c.id===id)
  return {...c,expect:expect??(c.operation?'write':'none')}
}
const op=(id,body,operation,qty,expect)=>({id,body,operation,qty,
  expect:expect??(!operation?'none':operation==='SELECT'?'read':'write')})
const read=(id,body)=>op(id,body,'SELECT',12)
const review=(id,body,operation='UPDATE',qty=9)=>op(id,body,operation,qty,'review')
export const cases=[
  read('read',shared('read').body),shared('unused'),shared('compiled'),shared('lazy'),
  shared('direct'),shared('quoted'),shared('steps'),shared('increment'),
  shared('del'),shared('remove'),shared('insert'),
  shared('dynamic','review'),shared('dynamicTable','review'),shared('tableMethod','review'),
  shared('dynamicRaw','review'),shared('boundBuilder','review'),shared('returnedBuilder','review'),
  shared('apply'),shared('call'),shared('get'),shared('inTransaction'),
  op('transactionRead',`await db.transaction(async trx=>trx('warehouse_stock').select('quantity'))`,'SELECT',12),
  op('transactionReturn',`return db.transaction(async function(trx) {
    return trx('warehouse_stock').where('sku','tea').decrement('quantity',4)
  })`,'UPDATE',8),
  op('transactionIdle',`await db.transaction(async trx=>{const q=trx('warehouse_stock').del()})`,'',12),
  op('promise',`await Promise.resolve(db('warehouse_stock').where('sku','tea').del())`,'DELETE',null),
  op('all',`const q=db('warehouse_stock').update('quantity',5)
  await Promise.all([q])`,'UPDATE',5),
  op('allSettled',`await Promise.allSettled([db('warehouse_stock').update('quantity',7)])`,'UPDATE',7),
  review('changedSQL',`const args:[string]=['SELECT 1'];args[0]=sqlText
  await db.raw.apply(db,args)`),
  read('first',`return db.table('warehouse_stock').first('quantity')`),
  read('selectAll',`const client=db
  const q=client.from('warehouse_stock').select('*').whereNotNull('sku')
  return q.orderBy('quantity','desc').limit(1)`),
  read('lookup',`await db.raw("SELECT quantity FROM warehouse_stock WHERE sku=?",['tea'])`),
  read('implicitRead',`await db('warehouse_stock')`),
  op('raw',`const query=db.raw("UPDATE warehouse_stock SET quantity=? WHERE sku=?",[4,'tea'])
  await query`,'UPDATE',4),
  op('rawOnly',`db.raw('DELETE FROM warehouse_stock').toSQL()`,'',12),
  op('rawIdle',`const query=db.raw('DELETE FROM warehouse_stock')`,'',12),
  op('discard',`db.table('warehouse_stock').update({quantity:4})`,'',12),
  op('toText',`const q=db('warehouse_stock').delete()
  q.toQuery()`,'',12),
  op('alias',`const tx=db
  const column=('up'+'date') as 'update'
  await tx('warehouse_stock').whereNotNull('sku')[column]({quantity:9})`,'UPDATE',9),
  op('local',`const table='warehouse_stock'
  const stock=db(table)
  const tracked=stock.clone().where('quantity','>=',3)
  const mutation=tracked.decrement('quantity',3)
  await mutation`,'UPDATE',9),
  op('changedField',`await db.from('warehouse_stock').where('sku','tea').update('quantity',5).returning('quantity')`,'UPDATE',5),
  op('asyncReturn',`return db('warehouse_stock').decrement('quantity')`,'UPDATE',11),
  op('onThen',`await db('warehouse_stock').del().then(()=>{})`,'DELETE',null),
  op('onFinally',`await db('warehouse_stock').update({quantity:3}).finally(()=>{})`,'UPDATE',3),
  op('noRows',`await db('warehouse_stock').where('sku','missing').delete()`,'DELETE',12),
  op('aliasInsert',`const sku='milk'
  return db('warehouse_stock').insert([{sku,quantity:3},{sku:'bread',quantity:5}])`,'INSERT',12),
  review('changedBuilder',`const q=db('warehouse_stock')
  q.update({quantity:9})
  await q`),
  review('changedAlias',`const q=db('warehouse_stock')
  const copy=q
  copy.update({quantity:9})
  await q`),
  review('identifierBinding',`await db.raw('UPDATE ?? SET quantity=?',[group,9])`),
  review('untrustedQuery',`let q=db('warehouse_stock').update({quantity:9})
  await q`),
  review('escapedHandle',`const run=(client:any)=>client(group).update({quantity:9})
  await run(db)`),
  review('opaqueTerminal',`const command='update'
  const q=db('warehouse_stock')
  await (q as any)[group?'update':command]({quantity:9})`)
]

export const connection=`import create from 'knex'
const db=create({client:'better-sqlite3',connection:{filename:'warehouse.db'},useNullAsDefault:true})
export async function close(){await db.destroy()}
`
export const specimen=c=>`
export async function ${c.id}(group:string,sqlText:string) {
  ${c.body}
}
`
export const probes=connection+cases.map(specimen).join('')

// Only a recorded call into this transaction can attribute a nested effect.
export function sites(model,id,file) {
  const row=direct(model,id,file)
  const tx=model.facts.calls.filter(c=>c.from===file+'#'+id&&c.proof?.detail==='Knex · transaction')
  const children=model.facts.accesses.filter(a=>tx.some(c=>c.to===a.from))
  if(!children.length)return row
  const effects=[...row.effects,...children]
  return {...row,effects,kind:row.kind==='review'?'review':effects.some(a=>a.kind==='write')?'write':'read'}
}
