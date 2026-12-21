import { price, describe } from '../catalog/index.ts'
import { checkout } from '../orders/checkout.ts'
import { cancel } from '../orders/cancel.ts'

export function browse(sku: string) {
  return describe(sku)
}

export function submit(id: string, sku: string, qty: number) {
  return checkout(id, sku, qty, price(sku, qty))
}

export function withdraw(id: string) {
  return cancel(id)
}
