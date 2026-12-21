import { stock } from '../ledger/index.ts'

function available(sku: string) {
  return stock.get(sku) ?? 0
}

export function hold(sku: string, qty: number) {
  const current = available(sku)
  if (current < qty) return false
  stock.set(sku, current - qty)
  return true
}

export function restore(sku: string, qty: number) {
  stock.set(sku, available(sku) + qty)
}
