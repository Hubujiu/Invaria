import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

export const hash = text => createHash('sha256').update(text).digest('hex')
export const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
export const json = value => JSON.stringify(value, null, 2) + '\n'
export const config = 'invaria.json'
export const analysisFile = 'invaria.analysis.json'
export const proofFile = 'invaria.proofs.json'
export const testDir = 'invaria.tests'
const MiB = 1024 * 1024
export const limits = Object.freeze({files: 10000, file: 12*MiB, config: MiB, bytes:64*MiB, depth:80})
const settings=[config,analysisFile,'guide.json',proofFile]
export const safePart=s=>/^[\p{L}\p{N}\p{M}_.-]+$/u.test(s) && !['.','..','.git'].includes(s.toLowerCase())

// Source positions are one-based UTF-16 coordinates. Keep one checkpoint per
// 128 lines and one hot block per file, including the final empty line. This
// bounds memory on short generated lines and avoids repeatedly splitting text.
export function lineIndex(text) {
  const size=128, checkpoints=[0], breaks=/\r\n?|\n/g
  let count=1
  while(breaks.test(text)) if(count++%size===0)checkpoints.push(breaks.lastIndex)
  let block=-1, rows
  function span(line) {
    if (!Number.isSafeInteger(line) || line<1 || line>count) throw Error('Source line out of range')
    const page=Math.floor((line-1)/size)
    if (page!==block) {
      block=page
      rows=[]
      breaks.lastIndex=checkpoints[page]
      const limit=Math.min(size,count-page*size)
      for(let i=0;i<limit;i++) {
        const begin=breaks.lastIndex
        rows.push({begin,stop:breaks.exec(text)?.index??text.length})
      }
    }
    return rows[(line-1)%size]
  }
  return {count,span}
}

// Source selection is an argument of the trusted invocation. Never let a
// candidate policy remove directories from the baseline scan.
export function sourceDirectories(value='src') {
  const dirs=Array.isArray(value)?[...value]:typeof value==='string'?value.split(','):[]
  if(!dirs.length || dirs.length>64) throw Error('Expected 1..64 source directories')
  for(const d of dirs) {
    if(typeof d!=='string'||!d || d.length>1024 || d.split('/').length>=limits.depth ||
        !d.split('/').every(safePart)|| d.startsWith('-') ||
        [...settings,testDir,'.invaria','node_modules'].includes(d.split('/')[0]))
      throw Error('Invalid source directory')
  }
  dirs.sort(compare)
  for(let i=0;i<dirs.length;i++)
    if(dirs.slice(0,i).some(k=>dirs[i]===k || dirs[i].startsWith(k+'/')))
      throw Error('Duplicate or overlapping source directory: '+dirs[i])
  return dirs
}

// Apply the same envelope before opening working files or asking Git for blobs.
// Unsupported input is an error. Never shorten a snapshot to make it fit.
function budget(dirs) {
  let bytes = 0, entries = 0
  return function reserve(file, size) {
    if (!Number.isSafeInteger(size) || size < 0) throw Error('Invalid byte size for ' + file)
    if (++entries > limits.files || (bytes += size) > limits.bytes)
      throw Error('Snapshot exceeds 10,000 files or 64 MiB. Split by analysis root.')
    if (file.split('/').length > limits.depth || file.length > 2048)
      throw Error('Snapshot path exceeds limits')
    if (file.startsWith(testDir+'/') || dirs.some(d=>file.startsWith(d+'/'))) {
      if (!file.split('/').every(safePart))
        throw Error('Unsupported snapshot path or encoding: ' + file)
      if (size > (file.startsWith(testDir+'/') ? limits.config : limits.file))
        throw Error((file.startsWith(testDir+'/')?'Verifier file exceeds 1 MiB: ':'Source file exceeds 12 MiB: ') + file)
    } else if (!settings.includes(file) || size > limits.config) {
      throw Error('Unexpected file or configuration exceeds 1 MiB: ' + file)
    }
  }
}

function decode(bytes) {
  return new TextDecoder('utf8', { fatal: true }).decode(bytes)
}

function git(root, args, input) {
  return execFileSync('git', ['--no-replace-objects', '-C', root, ...args], {
    maxBuffer: 32 * MiB, timeout:60000, input, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' }
  })
}

