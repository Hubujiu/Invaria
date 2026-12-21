import { Stock } from '../ledger/web.js'

/** 线上预留 */
export function Reserve(sku, quantity) {
  return quantity > 0 && Hold(sku, quantity)
}

function Hold(sku, quantity) {
  const remaining = Stock.get(sku) ?? 0
  if (quantity > remaining) return false
  Stock.set(sku, remaining - quantity)
  return true
}
