// Enumerate declarations only. The resource scope stays outside this process.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {census as resourceCensus} from '../resources/enumerate.mjs'
import {fetchMissing, inputOptions, sources} from '../sources.mjs'

export function census(projects, root, batch='unseen') {
  return projects.map(project => {
    const {repo, rev, cohort, lang, subjects, focus} = project
    assert.equal(cohort, batch)
    assert.equal(new Set(focus).size, focus.length)
    assert.deepEqual(new Set(Object.keys(subjects)), new Set(focus))
    if (['js', 'ts', 'py'].includes(lang)) return resourceCensus([project], root)[0]
    assert(['go', 'java', 'cs'].includes(lang))
    const files = sources(project, root)
    const helper = fileURLToPath(new URL('./enumerate.py', import.meta.url))
    const sites = focus.flatMap(file => {
      const rows = JSON.parse(execFileSync(process.env.INVARIA_PYTHON || 'python3', ['-I', '-B', '-S', helper], {
        input: JSON.stringify({lang, file, text: files[file], subjects: subjects[file]}),
      }))
      assert.deepEqual(new Set(rows.map(s => s.owner)), new Set(subjects[file]), file)
      return rows
    })
    return {repo, rev, cohort, lang, sites}
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {root, out, fetch} = inputOptions({fetch: {type: 'boolean'}}, import.meta.url)
  const projects = JSON.parse(readFileSync(join(out, 'projects.json')))
  if (fetch) fetchMissing(projects, root)
  console.log(JSON.stringify(census(projects, root), null, 2))
}
