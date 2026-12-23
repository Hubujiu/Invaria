// Syntax census only. Reads pinned projects and their blobs, never resource scopes or labels.
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {census as enumerate} from '../unseen/enumerate.mjs'
import {fetchMissing,inputOptions} from '../sources.mjs'

const local = fileURLToPath(import.meta.url)

export function census(projects,root) {
  // Use the same grammar and declarations as batch two. Only the batch ID differs.
  return enumerate(projects,root,'third')
}

if (process.argv[1]===local) {
  const {root,out,fetch} = inputOptions({fetch:{type:'boolean'}},import.meta.url)
  const projects = JSON.parse(readFileSync(join(out,'projects.json')))
  if (fetch) fetchMissing(projects,root)
  console.log(JSON.stringify(census(projects,root),null,2))
}
