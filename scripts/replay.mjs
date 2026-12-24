// Score frozen AI answers. This script never generates or corrects a prediction.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { invoke } from '../src/tools.mjs'
import { snapshotId } from '../src/snapshot.mjs'
import { hash } from '../src/util.mjs'

const {values: {root}} = parseArgs({options: {root: {type: 'string'}}})
const load = file => readFileSync(new URL('../docs/' + file, import.meta.url))
const folder = 'gate/evidence/release-holdout/'
const reviewed = JSON.parse(load('evaluation/ai-review.json'))
const expected = Object.fromEntries(load(folder + 'SHA256SUMS').toString().trim().split('\n').map(line => {
  const [digest, file] = line.split(/\s+/)
  return [file, digest]
}))
function original(file) {
  const bytes = load(folder + file)
  assert.equal(hash(bytes), expected[file], file)
  return JSON.parse(bytes)
}
const {samples} = original('plan.json')
const projects = original('projects.json')
const sites = original('sites.json')
const references = [original('vote-A.json'), original('vote-B.json')]
const prior = JSON.parse(load('gate/evidence/generalization/architecture-v1/holdout/exclusions.json')).holdout.byDirection
const directions = ['read','write']
const labels = {direct:'yes', indirect:'yes', both:'yes', none:'no', initial:'initial', unknown:'unknown'}
const results = Object.fromEntries(directions.map(d => [d, {
  positive: 0, negative: 0, initial: 0, unknown: 0, priorStatic: prior[d].yes.confirmed,
  priorCandidate: prior[d].yes.candidate, matchedPositive: 0, matchedNegative: 0
}]))
const errors = []
let entries = 0, checkedCitations = 0
for (const data of [samples, projects, sites, ...references, reviewed]) assert.equal(data.length, 4)

for (const [i, {repo, lang, rev, focus: [file], files}] of projects.entries()) {
  const {member, declaration, rows, snapshot} = reviewed[i]
  assert.deepEqual(samples[i], [repo, lang, file, projects[i].subjects[file][0], member])
  assert.equal(reviewed[i].repo, repo)
  assert.deepEqual([sites[i].repo, sites[i].rev, rows.length], [repo, rev, sites[i].sites.length])
  assert.equal(snapshot, snapshotId({revision:rev,roots:[file],files:[[file,files[file]]]}))
  for (const vote of references) {
    const entry = vote[i]
    assert.deepEqual([entry.repo,entry.field,entry.line,entry.rows.length],[repo,member,declaration,rows.length])
  }
  const claims = rows.map((row,j) => {
    const {name, line} = sites[i].sites[j]
    assert.equal(row.line, line)
    assert.ok(row.reason.trim() && row.evidence.length)
    const votes = references.map(data => data[i].rows[j])
    for (const v of votes) assert.deepEqual([v.name, v.line], [name, line])
    for (const direction of directions) {
      const score = results[direction]
      const [a,b] = votes.map(v => labels[v[direction]])
      assert.ok(a && a === b, 'Review the reference disagreement before scoring')
      if (a === 'yes') score.positive++
      else if (a === 'no') score.negative++
      else score[a]++
      if (row[direction] !== a) errors.push({repo,line,name,direction,expected:a,actual:row[direction]})
      else if (a === 'yes') score.matchedPositive++
      else if (a === 'no') score.matchedNegative++
    }
    return {layer:'L2', text:row.reason, evidence:[declaration,...row.evidence].map(n => file + ':' + n)}
  })
  entries += claims.length
  if (root) {
    const dir = join(root, repo.split('/')[1])
    const args = {src:file, ref:rev, snapshot}
    const inventory = invoke('files', {...args, hashes:true}, dir)
    assert.equal(inventory.total, 1)
    assert.equal(inventory.items[0].sha256, files[file])
    const check = invoke('verify', {...args, question:member, claims, unknowns:[], show:true}, dir)
    assert.ok(check.items[0].source.includes(member))
    checkedCitations += check.citations
  }
}
assert.equal(entries,47)
for (const d of directions) {
  assert.equal(results[d].positive, prior[d].yes.total)
  assert.equal(results[d].negative, prior[d].no.total)
}
console.log(JSON.stringify({mode:'frozen AI review', entries, results, checkedCitations, errors},null,2))
if (errors.length) process.exitCode = 1
