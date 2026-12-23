// Validate the frozen population without consulting any predictions.
import assert from 'node:assert/strict'
import {fetchMissing, inputOptions, manifestReader, sources} from '../sources.mjs'
import {census} from './enumerate.mjs'

const groups = ['unseen','third','fourth']
const flags = Object.fromEntries([...groups,'fetch','sites-only'].map(key=>[key,{type:'boolean'}]))
const options = inputOptions(flags,import.meta.url)
const selected = groups.filter(id=>options[id])
assert(selected.length<=1)
const {root, out} = options
const read = manifestReader(out)
const projects = read('projects.json')
if (options.fetch) fetchMissing(projects, root)
const enumerate = selected.length ? (await import('../'+selected[0]+'/enumerate.mjs')).census : census
const batches = enumerate(projects, root)
assert.deepEqual(batches, read('sites.json'))
const count = batches.reduce((n, batch) => n + batch.sites.length, 0)
console.log(`resources: ${projects.length} projects, ${count} entries verified`)

const covers = (outer, inner) =>
  outer.file === inner.file && outer.line <= inner.line && inner.end <= outer.end

function checkReference(project, {sites}, scope, reference) {
  for (const key of ['repo', 'rev']) assert.equal(scope[key], project[key], key)
  for (const key of ['repo', 'rev', 'lang', 'cohort']) assert.equal(reference[key], project[key], key)
  const files = sources(project, root)
  const lines = Object.fromEntries(Object.entries(files).map(([f, text]) => [f, text.replace(/\n$/, '').split('\n')]))

  function range({file, line, end}) {
    assert(Object.hasOwn(lines, file), file)
    assert(Number.isInteger(line) && Number.isInteger(end) && 1 <= line && line <= end && end <= lines[file].length,
      `${file}:${line}-${end}`)
  }

  const resources = Object.entries(scope.resources)
  for (const [id, resource] of resources) {
    assert(resource.evidence.length && resource.subjects.length, id)
    resource.evidence.forEach(range)
    for (const subject of resource.subjects) assert(sites.some(s => s.owner === subject), subject)
  }
  const pairs = sites.flatMap(({owner}, site) => {
    const selected = resources.filter(([, r]) => r.subjects.includes(owner))
    assert(selected.length, owner)
    return selected.map(([resource]) => ({site, resource}))
  })
  assert.deepEqual(reference.rows.map(({site, resource}) => ({site, resource})), pairs, project.repo)
  for (const row of reference.rows) {
    const {file, line, end} = sites[row.site]
    assert.deepEqual(row.evidence[0], {file, line, end})
    row.evidence.forEach(range)
    assert(row.reason.trim())
    const cited = point => {
      range(point)
      assert(row.evidence.some(ref => covers(ref, point)), `Uncited operation ${point.file}:${point.line}`)
    }
    if (row.initializes) {
      assert.equal(row.write, 'none')
      assert(['factory', 'constructor'].includes(sites[row.site].role))
      assert.equal(scope.resources[row.resource].storage, 'memory')
    }
    assert.equal(Boolean(row.boundary?.length), row.read === 'unknown' || row.write === 'unknown')
    for (const point of row.boundary ?? []) cited(point)
    for (const axis of ['read', 'write']) {
      const value = row[axis]
      const modes = new Set()
      for (const point of row[axis + 'At']) {
        cited(point)
        assert(['direct', 'indirect'].includes(point.mode))
        if (point.mode === 'direct') assert(covers(sites[row.site], point))
        modes.add(point.mode)
      }
      if (!modes.size) assert(value === 'none' || value === 'unknown')
      else assert.equal(value, modes.size === 2 ? 'both' : [...modes][0])
    }
  }
}

if (!options['sites-only']) {
  const scopes = read('scope.json')
  const refs = read('resources-reference.json')
  assert.equal(scopes.length, projects.length)
  assert.equal(refs.length, projects.length)
  projects.forEach((p, i) => checkReference(p, batches[i], scopes[i], refs[i]))
  console.log('Resource scope, entry coverage, operation and evidence locations verified')
}
