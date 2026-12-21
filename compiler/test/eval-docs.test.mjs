import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { applyPatch } from 'diff'
import { summarize } from '../eval/database-observations.mjs'
import { blocks, replaceBlock, check } from './eval-docs.mjs'

const suite={id:'future/probe',observed:{}}
const db={id:'database/new-driver/idle',observed:{gate:[],sites:[],classification:'none'},runtime:{operation:''}}
const shots=['eval.png','eval-mobile.png','eval-new-driver-mobile.png','eval-new-driver.png']
const report=(rows=[],categories={empty:0})=>({release:'0.6.0',rows,database:summarize(rows).totals,
  summary:{passed:rows.length,failed:0,categories}})

test('new groups, zero counts and mobile views are derived from evidence, without fixed suite lists',()=>{
  const empty=blocks(report(),[])
  assert.match(empty.get('docs/gate/eval.md'),/\| empty \| 0 \|/)
  assert.match(empty.get('docs/gate/boundaries.md'),/合计 (?:\| 0 ){6}\|/)
  const input=report([suite,db],{future:1,database:1,empty:0})
  assert.throws(()=>blocks(input,shots.slice(0,-1)),/Missing desktop/)
  assert.throws(()=>blocks(input,[...shots,shots[0]]),/Duplicated/)
  const pages=blocks(input,shots)
  assert.match(pages.get('docs/gate/eval.md'),/\| future \| 1 \|/)
  assert.match(pages.get('docs/gate/boundaries.md'),/new-driver-runtime.json\) \| 1 \| 0 \| 0 \| 0 \| 1 \| 0 \|/)
  assert.match(pages.get('docs/gate/evidence/README.md'),/new-driver手机版\]\(eval-new-driver-mobile.png\)/)
  assert.throws(()=>blocks(input,['eval.png']),/eval-mobile.png/)
  assert.throws(()=>blocks(report([suite,suite],{future:2}),shots),/duplicate case/)
  assert.throws(()=>blocks(report([suite,db],{future:2,database:0}),shots),/Category counts/)
  input.database.nonWrites=0
  assert.throws(()=>blocks(input,shots),/nonWrites/)
})

test('read-only check catches stale prose, missing images and broken markers while preserving historical numbers',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-docs-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const write=(name,text)=>{
    const file=path.join(dir,name)
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.writeFileSync(file,text)
  }
  const current=report([suite],{future:1})
  write('package.json',JSON.stringify({version:current.release}))
  write('output/eval/result.json',JSON.stringify(current))
  write('docs/gate/evidence/eval.json',JSON.stringify(current))
  for(const file of shots)for(const folder of ['output/eval','docs/gate/evidence'])write(folder+'/'+file,'png')
  const pages=blocks(current,shots),file='docs/gate/eval.md',block=pages.get(file)
  for(const [name,text] of pages)write(name,text+'\n')
  assert.equal(check(dir),'')
  const old='历史结果 71 项\n'+block.replace('future | 1','future | 3')+'\n'
  write(file,old)
  assert.throws(()=>check(dir),/Stale evaluation docs/)
  const patch=check(dir,true)
  assert.equal(fs.readFileSync(path.join(dir,file),'utf8'),old)
  assert.equal(applyPatch(old,patch),'历史结果 71 项\n'+block+'\n')
  for(const bad of ['',block+'\n'+block,block.split('\n').reverse().join('\n')])
    assert.throws(()=>replaceBlock(file,bad,block),/markers/)
  fs.unlinkSync(path.join(dir,'docs/gate/evidence/eval-mobile.png'))
  assert.throws(()=>check(dir),/screenshots/)
})
