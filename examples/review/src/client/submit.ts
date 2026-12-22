import * as actions from '../publishing/api.ts'

/** 根据外部选择的动作提交文档。 */
export function Submit(op: keyof typeof actions) {
  return actions[op]('note', 'draft')
}
