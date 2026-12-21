import { DatabaseSync } from 'node:sqlite'
import { Kysely } from 'kysely'
import { SqliteDialect } from 'kysely-node-sqlite'

interface Store {
  warehouse_stock: { sku: string, quantity: number }
}

const db = new Kysely<Store>({
  dialect: new SqliteDialect({ database: new DatabaseSync('warehouse.db') })
})

/** 商城首页展示仍有库存的商品。 */
export function Available() {
  return db.selectFrom('warehouse_stock').selectAll()
    .where('quantity', '>', 0).orderBy('sku').execute()
}

export function Close() {
  return db.destroy()
}
