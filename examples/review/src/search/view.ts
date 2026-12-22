import { documents } from '../archive/data.ts'

/** 查看已发布的文档。 */
export function View(id: string) {
  return documents.get(id)
}
