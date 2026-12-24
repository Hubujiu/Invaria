import { isUtf8 } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ensure, hash } from './util.mjs'

const MiB = 1024 * 1024
const excluded = /^(?:\.git|\.invaria|\.env(?:\..*)?|node_modules|__pycache__)$/i
const safePart = part => part && part !== '.' && part !== '..' && !excluded.test(part) &&
  !/[\x00-\x1f\x7f\\:]/.test(part) && part.trim() === part

export function scope(src = 'src') {
  const roots = src.split(',').sort()
  ensure(roots.length <= 64 && (roots.length === 1 || !roots.includes('.')),
    'INVALID_SCOPE', 'Select at most 64 paths or use . alone')
  for (const [i, name] of roots.entries()) {
    const parts = name.split('/')
    ensure(name === '.' || (parts.length <= 80 && parts.every(safePart)),
      'INVALID_SCOPE', 'Expected a relative file or directory: ' + name)
    ensure(!roots.slice(0, i).some(p => p === name || name.startsWith(p + '/')),
      'INVALID_SCOPE', 'Duplicate or overlapping paths: ' + name)
  }
  return roots
}

function readDisk(root, roots, {selected, reserve, add}) {
  function visit(file) {
    const full = path.join(root, file)
    const stat = fs.lstatSync(full)
    if (stat.isDirectory()) {
      ensure(file.split('/').length < 80, 'SOURCE_LIMIT', 'Directory nesting exceeds 80')
      for (const bytes of fs.readdirSync(full, {encoding: 'buffer'})) {
        const name = bytes.toString()
        if (excluded.test(name)) continue
        ensure(isUtf8(bytes) && safePart(name), 'INVALID_SOURCE', 'Unsupported filename in ' + file)
        visit(file === '.' ? name : file + '/' + name)
      }
      return
    }
    if (!selected(file)) return
    ensure(stat.isFile(), 'INVALID_SOURCE', 'Not a regular file. Narrow --src or use --exclude: ' + file)
    reserve(file, stat.size)
    const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const sameFile = () => {
        const now = fs.fstatSync(fd)
        ensure(now.isFile() && now.dev === stat.dev && now.ino === stat.ino &&
          now.size === stat.size && now.ctimeMs === stat.ctimeMs && now.mtimeMs === stat.mtimeMs,
          'SOURCE_CHANGED', 'Source changed during read: ' + file)
      }
      sameFile()
      const bytes = Buffer.allocUnsafe(stat.size)
      for (let pos = 0; pos < bytes.length;) {
        const n = fs.readSync(fd, bytes, pos, bytes.length - pos, null)
        ensure(n, 'SOURCE_CHANGED', 'Short read: ' + file)
        pos += n
      }
      sameFile()
      add(file, bytes)
    } finally { fs.closeSync(fd) }
  }
  for (const file of roots) {
    let current = root
    for (const part of file.split('/')) {
      current = path.join(current, part)
      const stat = fs.lstatSync(current, {throwIfNoEntry: false})
      if (!stat) break // A selected path can be added or deleted between revisions.
      ensure(!stat.isSymbolicLink(), 'INVALID_SOURCE', 'Symbolic link in path: ' + file)
      if (current === path.join(root, file)) visit(file)
    }
  }
}

