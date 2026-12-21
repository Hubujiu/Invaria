import { Stock } from '../ledger/data.ts'

export function Available(sku: string) {
  return Stock.get(sku) ?? 0
}
