import { documents } from '../archive/data.ts'

/** 发布文档前先检查正文。 */
export function Publish(id: string, text: string) {
  if (text.length > 0) Save(id, text)
}

export function Save(id: string, text: string) {
  documents.set(id, text)
}
