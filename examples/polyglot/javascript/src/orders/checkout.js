import { Reserve } from '../inventory/api.js'

export function Checkout(sku, qty) {
  return Reserve(sku, qty)
}
