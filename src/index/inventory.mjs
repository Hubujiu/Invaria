import fs from 'node:fs'
import path from 'node:path'
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { ensure, hash } from '../util.mjs'

const MiB = 1024 * 1024
const maxFile = 12 * MiB
const reserved = /^(?:\.git|\.invaria|\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.ssh|\.gnupg|id_(?:rsa|ed25519)|.*\.(?:key|pem|pfx|p12))$/i
const excluded = new Set(['.git','.invaria','node_modules','__pycache__'])
const gitEnv = {
  PATH:process.env.PATH, GIT_NO_LAZY_FETCH:'1', GIT_ALLOW_PROTOCOL:'', GIT_OPTIONAL_LOCKS:'0',
  GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0',LC_ALL:'C'
}

function git(root, args, input) {
  try {
    return execFileSync('git',['--no-replace-objects','--literal-pathspecs','-C',root,
      '-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null', ...args],
      {env:gitEnv, input, maxBuffer:128*MiB,timeout:90000,stdio:['pipe','pipe','pipe']})
  } catch {
    ensure(false,'GIT_ERROR','Cannot read complete local repository ('+args[0]+')')
  }
}

export function revision(root, ref) {
  ensure(/^[\w./@][\w./@~^+-]*$/.test(ref),'INVALID_REF','Expected local commit or reference')
  return git(root,['rev-parse','--verify','--end-of-options',ref+'^{commit}']).toString().trim()
}

function paths(buf) {
  ensure(isUtf8(buf) && (!buf.length || buf.at(-1) === 0),'INVALID_SOURCE','Expected complete UTF-8 Git paths')
  return buf.toString().split('\0').slice(0,-1)
}

function record(file, mode, bytes, oid = null, issue = null) {
  const parts = file.split('/')
  ensure(file && !parts.some(p=>!p || p === '..' || p === '.' || p.includes('\\')) &&
    Number.isSafeInteger(bytes) && bytes >= 0,'INVALID_SOURCE','Unsafe path or length')
  issue ??= mode === '120000' ? 'link' : mode === '160000' ? 'submodule' :
    parts.some(p=>reserved.test(p)) ? 'restricted' : bytes > maxFile ? 'size' : null
  return {file,mode,bytes,oid,issue,sha:issue ? hash(JSON.stringify([file,mode,bytes,oid,issue])) : null,text:null}
}

function load(entry, bytes, prior, verifyOnly) {
  entry.sha = hash(bytes)
  // Always hash the bytes. Only new content needs a UTF-8 string and classification.
  if (verifyOnly || (prior?.sha === entry.sha && prior.mode === entry.mode)) return
  if (bytes.includes(0) || !isUtf8(bytes)) entry.issue = 'binary'
  else if (bytes.length < 1024 && bytes.toString().startsWith('version https://git-lfs.github.com/spec/v1\n')) entry.issue = 'lfs'
  else entry.text = bytes.toString()
}

function tree(root, rev, previous) {
  const rows = paths(git(root,['ls-tree','-rlz','--full-tree',rev]))
  const entries = [], pending = []
  for (const row of rows) {
    const tab = row.indexOf('\t')
    const [mode, type, oid, count] = row.slice(0,tab).split(/ +/)
    ensure(tab > 0 && (/^100(644|755)$|^120000$/.test(mode) && type === 'blob' ||
      mode === '160000' && type === 'commit'),'INVALID_SOURCE','Invalid Git entry')
    const entry = record(row.slice(tab+1),mode,count === '-' ? 0 : Number(count),oid)
    entries.push(entry)
    const old = previous.get(entry.file)
    if (!entry.issue && old?.oid === oid && old.mode === mode) {
      entry.reused = true
      entry.sha = old.sha
    } else if (!entry.issue) pending.push(entry)
  }
  for (let start=0; start<pending.length;) {
    let end=start, length=0
    while (end<pending.length && (length+=pending[end].bytes+128) <= 16*MiB) end++
    const chunk = pending.slice(start,end)
    const b = git(root,['cat-file','--batch'],chunk.map(e=>e.oid+'\n').join(''))
    let i = 0
    for (const e of chunk) {
      const nl = b.indexOf(10,i)
      ensure(nl >= 0 && b.toString('ascii',i,nl) === e.oid+' blob '+e.bytes && b[nl+1+e.bytes] === 10,
        'GIT_ERROR','Invalid length-delimited blob')
      load(e,b.subarray(nl+1,nl+1+e.bytes))
      i = nl+2+e.bytes
    }
    ensure(i === b.length,'GIT_ERROR','Trailing Git batch data')
    start = end
  }
  return entries
}

