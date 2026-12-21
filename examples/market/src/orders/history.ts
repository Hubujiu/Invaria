type Order = {
  id: string, sku: string, qty: number,
  status: 'pending' | 'cancelled' | 'out_of_stock'
}
const orders = new Map<string, Order>()

export function remember(id: string, sku: string, qty: number, payment: boolean) {
  if (!orders.has(id)) {
    orders.set(id, { id, sku, qty, status: payment ? 'pending' : 'out_of_stock' })
  }
  return { ...orders.get(id)! }
}

export function pending(id: string) {
  const order = orders.get(id)
  if (order?.status === 'pending') return order
}
