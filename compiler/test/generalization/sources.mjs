// Shared Git and manifest access. No analyzers, project-specific rules or predictions.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync, lstatSync, mkdirSync, readFileSync} from 'node:fs'
import {devNull} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')

export function inputOptions(extra = {}, base = import.meta.url) {
  const here = dirname(fileURLToPath(base))
  const {values} = parseArgs({options: {root: {type: 'string'}, out: {type: 'string', default: here}, ...extra}})
  assert(values.root, 'Pass --root with the local directory of pinned Git repositories')
  return {...values, root: resolve(values.root), out: resolve(values.out)}
}

export function manifestReader(out) {
  const checksums = new Map()
  for (const line of readFileSync(join(out, 'SHA256SUMS'), 'utf8').trim().split(/\r?\n/)) {
    const [hash, file] = line.split(/\s+/)
    assert.match(hash, /^[0-9a-f]{64}$/)
    assert(file && !checksums.has(file), file)
    checksums.set(file, hash)
  }
  return file => {
    const bytes = readFileSync(join(out, file))
    assert.equal(digest(bytes), checksums.get(file), file)
    return JSON.parse(bytes)
  }
}

// Do not allow an enclosing Git process to redirect these operations to its own repository.
function gitEnvironment(network = false) {
  const env = {...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: network ? 'https' : ''}
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_OBJECT_DIRECTORY',
                     'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_INDEX_FILE', 'GIT_NAMESPACE', 'GIT_SHALLOW_FILE']) {
    delete env[key]
  }
  return env
}

function directory({repo, rev}, root) {
  assert.match(repo, /^[\w-]+\/[\w-][\w.-]*$/)
  assert.match(rev, /^[a-f0-9]{40}$/)
  return join(resolve(root), repo.split('/')[1])
}

// Read exact blobs only. Do not use the working tree, filters or partial-clone fallback.
export function sources(project, root) {
  const repo = directory(project, root)
  assert(existsSync(join(repo, '.git')), `Missing local Git repository ${repo}. Use a fresh --root with --fetch.`)
  const files = {}
  for (const [file, sha] of Object.entries(project.files)) {
    const bytes = execFileSync('git', ['--no-replace-objects', '-C', repo, 'cat-file', 'blob', project.rev + ':' + file], {
      env: gitEnvironment(), maxBuffer: 8 * 1024 * 1024,
    })
    assert.equal(digest(bytes), sha, file)
    files[file] = bytes.toString()
  }
  return files
}

// Preflight every existing path before starting a single new fetch. Never reinitialize a repository.
export function fetchMissing(projects, root) {
  const seen = new Set()
  const missing = []
  for (const project of projects) {
    const {repo, rev} = project
    const dest = directory(project, root)
    assert(!seen.has(dest), repo)
    seen.add(dest)
    const info = lstatSync(dest, {throwIfNoEntry: false})
    if (!info) missing.push({dest, repo, rev})
    else {
      assert(info.isDirectory() && lstatSync(join(dest, '.git'), {throwIfNoEntry: false}),
        `Refusing to change existing path ${dest}. Use an empty --root.`)
      sources(project, root)
    }
  }
  mkdirSync(root, {recursive: true})
  for (const {dest, repo, rev} of missing) {
    mkdirSync(dest, {mode: 0o700})
    const git = (...args) => execFileSync('git', ['--no-replace-objects', '-C', dest, '-c', 'core.hooksPath=' + devNull, ...args], {
      encoding: 'utf8', env: gitEnvironment(true),
    }).trim()
    git('init', '--quiet', '--template=')
    git('fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance',
        `https://github.com/${repo}.git`, rev)
    assert.equal(git('rev-parse', 'FETCH_HEAD^{commit}'), rev, repo)
    git('update-ref', 'refs/heads/pinned', rev, '')
  }
}
