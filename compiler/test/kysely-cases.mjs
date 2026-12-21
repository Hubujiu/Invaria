// Shared by the source analyzer and the real Kysely/SQLite execution oracle.
export const cases=[
  ['read',`await db.selectFrom('warehouse_stock').selectAll().where('sku','=','tea').executeTakeFirstOrThrow()`,'SELECT',12],
  ['columns',`await db.selectFrom('warehouse_stock').select(['quantity','sku']).orderBy('quantity','asc').limit(1).execute()`,'SELECT',12],
  ['unused',`const draft=db.updateTable('warehouse_stock').set({quantity:0})`,'',12],
  ['update',`await db.updateTable('warehouse_stock').set({quantity:1}).where('sku','=','tea').execute()`,'UPDATE',1],
  ['debit',`const tx=db
  const table='warehouse_'+'stock'
  const q=tx.updateTable(table).set(eb=>({quantity:eb('quantity','-',3)}))
  await q.where('quantity','>=',3).executeTakeFirst()`,'UPDATE',9],
  ['deleteOne',`await db.deleteFrom('warehouse_stock').where('sku','=','tea').execute()`,'DELETE',null],
  ['insertOne',`await db.insertInto('warehouse_stock').values({sku:'bread',quantity:4}).executeTakeFirst()`,'INSERT',12],
  ['batch',`const sku='bread'
  await db.insertInto('warehouse_stock').values([{sku,quantity:3},{sku:'soup',quantity:0}]).execute()`,'INSERT',12],
  ['replaceOne',`await db.replaceInto('warehouse_stock').values({sku:'tea',quantity:2}).execute()`,'REPLACE',2],
  ['returning',`await db.updateTable('warehouse_stock').set({quantity:5}).returning('quantity').execute()`,'UPDATE',5],
  ['noRows',`await db.deleteFrom('warehouse_stock').where('sku','=','missing').executeTakeFirst()`,'DELETE',12],
  ['runtimeName',`await db.updateTable(name).set({quantity:0}).execute()`,'UPDATE',0,'review'],
  ['escape',`const make=()=>db.deleteFrom('warehouse_stock')
  await make().execute()`,'DELETE',null],
  ['union',`const t=name==='warehouse_stock'?name:'fallback'
  await db.updateTable(t).set({quantity:4}).execute()`,'UPDATE',4,'review'],
  ['reassign',`let q=db.updateTable('warehouse_stock').set({quantity:1})
  q=q.set({quantity:2})
  await q.execute()`,'UPDATE',2,'review'],
  ['compiled',`db.deleteFrom('warehouse_stock').compile()`,'',12],
  ['compiledThenSent',`const stmt=db.updateTable('warehouse_stock').set({quantity:2}).compile()
  const plan=stmt
  await db.executeQuery(plan)`,'UPDATE',2],
  ['sentDirectly',`await db.executeQuery(db.deleteFrom('warehouse_stock'))`,'DELETE',null],
  ['compiledRead',`await db.executeQuery(db.selectFrom('warehouse_stock').selectAll().compile())`,'SELECT',12],
  ['copiedPlan',`const q=db.updateTable('warehouse_stock').set({quantity:5}).compile()
  await db.executeQuery({...q})`,'UPDATE',5],
  ['spreadAlias',`const q=db.updateTable('warehouse_stock').set({quantity:6}).compile()
  const next={...q}
  await db.executeQuery(next)`,'UPDATE',6],
  ['localFactory',`const make=()=>db.updateTable('warehouse_stock')
  const change=make().set({quantity:8})
  await change.executeTakeFirst()`,'UPDATE',8],
  ['factoryUnused',`const draft=()=>db.deleteFrom('warehouse_stock')`,'',12],
  ['factoryCallback',`const make=()=>db.deleteFrom('warehouse_stock')
  const run=(choose:any)=>choose().execute()
  await run(make)`,'DELETE',null,'review'],
  ['changedPlan',`const q=db.selectFrom('warehouse_stock').selectAll().compile()
  await db.executeQuery({...q,sql:"UPDATE warehouse_stock SET quantity=8"})`,'UPDATE',8,'review']
].map(([id,body,op,left,expect])=>({id,body,op,left,expect:expect??(!op?'none':op==='SELECT'?'read':'write')}))

export const clientFile='src/catalog/view.ts'
export const specimen=c=>`\nexport async function ${c.id}(name: 'warehouse_stock' = 'warehouse_stock') {
  ${c.body}
}\n`
