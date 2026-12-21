import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {spawnSync} from 'node:child_process'
import {seal} from '../verdict.mjs'
import {openIndex,updateIndex} from '../text-index.mjs'
import {navigatorFor} from '../query.mjs'
import {fold,term} from '../search.mjs'

const file='src/库存/ledger.ts'
function sample(sources,revision='a') {
  return seal({schema:2,revision,sources,modules:Object.keys(sources).map((file,i)=>({id:'m'+i,files:[file]})),
    facts:{symbols:[],accesses:[],calls:[]},entities:[],diagnostics:[]})
}
function temporary(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-fts-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}
function compareAll(m,dir,queries) {
  const scan=navigatorFor(m),index=openIndex(m,dir)
  try {
    const fast=navigatorFor(m,{textIndex:index})
    for(const query of queries)for(const op of ['search','find'])for(const module of [undefined,'m0']) {
      let offset=0
      do {
        const input={module,offset,limit:3,query}
        const result=fast[op](input)
        assert.deepEqual(result,scan[op](input),JSON.stringify(input))
        offset=result.next
      }while(offset!==undefined)
    }
  }finally{index.close()}
}
test('trigram prefilter preserves literal pages, order and UTF-16 columns in every module',t=>{
  const dir=temporary(t)
  const sources={[file]:'🙂A库存变更aBc\rABCabc\r\nx"y ""𝛼 ☂ 😀😀😀 =? 你好!\n'+'ZZ-aBC-abc\n'.repeat(42),
    'src/α.js':'zz | \'\u200b|abcXYZ | x"Y\n𝛼𝛼𝛼\nİstanbul e\u0301 显示字段\n',
    'src/β.js':'𝛼x"y [] ( ) && OR NOT NEAR +**---z\n'+'🛒'.repeat(230)+'AbC\n',
    'src/空.ts':''}
  const m=sample(sources)
  assert.deepEqual(updateIndex(m,dir),{files:4,indexed:4,reused:0,removed:0})
  const queries=['a','ab','ABc','ZZ-','abcabC','变更','库存变更','库存变更aBc','x"y','""𝛼','☂ 😀','😀😀😀','你好!',
    '𝛼𝛼𝛼','İSTANBUL','istanbul','e\u0301','é','显示字段','[] ( )','OR NOT NEAR','+**','---z','🛒🛒🛒','absent']
  compareAll(m,dir,queries)
  const rows=navigatorFor(m).search({query:'abc',module:'m0',limit:2})
  assert.deepEqual(rows.rows.map(({line,column})=>[line,column]),[[1,8],[2,1]])
  assert.equal(rows.total,44)
  assert.equal(rows.next,2)
})
test('a reader stays on its snapshot while another model replaces, renames and removes files',t=>{
  const dir=temporary(t)
  const a=sample({[file]:'omega reset','src/b.ts':'persist','src/c.ts':'moved'})
  const b=sample({[file]:'delta reset','src/b.ts':'persist','src/d.ts':'moved'})
  const c=sample(b.sources,'c')
  updateIndex(a,dir)
  const previous=openIndex(a,dir)
  try {
    assert.deepEqual(updateIndex(b,dir),{files:3,indexed:2,reused:1,removed:1})
    assert.deepEqual(previous.candidates('omega'),[file])
    assert.deepEqual(previous.candidates('delta'),[])
    assert.throws(()=>openIndex(a,dir),/Stale/)
    compareAll(b,dir,['omega','delta','moved','persist','reset'])
    assert.deepEqual(updateIndex(c,dir),{files:3,indexed:0,reused:3,removed:0})
    assert.deepEqual(updateIndex(c,dir),{files:3,indexed:0,reused:3,removed:0})
    compareAll(c,dir,['omega','delta','moved','persist','reset'])
    assert.deepEqual(updateIndex(a,dir),{files:3,indexed:2,reused:1,removed:1})
    compareAll(a,dir,['omega','delta','moved','persist','reset'])
  }finally{previous.close()}
})
test('invalid inputs and a concurrent writer leave the private database intact',t=>{
  const root=temporary(t),m=sample({[file]:'test'})
  const dir=path.join(root,'db')
  updateIndex(m,dir)
  const lock=path.join(dir,'.invaria-writer')
  const held=new DatabaseSync(lock)
  try {
    held.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE')
    assert.throws(()=>updateIndex(m,dir),/Another process/)
    compareAll(m,dir,['test'])
  }finally{held.close()}
  fs.symlinkSync(dir,path.join(root,'alias'))
  assert.throws(()=>openIndex(m,path.join(root,'alias')),/private/)
  fs.chmodSync(dir,0o755)
  if(process.getuid)assert.throws(()=>openIndex(m,dir),/private/)
  fs.chmodSync(dir,0o700)
  const outside=path.join(root,'outside')
  const db=path.join(dir,fs.readdirSync(dir).find(f=>f.endsWith('.sqlite')))
  fs.writeFileSync(db+'-wal','unbound')
  assert.throws(()=>openIndex(m,dir),/sidecar/)
  assert.throws(()=>updateIndex(m,dir),/sidecar/)
  fs.unlinkSync(db+'-wal')
  fs.linkSync(db,outside)
  assert.throws(()=>openIndex(m,dir),/Invalid/)
  fs.unlinkSync(outside)
  fs.renameSync(db,outside)
  fs.symlinkSync(outside,db)
  assert.throws(()=>openIndex(m,dir),/Invalid/)
  fs.unlinkSync(db)
  fs.renameSync(outside,db)
  compareAll(m,dir,['test'])
  fs.appendFileSync(db,'damage')
  assert.throws(()=>openIndex(m,dir),/Corrupted/)
  assert.throws(()=>updateIndex(m,dir),/Corrupted/)
  assert(!fs.existsSync(path.join(dir,'.invaria-draft')))
})
test('a killed writer releases its lease and the last published snapshot remains readable',t=>{
  const dir=temporary(t)
  const a=sample({[file]:'before'}),b=sample({[file]:'after'})
  updateIndex(a,dir)
  const child=spawnSync(process.execPath,['-e',`
    const fs=require('node:fs')
    const lease=new (require('node:sqlite').DatabaseSync)('.invaria-writer')
    lease.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE')
    fs.mkdirSync('.invaria-draft',{mode:0o700})
    fs.writeFileSync('.invaria-draft/draft','incomplete')
    fs.writeFileSync('.invaria-draft/draft-journal','partial')
    process.kill(process.pid,'SIGKILL')
  `],{cwd:dir,timeout:5000})
  assert.equal(child.signal,'SIGKILL',child.stderr.toString())
  compareAll(a,dir,['before'])
  assert.deepEqual(updateIndex(b,dir),{files:1,indexed:1,reused:0,removed:0})
  compareAll(b,dir,['before','after'])
  const next=temporary(t)
  updateIndex(a,next)
  // A later death between the two renames leaves an uncommitted database.
  const work=path.join(dir,'.invaria-draft')
  fs.mkdirSync(work,{mode:0o700})
  const db=fs.readdirSync(next).find(f=>f.endsWith('.sqlite'))
  fs.copyFileSync(path.join(next,db),path.join(dir,db))
  fs.copyFileSync(path.join(next,'invaria-index.json'),path.join(work,'invaria-index.json'))
  assert.equal(updateIndex(b,dir).reused,1)
  assert(!fs.existsSync(path.join(dir,db)))
  compareAll(b,dir,['before','after'])
})
test('writer never takes over an unrelated directory or deletes unknown draft contents',t=>{
  const dir=temporary(t),m=sample({[file]:'existing'})
  const other=path.join(dir,'other')
  fs.writeFileSync(other,'keep')
  assert.throws(()=>updateIndex(m,dir),/empty directory/)
  assert.deepEqual(fs.readdirSync(dir),['other'])
  fs.unlinkSync(other)
  updateIndex(m,dir)
  const work=path.join(dir,'.invaria-draft')
  fs.mkdirSync(work,{mode:0o700})
  fs.writeFileSync(path.join(work,'foreign'),'keep')
  assert.throws(()=>updateIndex(m,dir),/Unexpected/)
  assert.equal(fs.readFileSync(path.join(work,'foreign'),'utf8'),'keep')
})
test('invalid search terms, line breaks, unpaired surrogates and ambiguous byte offsets are rejected',()=>{
  const m=sample({[file]:'Aç😀ß'})
  const nav=navigatorFor(m)
  for(const value of [null,0,[],{},'', '  ','\r','a\nb','\0','\ud800','\udc00','a'.repeat(257)])
    assert.throws(()=>term(value))
  for(const input of [{limit:31},{limit:0},{offset:-1},{offset:1.5},{module:'none'}])
    assert.throws(()=>nav.search({query:'a',...input}))
  assert.equal(fold('İßЁÀ⚡ＡĠ𐐀AZ'),'İßЁÀ⚡ＡĠ𐐀az')
  assert.equal(fold('text aXβ!\u0100'.repeat(4000)),'text axβ!\u0100'.repeat(4000))
})
