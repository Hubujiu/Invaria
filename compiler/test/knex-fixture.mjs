// Trusted test fixtures only. Use the Knex SQLite dialect and execution
// path with a synchronous statement bridge to Node's built-in SQLite.
import assert from 'node:assert/strict'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import knex from 'knex'
import SQLiteClient from 'knex/lib/dialects/better-sqlite3/index.js'

export class SQLiteDriver extends DatabaseSync {
  prepare(text) {
    const stmt=super.prepare(text)
    return {reader:stmt.columns().length>0,run:params=>stmt.run(...params),all:params=>stmt.all(...params)}
  }
}
class Client extends SQLiteClient {
  _driver(){return SQLiteDriver}
}

export async function observe(dir,c,action,verb='del'){
  const filename=path.join(dir,'warehouse.db')
  const conn=new DatabaseSync(filename)
  const db=knex({client:Client,connection:{filename},useNullAsDefault:true,pool:{min:0,max:1}})
  try{
    conn.exec(`CREATE TABLE warehouse_stock(sku TEXT PRIMARY KEY,quantity INTEGER);
      INSERT INTO warehouse_stock VALUES ('tea',12);
      CREATE TABLE warehouse_stock_old AS SELECT * FROM warehouse_stock;
      CREATE TABLE audit(op TEXT);`)
    for(const op of ['INSERT','UPDATE','DELETE'])conn.exec(
      `CREATE TRIGGER log_${op} AFTER ${op} ON warehouse_stock BEGIN INSERT INTO audit VALUES ('${op}'); END`)
    const sql=[]
    db.on('query',({sql:statement,bindings})=>sql.push([statement,bindings]))
    // This is a local delegate backed by the real Knex client. No inference
    // about which ORM supplies an injected object in the target program.
    const ops={db,tx:db,query:db,tools:{knex:db},verb,reader:'select',args:[],changes:[{quantity:9}],warehouse_stock:{
      update:({where,data})=>db('warehouse_stock').where(where).update(data),
      deleteMany:filter=>db('warehouse_stock').where(filter).del()
    }}
    await action(db,ops,'warehouse_stock',{info(){}},"UPDATE warehouse_stock SET quantity=9 WHERE sku='tea'")
    const operation=conn.prepare('SELECT op FROM audit ORDER BY rowid').all().map(r=>r.op).join(' ')
    const remaining=conn.prepare("SELECT quantity FROM warehouse_stock WHERE sku='tea'").get()?.quantity??null
    const archive=conn.prepare("SELECT quantity FROM warehouse_stock_old WHERE sku='tea'").get().quantity
    assert.equal(archive,c.id==='similar'?0:12,c.id)
    assert.equal(operation,c.operation,c.id)
    assert.equal(remaining,c.qty,c.id)
    return {id:c.id,operation,remaining,archive,sql}
  }finally{
    await db.destroy()
    conn.close()
  }
}
