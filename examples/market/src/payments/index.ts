import { open, discard } from './intents.ts'

/** 开放支付。只创建本地支付意向，不实际扣款。 */
export function authorize(id: string, accepted: boolean, amount: number) {
  if (!accepted) return false
  open(id, amount)
  return true
}

/** 关闭支付。取消后清除未使用的支付意向。 */
export function voidPayment(id: string) {
  return discard(id)
}
