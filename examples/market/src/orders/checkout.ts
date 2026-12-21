import { reserve } from '../inventory/index.ts'
import { authorize } from '../payments/index.ts'
import { remember } from './history.ts'

/** 提交订单。缺货时关闭支付入口。 */
export function checkout(id: string, sku: string, qty: number, amount: number) {
  const accepted = reserve(id, sku, qty)
  const payment = authorize(id, accepted, amount)
  return remember(id, sku, qty, payment)
}
