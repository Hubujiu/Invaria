// Verify the frozen objects and syntax inventory without loading an analyzer or any labels.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {fetchMissing, inputOptions, manifestReader} from '../sources.mjs'
import {census} from './enumerate.mjs'

const suite = fileURLToPath(new URL('..', import.meta.url))
const options = inputOptions({fetch: {type: 'boolean'}, 'sites-only': {type: 'boolean'}}, import.meta.url)
const {root, out} = options
const read = manifestReader(out)
const plan = read('plan.json'), projects = read('projects.json')
const origins = read('origins.json'), sites = read('sites.json')
const scope = options['sites-only'] ? null : read('scope.json')
const previous = new Set(['', 'resources/', 'route-', 'delegate-', 'unseen/', 'third/'].flatMap(prefix =>
  JSON.parse(readFileSync(join(suite, prefix + 'projects.json'))).map(p => p.repo.toLowerCase())))
const keys = (obj, names) => assert.deepEqual(Object.keys(obj).sort(), names.split(' ').sort())
const unique = values => assert.equal(new Set(values).size, values.length)
const within = (value, [min, max]) => assert(value >= min && value <= max, String(value))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const oid = (kind, bytes) => createHash('sha1').update(kind + ' ' + bytes.length + '\0').update(bytes).digest('hex')
const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true})
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
Object.assign(gitEnv, {GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1'})

function checkedSources({repo, rev, files}, origin) {
  const directory = join(root, repo.split('/')[1])
  const git = (...args) => execFileSync('git', ['--no-replace-objects', '-C', directory, ...args],
    {env: gitEnv, maxBuffer: 8 * 1024 * 1024})
  keys(origin, 'repo url ref rev tree blobs')
  assert.equal(origin.repo, repo)
  assert.equal(origin.url, 'https://github.com/' + repo + '.git')
  assert.match(origin.ref, /^refs\/heads\/.+$/)
  assert.equal(origin.rev, rev)
  const commit = git('cat-file', 'commit', rev)
  assert.equal(oid('commit', commit), rev)
  assert.equal(commit.toString().split('\n')[0], 'tree ' + origin.tree)
  assert.equal(oid('tree', git('cat-file', 'tree', origin.tree)), origin.tree)
  const tree = new Map(git('ls-tree', '-r', '-z', rev).toString().split('\0').filter(Boolean).map(row => {
    const tab = row.indexOf('\t')
    return [row.slice(tab + 1), row.slice(0, tab).split(' ')]
  }))
  assert.deepEqual(Object.keys(origin.blobs), Object.keys(files))
  const lines = new Map()
  for (const [file, sha] of Object.entries(files)) {
    assert(!file.split('/').some(part => ['', '.', '..', '.git'].includes(part)))
    assert(tree.has(file), file)
    const [mode, kind, object] = tree.get(file)
    assert(['100644', '100755'].includes(mode))
    assert.equal(kind, 'blob')
    const bytes = git('cat-file', 'blob', object)
    assert.deepEqual(origin.blobs[file], {oid: object, bytes: bytes.length})
    assert.equal(oid(kind, bytes), object)
    assert.equal(digest(bytes), sha)
    lines.set(file, text.decode(bytes).split(/\r\n?|\n/))
  }
  return lines
}

// Second pass based on the layout of these fixed sources. Check full spans, roles and
// overloads without borrowing AST nodes or byte offsets from the shared syntax pass.
const indent = line => line.length - line.trimStart().length
function endOfBody(data, start, lang) {
  const column = indent(data[start])
  if (lang === 'py') {
    let end = start
    for (let j = start + 1; j < data.length; j++) {
      if (!data[j].trim() || data[j].trimStart().startsWith('#')) continue
      if (indent(data[j]) <= column) break
      end = j
    }
    return end
  }
  if (data[start].endsWith('}')) return start
  for (let j = start + 1; j < data.length; j++) {
    if (indent(data[j]) === column && data[j].trim() === '}') return j
  }
  assert.fail(data[start])
}

function declarations(file, data, lang, subjects) {
  const rows = []
  const add = (owner, name, role, start) => {
    const end = endOfBody(data, start, lang)
    rows.push({file, owner, name, role, line: start + 1, column: indent(data[start]) + 1,
      end: end + 1, endColumn: data[end].length + 1})
  }
  let owner, depth
  for (const [i, line] of data.entries()) {
    if (lang === 'go') {
      const method = /^func \(\w+\s+\*?(\w+)\)\s+([A-Z]\w*)\(/.exec(line)
      const factory = /^func ([A-Z]\w*)\([^)]*\)\s+\*?(\w+)\s*\{/.exec(line)
      if (method && subjects.includes(method[1])) add(method[1], method[2], 'method', i)
      if (factory && subjects.includes(factory[2])) add(factory[2], factory[1], 'factory', i)
      continue
    }
    const raw = line.trimStart()
    const type = /^(?:(?:export|default|public|final|sealed)\s+)*class\s+(\w+)/.exec(raw)
    if (type && subjects.includes(type[1])) {
      owner = type[1]
      depth = indent(line)
      continue
    }
    if (!owner || !raw || raw === '{' || raw.startsWith('#')) continue
    if (indent(line) <= depth) owner = null
    if (!owner || indent(line) !== depth + ({cs: 1, py: 4, ts: 2, js: 2, java: 4})[lang]) continue
    if (lang === 'py') {
      const name = /^(?:async\s+)?def\s+(\w+)\(/.exec(raw)?.[1]
      if (!name || (name.startsWith('_') && !/^__.*__$/.test(name))) continue
      const role = name === '__init__' ? 'constructor' : data[i - 1].trim() === '@property' ? 'getter' : 'method'
      add(owner, name, role, i)
    } else if (lang === 'js' || lang === 'ts') {
      const name = /^(?:(?:public|async|static)\s+)*(\w+)(?:<[^>]+>)?\s*\(/.exec(raw)?.[1]
      if (!name) continue
      let signature = i
      if (lang === 'ts' && raw.endsWith('(')) {
        while (++signature < data.length && !data[signature].trimStart().startsWith(')')) {}
        assert(signature < data.length)
      }
      if (data[signature].endsWith(';')) continue
      add(owner, name, name === 'constructor' ? 'constructor' : 'method', i)
    } else {
      const name = /^public\s+(?:[\w<>.,]+\s+)*(\w+)\s*\(/.exec(raw)?.[1]
      if (name) {
        let start = i
        if (lang === 'java') while (data[start - 1].trimStart().startsWith('@')) start--
        add(owner, name, name === owner ? 'constructor' : 'method', start)
      }
      if (lang !== 'cs') continue
      const property = /^public\s+\w+\s+(\w+)\s*\{/.exec(raw)?.[1]
      if (!property) continue
      for (let j = i + 1; j < data.length && indent(data[j]) > indent(line); j++) {
        const accessor = /^(get|set|init)\s*\{/.exec(data[j].trimStart())?.[1]
        if (accessor) add(owner, property, accessor === 'get' ? 'getter' : 'setter', j)
      }
    }
  }
  return rows
}

assert.equal(plan.cohort, 'fourth')
assert.equal(projects.length, sites.length)
assert.equal(projects.length, origins.length)
if (scope) assert.equal(projects.length, scope.length)
assert.deepEqual(projects.map(p => p.repo), plan.primary.map(p => p.repo))
within(projects.length, plan.repositories)
const languages = new Set(projects.map(p => p.lang))
assert(languages.size >= plan.minimumLanguages)
for (const lang of plan.requiredLanguages) assert(languages.has(lang))
unique(projects.map(p => p.repo.toLowerCase()))
unique(projects.map(p => p.repo.split('/')[1].toLowerCase()))
if (options.fetch) fetchMissing(projects, root)
const roles = Object.create(null)
let total = 0, pairs = 0, resources = 0, files = 0
for (const [i, p] of projects.entries()) {
  keys(p, 'repo rev cohort lang focus subjects files')
  keys(sites[i], 'repo rev cohort lang sites')
  assert(!previous.has(p.repo.toLowerCase()), p.repo)
  assert.equal(p.cohort, plan.cohort)
  assert.equal(p.lang, plan.primary[i].lang)
  for (const key of ['repo', 'rev', 'cohort', 'lang']) assert.equal(sites[i][key], p[key])
  const subjects = Object.values(p.subjects).flat()
  assert.deepEqual(Object.keys(p.subjects), p.focus)
  assert.deepEqual(subjects, plan.primary[i].types)
  const sources = checkedSources(p, origins[i])
  files += sources.size
  const rows = sites[i].sites
  unique(rows.map(s => JSON.stringify([s.file, s.line, s.column])))
  const audit = []
  for (const [file, data] of sources) audit.push(...declarations(file, data, p.lang, subjects))
  assert.deepEqual(rows, audit, p.repo)
  for (const {role} of rows) roles[role] = (roles[role] ?? 0) + 1
  total += rows.length
  if (scope) {
    const group = scope[i]
    keys(group, 'repo rev resources')
    assert.deepEqual([group.repo, group.rev], [p.repo, p.rev])
    const targets = Object.values(group.resources)
    resources += targets.length
    for (const t of targets) {
      keys(t, 'storage subjects evidence')
      assert(['file', 'directory', 'memory'].includes(t.storage))
      assert(t.subjects.length && t.subjects.every(name => subjects.includes(name)))
      unique(t.subjects)
      assert(t.evidence.length)
      for (const point of t.evidence) {
        keys(point, 'file line end')
        const {file, line, end} = point
        assert(sources.has(file))
        assert(Number.isInteger(line) && Number.isInteger(end))
        assert(line >= 1 && line <= end && end <= sources.get(file).length)
        assert(sources.get(file).slice(line - 1, end).every(s => s.trim()))
      }
    }
    for (const row of rows) {
      const n = targets.filter(t => t.subjects.includes(row.owner)).length
      within(n, [1, 3])
      pairs += n
    }
  }
}
within(total, plan.interval)
assert.deepEqual(census(projects, root), sites)
console.log(JSON.stringify({projects: projects.length, languages: languages.size, files, sites: total,
  roles, ...(scope && {resources, pairs})}))
