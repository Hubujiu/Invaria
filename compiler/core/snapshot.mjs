import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { compare, digest, ensure, hash, strictJSON } from './util.mjs'

export const config = 'invaria.json'
export const analysisFile = 'invaria.analysis.json'
export const bindingsFile = 'invaria.bindings.json'
export const resolutionsFile = 'invaria.resolutions.json'
export const settings = Object.freeze([analysisFile, config, bindingsFile, resolutionsFile])
const MiB = 1024 * 1024
export const limits = Object.freeze({files: 10000, file:12*MiB, config:MiB, resolutions:12*MiB, bytes:64*MiB, depth:80})
export const safePart=s=>/^[\p{L}\p{N}\p{M}_.-]+$/u.test(s) && !['.','..','.git'].includes(s.toLowerCase())
// Only discovered source names can contain interior ASCII spaces. The
// original spelling remains the Git, disk and symbol key. Configuration
// selectors and explicit file imports retain their narrower grammar.
const sourcePart = name=>name.trim()===name && safePart(name.replaceAll(' ','_'))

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
        !d.split('/').every(safePart)|| d.startsWith('-') || d.split('/').some(s=>['.invaria','node_modules','__pycache__'].includes(s)) ||
        settings.includes(d.split('/')[0]))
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
function budget(dirs, files, maxBytes) {
  let bytes = 0, entries = 0
  return function reserve(file, size) {
    if (!Number.isSafeInteger(size) || size < 0) throw Error('Invalid byte size for ' + file)
    if (++entries > limits.files || (bytes += size) > limits.bytes)
      throw Error('Snapshot exceeds 10,000 files or 64 MiB. Split by analysis root.')
    if (file.split('/').length > limits.depth || file.length > 2048)
      throw Error('Snapshot path exceeds limits')
    if (dirs.some(d=>file.startsWith(d+'/'))) {
      if (!file.split('/').every(sourcePart))
        throw Error('Unsupported snapshot path or encoding: ' + file)
      if (size > limits.file)
        throw Error('Source file exceeds 12 MiB: ' + file)
    } else {
      const limit = maxBytes ?? (file===resolutionsFile ? limits.resolutions : limits.config)
      if (!files.includes(file) || size > limit)
        throw Error('Unexpected file or configuration exceeds ' + limit/MiB + ' MiB: ' + file)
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

// Read raw, length-delimited objects for both source snapshots and CI
// evidence. The caller chooses the paths and checks sizes before allocation.
export function gitFiles(root, ref, paths, include) {
  const revision = git(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).toString().trim()
  const tree = decode(git(root, ['ls-tree', '-rlz', revision, '--', ...paths]))
  const objects = tree.split('\0').filter(Boolean).map(row => {
    const [header, file] = row.split('\t')
    const [mode, type, oid, size] = header.split(/ +/)
    if (!/^100(644|755)$/.test(mode) || type !== 'blob' || !/^\d+$/.test(size) || row.split('\t').length !== 2)
      throw Error('Unsupported Git entry ' + file)
    if (file.split('/').some(k => ['.invaria','node_modules','__pycache__'].includes(k))) return
    if (!include(file,Number(size))) return
    return {file, oid, size:Number(size)}
  }).filter(Boolean)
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
      entries.push([file, data.subarray(newline+1,newline+1+size)])
      pos = newline+2+size
    }
    if (pos !== data.length) throw Error('Trailing data in Git object stream')
    start = end
  }
  return { revision, entries }
}

function readTree(root, ref, dirs, files, maxBytes) {
  const reserve = budget(dirs,files,maxBytes)
  const {revision,entries} = gitFiles(root,ref,[...dirs,...files],(file,size)=>{
    reserve(file,size)
    return true
  })
  return {revision,entries:entries.map(([file,bytes])=>[file,decode(bytes)])}
}

function readDisk(root, dirs, files, maxBytes) {
  const entries = []
  const reserve = budget(dirs,files,maxBytes)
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
        if (['.git','.invaria','node_modules','__pycache__'].includes(name)) continue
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
  function visitRoot(file,source) {
    let current=root
    for(const part of file.split('/').slice(0,-1)) {
      current=path.join(current,part)
      const st=fs.lstatSync(current,{throwIfNoEntry:source})
      if(!st) return
      if(!st.isDirectory()) throw Error('Invalid source ancestor or symbolic link: '+part)
    }
    visit(file,source)
  }
  for(const dir of dirs) visitRoot(dir,true)
  for(const name of files) visitRoot(name,false)

  return { entries }
}

// Explicit imports can name a separate review file. Use the same bounded
// reader as snapshots, including checks on every ancestor and the open file.
export function readSetting(root,file,maxBytes=limits.config,ref) {
  ensure(typeof file==='string' && file.length<=2048 && file.split('/').length<=limits.depth &&
    file.split('/').every(s=>safePart(s) && !['.invaria','node_modules','__pycache__'].includes(s.toLowerCase())),
    'INVALID_INPUT','Expected a project-relative configuration path')
  ensure(Number.isSafeInteger(maxBytes) && maxBytes>0 && maxBytes<=limits.resolutions,
    'INVALID_INPUT','Invalid configuration size limit')
  const source = ref ? readTree(root,ref,[],[file],maxBytes) : readDisk(root,[],[file],maxBytes)
  return source.entries[0]?.[1] ?? null
}

export const snapshotHash = (roots,hashes,profile,bindingsSha=null)=>
  digest([roots,hashes,JSON.stringify(profile),...(bindingsSha===null ? [] : [bindingsSha])])

export function snapshot(root, ref, roots, { review=false, baseProfile }={}) {
  const dirs = sourceDirectories(roots)
  const files = review ? settings : [analysisFile,bindingsFile]
  const { revision, entries } = ref ? readTree(root, ref, dirs,files) : readDisk(root, dirs,files)
  entries.sort(([a], [b]) => compare(a, b))
  const sources = Object.create(null), hashes = Object.create(null)
  let profile = {}, policySha = null, analysisSha = null
  let bindingsText = null, bindingsSha = null, resolutionsSha = null
  for (const [file,text] of entries) {
    if (file === bindingsFile) {
      bindingsText = text
      bindingsSha = hash(text)
      continue
    }
    if (file === resolutionsFile) {
      // Compare exported decisions as PR input only. Never trust them on sync.
      resolutionsSha = hash(text)
      continue
    }
    if (file === config) {
      policySha = hash(text)
      continue
    }
    if (file === analysisFile) {
      analysisSha = hash(text)
      profile = strictJSON(text, analysisFile)
      continue
    }
    ensure(!text.includes('\0'),'INVALID_SOURCE','Binary source: ' + file)
    sources[file] = text
    hashes[file] = hash(text)
  }
  // A proposed profile cannot suppress a build variant in a PR. Hash the
  // effective settings so the reported snapshot matches the facts we used.
  if (baseProfile !== undefined) profile = baseProfile
  return { revision, roots:dirs, sources, hashes, profile, policySha, analysisSha, bindingsText, bindingsSha, resolutionsSha,
    snapshotSha:snapshotHash(dirs,hashes,profile,bindingsSha) }
}

export function diffFiles(snapshot, previous) {
  const changed = Object.keys(snapshot.hashes).filter(file => snapshot.hashes[file] !== previous.get(file))
  const removed = [...previous.keys()].filter(file => !Object.hasOwn(snapshot.hashes,file))
  return { changed, removed }
}

export function excerpt(text, start, end, index = lineIndex(text)) {
  return text.slice(index.span(start).begin, index.span(end).stop)
}
