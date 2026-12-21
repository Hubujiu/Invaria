import { DatabaseSync } from 'node:sqlite'

export function Available(sku) {
  const db = new DatabaseSync('warehouse.db')
  try {
    const lookup = db.prepare("SELECT quantity FROM Stock WHERE sku = ?")
    return lookup.get(sku)?.quantity ?? 0
  } finally {
    db.close()
  }
}
