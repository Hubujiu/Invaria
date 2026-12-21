import { hold, restore } from './balance.ts'
import { find, record, close } from './receipts.ts'

/** 预占库存。同一订单重试只扣一次，库存不足时返回 false。 */
export function reserve(id: string, sku: string, qty: number) {
  if (!id || !sku || !Number.isSafeInteger(qty) || qty < 1) throw Error('Invalid request')
  const previous = find(id, sku, qty)
  if (previous) return previous.state === 'held'
  const accepted = hold(sku, qty)
  record(id, sku, qty, accepted)
  return accepted
}

/** 释放库存。只有有效的预占凭证可以退回数量。 */
export function release(id: string) {
  const receipt = close(id)
  if (!receipt) return false
  restore(receipt.sku, receipt.qty)
  return true
}
