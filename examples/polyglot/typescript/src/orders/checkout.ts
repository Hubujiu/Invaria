import { Reserve } from '../inventory/api.ts'

export function Checkout(sku: string, qty: number) {
  return Reserve(sku, qty)
}
