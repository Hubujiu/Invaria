import * as actions from '../publishing/api.ts'

export function Submit(op: keyof typeof actions, id: string, text: string) {
  return actions[op](id, text)
}
