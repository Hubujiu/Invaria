import { DatabaseSync } from 'node:sqlite'
import { Kysely } from 'kysely'
import { SqliteDialect } from 'kysely-node-sqlite'

interface Warehouse {
  warehouse_stock: { sku: string, quantity: number }
}
const db = new Kysely<Warehouse>({
  dialect: new SqliteDialect({ database: new DatabaseSync('warehouse.db') })
})

/** 前台只读取剩余库存。 */
export async function Preview(sku: string) {
  const query = db.selectFrom('warehouse_stock').select('quantity')
  return query.where('sku', '=', sku).executeTakeFirst()
}

export function Close() {
  return db.destroy()
}
