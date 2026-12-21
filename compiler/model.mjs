// Pipeline composition only. The architecture compiler accepts verified facts,
// never a language front end, a working directory or an executable from a PR.
import { extract } from './facts.mjs'
import { project } from './architecture.mjs'
export { draft } from './architecture.mjs'

export function compile(input, facts = extract(input.sources, input.analysis,input.sourceRoots), baseline) {
  return project(input, facts, baseline)
}
