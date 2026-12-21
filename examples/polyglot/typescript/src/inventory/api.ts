import { Stock } from '../ledger/data.ts'

/** 预留库存 */
export function Reserve(sku: string, qty: number) {
  return qty > 0 && Hold(sku, qty)
}

export function Hold(sku: string, qty: number) {
  const available = Stock.get(sku) ?? 0
  if (available < qty) return false
  Stock.set(sku, available - qty)
  return true
}