function localFiles(root, ignored, previous, verifyOnly) {
  const entries = []
  if (fs.lstatSync(path.join(root,'.git'),{throwIfNoEntry:false})) {
    const names = new Map()
    for (const row of paths(git(root,['ls-files','--stage','--cached','-z']))) {
      const tab = row.indexOf('\t')
      const [mode,oid,stage] = row.slice(0,tab).split(' ')
      ensure(stage === '0','UNMERGED','Resolve the unmerged index before checking')
      names.set(row.slice(tab+1),{mode,oid})
    }
    for (const file of paths(git(root,['ls-files','--others','--exclude-standard','-z']))) {
      if (file.endsWith('/')) ignored.push({path:file,reason:'nested-repository'})
      else if (!names.has(file)) names.set(file,{})
    }
    for (const file of paths(git(root,['ls-files','--others','--ignored','--directory','--exclude-standard','-z']))) {
      ignored.push({path:file,reason:'gitignored'})
    }
    for (const [file,tracked] of names) {
      // Git can name a removed path or a path beneath a replaced directory.
      record(file,'100644',0)
      let full=root, issue
      const parts = file.split('/')
      for (const part of parts.slice(0,-1)) {
        full = path.join(full,part)
        const parent = fs.lstatSync(full,{throwIfNoEntry:false})
        if (!parent?.isDirectory()) {
          issue = parent ? 'unreadable' : 'deleted'
          break
        }
      }
      if (issue) entries.push(record(file,tracked.mode ?? '100644',0,null,issue))
      else {
        full = path.join(full,parts.at(-1))
        const stat = fs.lstatSync(full,{throwIfNoEntry:false})
        entries.push(disk(full,file,stat,tracked,previous.get(file),verifyOnly))
      }
    }
  } else {
    // The directory walk already has the lstat result and the validated parents.
    // Open before moving to the next entry. Verify descriptor identity around I/O.
    function visit(dir) {
      ensure(dir.split('/').length <= 256,'SOURCE_LIMIT','Directory nesting too deep')
      for (const b of fs.readdirSync(path.join(root,dir),{encoding:'buffer'})) {
        ensure(isUtf8(b),'INVALID_SOURCE','Expected UTF-8 file name')
        const name = b.toString(), file = dir ? dir+'/'+name : name
        const full = path.join(root,file), stat = fs.lstatSync(full)
        if (stat.isDirectory()) {
          if (excluded.has(name)) ignored.push({path:file+'/',reason:'local-generated'})
          else visit(file)
        } else entries.push(disk(full,file,stat,{},previous.get(file),verifyOnly))
      }
    }
    visit('')
  }
  return entries
}

function disk(full, file, stat, tracked, prior, verifyOnly) {
  if (!stat && tracked.mode === '160000') return record(file,'160000',0,tracked.oid)
  if (!stat) return record(file,tracked.mode ?? '100644',0,null,'deleted')
  if (stat.isSymbolicLink()) {
    const link = record(file,'120000',stat.size)
    link.sha = hash(fs.readlinkSync(full,{encoding:'buffer'}))
    return link
  }
  if (tracked.mode === '160000') return record(file,'160000',0,tracked.oid)
  const mode = stat.mode & 0o111 ? '100755' : '100644'
  const entry = record(file,mode,stat.size,null,stat.isFile() && stat.nlink === 1 ? null : 'unreadable')
  if (entry.issue && entry.issue !== 'size') {
    // Do not open restricted input. Its opaque identity is never a code proof.
    entry.sha = hash(JSON.stringify([entry.sha,stat.dev,stat.ino,stat.ctimeMs]))
    return entry
  }
  const fd = fs.openSync(full,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    function check() {
      const s = fs.fstatSync(fd)
      ensure(s.isFile() && s.ino === stat.ino && s.dev === stat.dev && s.size === stat.size &&
        s.ctimeMs === stat.ctimeMs && s.mtimeMs === stat.mtimeMs,'SOURCE_CHANGED','File changed during scan')
    }
    check()
    if (process.platform === 'linux') ensure(fs.readlinkSync('/proc/self/fd/'+fd) === full,
      'SOURCE_CHANGED','Source path changed during scan')
    if (entry.issue === 'size') {
      const digest = createHash('sha256')
      const chunk = Buffer.allocUnsafe(MiB)
      for (let pos=0; pos<stat.size;) {
        const n = fs.readSync(fd,chunk,0,Math.min(stat.size-pos,chunk.length),null)
        ensure(n>0,'SOURCE_CHANGED','Short read')
        digest.update(chunk.subarray(0,n))
        pos+=n
      }
      check()
      entry.sha = digest.digest('hex')
      return entry
    }
    const buf = Buffer.allocUnsafe(stat.size)
    for (let pos=0; pos<buf.length;) {
      const n = fs.readSync(fd,buf,pos,buf.length-pos,null)
      ensure(n>0,'SOURCE_CHANGED','Short read')
      pos+=n
    }
    check()
    load(entry,buf,prior,verifyOnly)
    return entry
  } finally { fs.closeSync(fd) }
}

export function inventory(root, {ref, previous = new Map(), verifyOnly = false} = {}) {
  const ignored = []
  ensure(!fs.lstatSync(path.join(root,'.git'),{throwIfNoEntry:false})?.isSymbolicLink(),
    'INVALID_SOURCE','A symbolic link cannot serve as Git metadata')
  const commit = ref && revision(root,ref)
  if (ref) ensure(!git(root,['rev-parse','--show-prefix']).toString().trim(),
    'INVALID_SCOPE','Use the repository root for --ref')
  const rows = ref ? tree(root,commit,previous) : localFiles(root,ignored,previous,verifyOnly)
  rows.sort((a,b)=>a.file<b.file ? -1 : a.file>b.file ? 1 : 0)
  ignored.sort((a,b)=>a.path<b.path ? -1 : a.path>b.path ? 1 : 0)
  const entries = new Map(rows.map(r=>[r.file,r]))
  ensure(entries.size === rows.length,'INVALID_SOURCE','Duplicate entries')
  const snapshot = hash(JSON.stringify([commit,rows.map(r=>[r.file,r.mode,r.sha]),ignored]),'base64')
  return {entries,snapshot,revision:commit,ignored}
}