// Read Git objects without a checkout, working-tree filters, submodules or lazy fetches.
function readGit(root, roots, {selected, reserve, add}, ref) {
  const env = {...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: ''}
  for (const name of ['GIT_DIR','GIT_COMMON_DIR','GIT_WORK_TREE','GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES','GIT_INDEX_FILE','GIT_NAMESPACE','GIT_SHALLOW_FILE']) delete env[name]
  function git(args, input) {
    try {
      return execFileSync('git', ['--no-replace-objects', '--literal-pathspecs', '-C', root, ...args],
        {env, input, timeout: 60000, maxBuffer: 32 * MiB, stdio: ['pipe', 'pipe', 'pipe']})
    } catch {
      ensure(false, 'GIT_ERROR', 'Cannot read local Git objects for ' + ref + ' (' + args[0] + ')')
    }
  }
  ensure(/^[\w./@][\w./@~^+-]*$/.test(ref), 'INVALID_REF', 'Expected a local Git revision')
  const revision = git(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).toString().trim()
  const tree = git(['ls-tree', '-rlz', revision, '--', ...roots])
  ensure(isUtf8(tree), 'INVALID_SOURCE', 'Expected UTF-8 Git paths')
  const blobs = []
  for (const row of tree.toString().split('\0')) {
    if (!row) continue
    const [header, file] = row.split('\t')
    const parts = file.split('/')
    if (parts.some(part => excluded.test(part)) || !selected(file)) continue
    const [mode, type, oid, count] = header.split(/ +/)
    ensure(/^100(644|755)$/.test(mode) && type === 'blob' && row.split('\t').length === 2 &&
      parts.every(safePart), 'INVALID_SOURCE', 'Unsupported Git entry. Narrow --src or use --exclude: ' + file)
    const size = Number(count)
    reserve(file, size)
    blobs.push({file, oid, size})
  }
  // Only object identifiers enter the batch protocol. Contents are length-delimited.
  for (let start = 0; start < blobs.length;) {
    let end = start, bytes = 0
    while (end < blobs.length && (bytes += blobs[end].size + 128) <= 16 * MiB) end++
    const batch = blobs.slice(start, end)
    const data = git(['cat-file', '--batch'], batch.map(b => b.oid + '\n').join(''))
    let pos = 0
    for (const {file, oid, size} of batch) {
      const newline = data.indexOf(10, pos)
      ensure(newline >= 0 && data.toString('ascii', pos, newline) === oid + ' blob ' + size &&
        data[newline + 1 + size] === 10, 'GIT_ERROR', 'Invalid Git object: ' + file)
      add(file, data.subarray(newline + 1, newline + 1 + size))
      pos = newline + 2 + size
    }
    ensure(pos === data.length, 'GIT_ERROR', 'Trailing Git object data')
    start = end
  }
  return revision
}

// Encode the complete digest in 44 characters. File hashes remain hexadecimal for sha256sum.
export function snapshotId({revision, roots, include, exclude, files}) {
  return hash(JSON.stringify({version: 1, revision, roots, include, exclude, files}), 'base64')
}

export function snapshot(root, {src, ref, include, exclude, snapshot: expected}, allowEmpty = false) {
  const roots = scope(src)
  const selected = file => (!include || path.posix.matchesGlob(file, include)) &&
    (!exclude || !path.posix.matchesGlob(file, exclude))
  let count = 0, total = 0, binary = 0
  const entries = new Map()
  function reserve(file, size) {
    ensure(file.length <= 2048 && file.split('/').length <= 80 && Number.isSafeInteger(size) &&
      size >= 0 && size <= 12 * MiB, 'SOURCE_LIMIT', 'Invalid path or file over 12 MiB: ' + file)
    ensure(++count <= 10000 && (total += size) <= 64 * MiB, 'SOURCE_LIMIT',
      'Over 10,000 files or 64 MiB. Narrow --src.')
  }
  function add(file, bytes) {
    const text = isUtf8(bytes) && !bytes.includes(0) ? bytes.toString() : null
    if (text === null) binary++
    entries.set(file, {file, bytes: bytes.length, sha: hash(bytes), text})
  }
  const revision = (ref ? readGit : readDisk)(root, roots, {selected, reserve, add}, ref)
  const files = [...entries.keys()].sort()
  const missing = roots.filter(p => p !== '.' && !files.some(f => f === p || f.startsWith(p + '/')))
  const id = snapshotId({revision, roots, include, exclude, files: files.map(f => [f, entries.get(f).sha])})
  ensure(!expected || expected === id, 'STALE_SNAPSHOT', 'Scope or source changed. Collect the evidence again.')
  ensure(files.length || allowEmpty, 'EMPTY_SCOPE', 'No files. Check --root and --src (default src, use . for the whole project).')
  const meta = {snapshot: id, revision, include, exclude, ...(binary && {binary}), ...(missing.length && {missing})}
  return {meta, roots, files, entries, total}
}
