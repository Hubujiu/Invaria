// The shared syntax census receives only pinned project files and selected types.
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {census as enumerate} from '../unseen/enumerate.mjs'
import {fetchMissing, inputOptions} from '../sources.mjs'

export function census(projects, root) {
  return enumerate(projects, root, 'fourth')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {root, out, fetch} = inputOptions({fetch: {type: 'boolean'}}, import.meta.url)
  const projects = JSON.parse(readFileSync(join(out, 'projects.json')))
  if (fetch) fetchMissing(projects, root)
  console.log(JSON.stringify(census(projects, root), null, 2))
}
