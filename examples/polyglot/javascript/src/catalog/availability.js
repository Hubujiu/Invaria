import { Stock } from '../ledger/data.js'

export function Available(sku) {
  return Stock.get(sku) ?? 0
}
