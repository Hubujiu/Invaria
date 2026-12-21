// The declarations, bindings and templates below are used verbatim by both
// the source compiler and a separate trusted Node SQLite runtime.
export const file='src/catalog/tags.ts'
const change=(id,body,qty=9,operation='UPDATE')=>({id,body,qty,operation,expect:'write'})
const review=(id,body,qty,operation)=>({...change(id,body,qty,operation),expect:'review'})
const idle=(id,body,expect='none')=>({id,body,qty:12,operation:'',expect})
export const cases=[
  idle('select','sql.get`SELECT quantity FROM warehouse_stock WHERE sku=${sku}`','read'),
  idle('all','sql.all`SELECT * FROM main."warehouse_stock"`','read'),
  idle('cache','sql.clear(); void sql.size; void sql.capacity'),
  idle('text','sql.get`SELECT \'DELETE FROM warehouse_stock\' AS sample`'),
  idle('pending','sql.iterate`UPDATE warehouse_stock SET quantity=0 RETURNING quantity`'),
  change('run','sql.run`UPDATE warehouse_stock SET quantity=quantity-${qty} WHERE sku=${sku}`'),
  change('unicode','sql.run`UPDATE warehouse_\\u0073tock SET quantity=9`'),
  change('get','sql.get`UPDATE warehouse_stock SET quantity=9 RETURNING quantity`'),
  change('allWrite','sql.all`UPDATE warehouse_stock SET quantity=${qty*3} RETURNING *`'),
  change('del','sql.run`DELETE FROM warehouse_stock WHERE sku=${sku}`',null,'DELETE'),
  change('insert','sql.run`INSERT OR REPLACE INTO warehouse_stock VALUES(${sku},7)`',7,'INSERT'),
  change('step','sql.iterate`UPDATE warehouse_stock SET quantity=9 RETURNING quantity`.next()'),
  change('spread','void [...sql.iterate`UPDATE warehouse_stock SET quantity=9 RETURNING quantity`]'),
  change('loop','for (const r of sql.iterate`UPDATE warehouse_stock SET quantity=9 RETURNING quantity`) void r'),
  change('late','const it=sql.iterate`UPDATE warehouse_stock SET quantity=9 RETURNING sku`;\n  it.next()'),
  change('multiple','const it=sql.iterate`UPDATE warehouse_stock SET quantity=9 RETURNING sku`; it.next(); it.next()'),
  change('escape','const another=sql; another.run`UPDATE warehouse_stock SET quantity=9`'),
  change('computed','const method=qty>0?"run":"all"; sql[method]`UPDATE warehouse_stock SET quantity=9`'),
  change('secondAlias','const one=sql; const two=one; two.run`UPDATE warehouse_stock SET quantity=9`'),
  change('localQuery','const text="UPDATE warehouse_" + "stock SET quantity=9"; db.exec(text)'),
  change('branchReadback','const name=qty===3?"get":"all"; sql[name]`UPDATE warehouse_stock SET quantity=9 RETURNING sku`'),
  review('delayedOrEager','const name=qty===3?"run":"iterate"; sql[name]`UPDATE warehouse_stock SET quantity=9 RETURNING sku`'),
  review('laterStep','const it=sql.iterate`UPDATE warehouse_stock SET quantity=9 RETURNING sku`;if(qty)it.next();it.next()'),
  review('external','external.$executeRaw`UPDATE warehouse_stock SET quantity=quantity-${qty} WHERE sku=${sku}`'),
  review('query','external.$queryRaw`DELETE FROM warehouse_stock WHERE sku=${sku} RETURNING sku`',null,'DELETE'),
  review('alias','const post=external.$executeRaw; post`UPDATE warehouse_stock SET quantity=9`'),
  review('callback','send`UPDATE warehouse_stock SET quantity=9`'),
  review('sql','external.sql`UPDATE warehouse_stock SET quantity=9`')
]

export const probes="import {DatabaseSync} from 'node:sqlite'\n"+cases.map(c=>`
export function ${c.id}(external:any,send:any,sku:string,qty:number) {
  const db=new DatabaseSync('warehouse.db')
  const sql=db.createTagStore(16)
  ${c.body}
  db.close()
}
`).join('')
