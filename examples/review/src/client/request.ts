import { Publish } from '../publishing/api.ts'

/** 发布欢迎页。 */
export function Welcome() {
  Publish('intro', 'Hello')
}
