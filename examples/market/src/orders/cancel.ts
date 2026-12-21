import { release } from '../inventory/index.ts'
import { voidPayment } from '../payments/index.ts'
import { pending } from './history.ts'

/** 取消待支付订单，撤销支付并退回预占数量。 */
export function cancel(id: string) {
  const order = pending(id)
  if (!order || !release(id)) return false
  voidPayment(id)
  order.status = 'cancelled'
  return true
}
