import path from 'node:path'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { fixture,repo } from '../test/helpers.mjs'
import { bus } from '../commands/index.mjs'
import { reviewProject } from './suites/l3-auto-derive.mjs'

// All decisions below belong to disposable examples. Never seed the database
// of a real project or attribute a synthetic determination to a real person.
export async function decisions(run,put,suffix='') {
  const file = key => 'src/client/'+key.toLowerCase()+'.ts'
  const template = fs.readFileSync(path.join(repo,'examples/review',file('Submit')),'utf8')
  const source = key => template.replace('Submit',key)
  put({...Object.fromEntries(['Retry','Modify','Forward'].map(key=>[file(key),source(key)])),
    [file('Bypass')]:"import { documents } from '../archive/data.ts'\nexport function Bypass(){ documents.set('note','unchecked') }"})
  await run('sync',{initFromRepo:true})
  const {items} = await run('uncertainties')
  for (const [key,actor] of [['Submit','ai'],['Retry','human'],['Modify','human']]) {
    const {id} = items.find(u=>u.site.file===file(key))
    await run('uncertainty resolve',{id,to:'src/publishing/api.ts#Publish',actor,actorId:'demo-'+actor,
      rationale:'演示裁决，假定 '+key+' 的调用方只允许选择 Publish。'+suffix})
  }
  put({[file('Modify')]:source('Modify').replace("'draft'","'revised'")})
}

if (import.meta.main) {
  for (const name of ['review','pr']) await fixture(name==='review'?'review':'polyglot/typescript',async (root,put)=>{
    const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
    const out = path.join(repo,'output',name)
    if (name==='review') {
      await decisions(run,put)
      const result = await run('check',{out})
      assert.equal(result.stale.length,1)
      assert.equal(result.verdict,'blocked')
      console.log('Synthetic review',JSON.stringify((await run('coverage')).statuses))
    } else await reviewProject(root,put,out)
    console.log(path.join(out,'index.html'))
  },'demo-'+name)
}
