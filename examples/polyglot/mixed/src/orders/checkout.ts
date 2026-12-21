import { Reserve } from '../inventory/web.js'

export function Checkout(sku: string, quantity: number) {
  return Reserve(sku, quantity)
}
