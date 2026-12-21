import { Stock } from '../ledger/data.js'

/** 预留库存 */
export function Reserve(sku, qty) {
  return qty > 0 && Hold(sku, qty)
}

export function Hold(sku, qty) {
  const available = Stock.get(sku) ?? 0
  if (available < qty) return false
  Stock.set(sku, available - qty)
  return true
}
