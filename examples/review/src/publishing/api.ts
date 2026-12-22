import { documents } from '../archive/data.ts'

/** 发布一份完成复核的文档。 */
export function Publish(id: string, text: string) {
  Save(id, text)
}

export function Save(id: string, text: string) {
  documents.set(id, text)
}
