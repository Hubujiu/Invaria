// A local, opt-in discovery accelerator. Never read by the compiler or gate.
// The private directory is a trust boundary, like the model pin. Its checksum
// detects corruption but cannot authenticate an index received from a PR.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { hash, json, strictJSON } from './snapshot.mjs'
import { fold } from './search.mjs'

const schema='invaria.trigrams/1'
const manifest='invaria-index.json'
const digest=/^[a-f0-9]{64}$/
function directory(value,create) {
  const dir=path.resolve(value)
  if(create && !fs.existsSync(dir))fs.mkdirSync(dir,{mode:0o700})
  const info=fs.lstatSync(dir)
  if(!info.isDirectory() || fs.realpathSync(dir)!==dir ||
    (process.getuid && (info.uid!==process.getuid() || info.mode&0o077)))
    throw Error('Use a private index directory owned by the current user (0700), outside the checkout')
  return dir
}
function regular(file,max) {
  const stat=fs.lstatSync(file)
  if(!stat.isFile() || stat.nlink!==1 || stat.size>max)throw Error('Invalid local index file')
}
function checksum(file) {
  regular(file,512*1024*1024)
  const fd=fs.openSync(file,'r')
  try {
    const h=createHash('sha256'), buf=Buffer.alloc(65536)
    for(;;) {
      const n=fs.readSync(fd,buf)
      if(!n)return h.digest('hex')
      h.update(buf.subarray(0,n))
    }
  } finally {fs.closeSync(fd)}
}
function metadata(dir) {
  const file=path.join(dir,manifest)
  regular(file,4096)
  const meta=strictJSON(fs.readFileSync(file,'utf8'),manifest)
  if(meta?.schema!==schema || typeof meta.model!=='string' || !digest.test(meta.model) ||
    typeof meta.sha256!=='string' || !digest.test(meta.sha256))
    throw Error('Invalid index. Rebuild in a fresh private directory.')
  const database=path.join(dir,meta.sha256+'.sqlite')
  if(checksum(database)!==meta.sha256)throw Error('Corrupted local text index')
  return {database,model:meta.model}
}
function connect(file,readOnly) {
  const db=new DatabaseSync(file,{allowExtension:false,readOnly})
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY')
  if(readOnly)db.exec('PRAGMA query_only=ON')
  return db
}
function identity(model) {
  if(model.schema!==2 || !digest.test(model.integrity))throw Error('Indexing requires a verified v2 model')
  return model.integrity
}

export function updateIndex(model,value) {
  const id=identity(model),dir=directory(value,true)
  const lock=path.join(dir,'.building')
  fs.mkdirSync(lock,{mode:0o700})
  const stage=path.join(lock,randomUUID()+'.sqlite')
  try {
    const before=fs.existsSync(path.join(dir,manifest))?metadata(dir):undefined
    if(!before && fs.readdirSync(dir).some(f=>f!=='.building'))
      throw Error('Expected an empty directory or a previous Invaria index')
    const files=Object.keys(model.sources).sort()
    if(before?.model===id)return {files:files.length,reused:files.length,indexed:0,removed:0}
    if(before)fs.copyFileSync(before.database,stage,fs.constants.COPYFILE_EXCL)
    const db=connect(stage,false)
    const counts={files:files.length,reused:0,indexed:0,removed:0}
    try {
      if(!before)db.exec(`CREATE TABLE files(id INTEGER PRIMARY KEY, name TEXT UNIQUE, sha TEXT);
        CREATE VIRTUAL TABLE trigrams USING fts5(body, tokenize='trigram case_sensitive 1',
          content='', contentless_delete=1, detail=none);`)
      db.exec('BEGIN IMMEDIATE')
      const previous=new Map(db.prepare('SELECT id,name,sha FROM files').all().map(r=>[r.name,r]))
      const remove=db.prepare('DELETE FROM trigrams WHERE rowid=?')
      const drop=db.prepare('DELETE FROM files WHERE id=?')
      const insert=db.prepare('INSERT INTO files(name,sha) VALUES(?,?)')
      const index=db.prepare('INSERT INTO trigrams(rowid,body) VALUES(?,?)')
      const changes=[]
      for(const file of files) {
        const body=model.sources[file], sha=hash(body), old=previous.get(file)
        if(sha===old?.sha){counts.reused++;previous.delete(file)}
        else changes.push({file,body,sha})
      }
      for(const {id,name} of previous.values()) {
        remove.run(id)
        drop.run(id)
        if(!Object.hasOwn(model.sources,name))counts.removed++
      }
      for(const {file,sha,body} of changes) {
        const {lastInsertRowid}=insert.run(file,sha)
        index.run(lastInsertRowid,fold(body))
        counts.indexed++
      }
      db.exec("INSERT INTO trigrams(trigrams) VALUES('integrity-check'); COMMIT")
    } finally { db.close() }
    const sha256=checksum(stage)
    const database=path.join(dir,sha256+'.sqlite')
    const description=path.join(lock,manifest)
    fs.writeFileSync(description,json({schema,model:id,sha256}),{mode:0o600,flag:'wx'})
    if(database!==before?.database) {
      fs.chmodSync(stage,0o600)
      fs.linkSync(stage,database)
      fs.unlinkSync(stage)
    }
    fs.renameSync(description,path.join(dir,manifest))
    if(before && database!==before.database)fs.unlinkSync(before.database)
    return counts
  } finally { fs.rmSync(lock,{recursive:true,force:true}) }
}

export function openIndex(model,value) {
  const meta=metadata(directory(value,false))
  if(meta.model!==identity(model))throw Error('Stale text index. Run invaria index on the current model.')
  const db=connect(meta.database,true)
  const lookup=db.prepare('SELECT files.name FROM trigrams JOIN files ON files.id=trigrams.rowid WHERE trigrams MATCH ?')
  return {
    candidates(needle) {
      const chars=[...needle]
      if(chars.length<3)return
      const end=chars.length-3
      const terms=[...new Set([0,Math.floor(end/2),end])]
        .map(i=>'"'+chars.slice(i,i+3).join('').replaceAll('"','""')+'"')
      return lookup.all(terms.join(' AND ')).map(r=>r.name).sort()
    },
    close(){db.close()}
  }
}
