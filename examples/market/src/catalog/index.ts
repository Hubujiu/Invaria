import { lookup } from './products.ts'
import { stock } from '../ledger/index.ts'

/** 查询商品。可售数量只供展示，不代表预占成功。 */
export function describe(sku: string) {
  return { ...lookup(sku), available: stock.get(sku) ?? 0 }
}

/** 计算价格。金额以分为单位。 */
export function price(sku: string, qty: number) {
  const total = lookup(sku).cents * qty
  if (!Number.isSafeInteger(total) || total < 1) throw Error('Bad price')
  return total
}