function readTree(root, ref, dirs) {
  const reserve = budget(dirs)
  const revision = git(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).toString().trim()
  // Read blobs directly, without a checkout, Git filters or PR-controlled build steps.
  const tree = decode(git(root, ['ls-tree', '-rlz', revision, '--', ...dirs, testDir, ...settings]))
  const objects = tree.split('\0').filter(Boolean).map(row => {
    const [header, file] = row.split('\t')
    const [mode, type, oid, size] = header.split(/ +/)
    if (!/^100(644|755)$/.test(mode) || type !== 'blob' || !/^\d+$/.test(size) || row.split('\t').length !== 2)
      throw Error('Unsupported Git entry ' + file)
    reserve(file,Number(size))
    return {file, oid, size:Number(size)}
  })
  // Batch by byte size instead of spawning a new Git process per source file.
  // Only Git object IDs go into the protocol. Source bytes are length-delimited.
  const entries = []
  for (let start = 0; start < objects.length;) {
    let end = start, bytes = 0
    while (end < objects.length && bytes < 16 * 1024 * 1024) {
      const next = objects[end].size + 128
      if (end > start && bytes + next > 16 * 1024 * 1024) break
      bytes += next
      end++
    }
    const batch = objects.slice(start,end)
    const data = git(root, ['cat-file','--batch'], batch.map(x=>x.oid+'\n').join(''))
    let pos = 0
    for (const {file,oid,size} of batch) {
      const newline = data.indexOf(10,pos)
      if (newline < 0 || data.toString('ascii',pos,newline) !== oid+' blob '+size || data[newline+1+size] !== 10)
        throw Error('Unexpected Git object for ' + file)
      entries.push([file, decode(data.subarray(newline+1,newline+1+size))])
      pos = newline+2+size
    }
    if (pos !== data.length) throw Error('Trailing data in Git object stream')
    start = end
  }
  return { revision, entries }
}

function readDisk(root, dirs) {
  const entries = []
  const reserve = budget(dirs)
  function visit(file,source=false) {
    const full = path.join(root, file)
    const st = fs.lstatSync(full, { throwIfNoEntry: false })
    if (!st) {
      if (source && !dirs.includes(file)) throw Error('Source changed during snapshot: ' + file)
      return
    }
    if (st.isDirectory() && source) {
      if (file.split('/').length >= limits.depth) throw Error('Snapshot path exceeds limits')
      for (const item of fs.readdirSync(full,{encoding:'buffer'}).sort(Buffer.compare)) {
        const name = item.toString('utf8')
        if (!Buffer.from(name).equals(item)) throw Error('Unsupported snapshot path encoding')
        visit(file + '/' + name,true)
      }
    } else if (st.isFile()) {
      reserve(file,st.size)
      const fd=fs.openSync(full,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      try {
        const current=fs.fstatSync(fd)
        if (!current.isFile() || current.dev!==st.dev || current.ino!==st.ino || current.size!==st.size)
          throw Error('Source changed during snapshot: ' + file)
        const bytes=Buffer.allocUnsafe(st.size+1)
        let n=0
        while (n<bytes.length) {
          const count=fs.readSync(fd,bytes,n,bytes.length-n,null)
          if (!count) break
          n+=count
        }
        const after=fs.fstatSync(fd)
        if (n!==st.size || after.ctimeMs!==st.ctimeMs || after.mtimeMs!==st.mtimeMs)
          throw Error('Source changed during snapshot: ' + file)
        entries.push([file,decode(bytes.subarray(0,n))])
      } finally { fs.closeSync(fd) }
    }
    else throw Error('Unsupported file or symbolic link ' + file)
  }
  for(const dir of dirs) {
    let current=root
    for(const part of dir.split('/').slice(0,-1)) {
      current=path.join(current,part)
      if(!fs.lstatSync(current).isDirectory()) throw Error('Invalid source ancestor or symbolic link: '+part)
    }
    visit(dir,true)
  }
  for (const name of settings) visit(name)
  if(fs.lstatSync(path.join(root,testDir), {throwIfNoEntry:false}))visit(testDir,true)
  return { entries }
}

export function snapshot(root, ref, roots) {
  const dirs=sourceDirectories(roots)
  const { revision, entries } = ref ? readTree(root, ref, dirs) : readDisk(root,dirs)
  entries.sort(([a], [b]) => compare(a, b))
  const sources = {}, tests = {}
  for (const [file, text] of entries) {
    if (settings.includes(file)) continue
    if (text.includes('\0'))
      throw Error('Unsupported snapshot path or encoding: ' + file)
    if(file.startsWith(testDir+'/')) tests[file]=text
    else sources[file] = text
  }
  const names=Object.keys(sources)
  for(const dir of dirs)if(!names.some(f=>f.startsWith(dir+'/')))throw Error('No source in '+dir+'/')
  const files = Object.fromEntries(entries)
  const custom=dirs.length!==1 || dirs[0]!=='src'
  const digest=hash(JSON.stringify(custom?[dirs,entries]:entries))
  return { revision,digest,...(custom?{sourceRoots:dirs}:{}),sources,policy:files[config],analysis:files[analysisFile],guide:files['guide.json'],
    ...(Object.keys(tests).length?{tests}:{}), ...(files[proofFile]===undefined?{}:{proofs:files[proofFile]}) }
}

// JSON.parse validates syntax but keeps only the last occurrence of a key.
// Compare decoded key names at each object depth, including unicode escapes.
export function strictJSON(text, file=config) {
  const value = JSON.parse(text)
  const stack = []
  for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}\[\]]/g)) {
    if (token === '{' || token === '[') stack.push(new Set())
    else if (token === '}' || token === ']') stack.pop()
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0,-1))
      if (stack.at(-1).has(key)) throw Error(file+' — duplicate JSON key ' + JSON.stringify(key))
      stack.at(-1).add(key)
    }
  }
  return value
}
