import { Submit } from './submit.ts'
import { publicAction } from './settings.ts'

/** 外部请求必须先通过动作检查。 */
export function Guard(op: string, id: string, text: string) {
  if (op === publicAction) Submit(op, id, text)
}
