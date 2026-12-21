#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { json } from '../snapshot.mjs'
import { context, root, reviewed } from './inputs.mjs'
import { expectations, receipt } from './oracle.mjs'

function write(file,body) {
  const tmp=file+'.'+randomUUID()+'.tmp'
  try {
    fs.writeFileSync(tmp,body,{flag:'wx'})
    fs.renameSync(tmp,file)
  } finally {fs.rmSync(tmp,{force:true})}
}

function describe(report,mode) {
  const {summary,release,sha256,inputs}=report
  return {mode,release,inputs,sha256,...summary}
}

async function evaluate() {
  const [mode='--run',flag,rev,...rest]=process.argv.slice(2)
  if(mode==='--diff'){
    const {values,tokens}=parseArgs({args:process.argv.slice(3),tokens:true,
      options:{base:{type:'string'},candidate:{type:'string'}}})
    if(!tokens.length || tokens.some(t=>!t.value) || tokens.length!==Object.keys(values).length)
      throw Error('Use --diff --base FULL_COMMIT_ID and/or --candidate FULL_COMMIT_ID')
    const {compareEvaluations}=await import('./compare.mjs')
    const delta=compareEvaluations(context(values.base),context(values.candidate))
    if(delta.blocked)process.exitCode=1
    return delta
  }
  if(!['--check','--record','--run','--sync','--audit'].includes(mode) || rest.length ||
    (flag!==undefined && (mode!=='--sync' || flag!=='--candidate' || !rev)))
    throw Error('Use --check | --record | --sync [--candidate FULL_COMMIT_ID] | --diff --base ID | --audit')
  if(mode==='--sync') {
    const base=context().verify()
    const candidate=rev?context(rev).verify():undefined
    return {...describe(base,'sync'),...(candidate && {candidate:describe(candidate,'merge-tree')})}
  }

  const out=path.join(root,'output/eval')
  if(mode==='--audit') {
    const report=context().verify()
    const {dashboard,markdown}=await import('./presentation.mjs')
    const read=name=>fs.readFileSync(path.join(out,name),'utf8')
    assert(!fs.existsSync(path.join(out,'failure.json')),'Unresolved evaluation failure')
    assert(json(report)===fs.readFileSync(path.join(root,reviewed),'utf8'),'Non-canonical evaluation archive')
    for(const [name,expected] of [['result.json',json(report)],['index.html',dashboard(report)],['summary.md',markdown(report)]])
      assert(expected===read(name),'Stale evaluation output '+name)
    return describe(report,'audit')
  }
  fs.mkdirSync(out,{recursive:true})
  for(const name of ['result.json','summary.md','index.html','failure.json','browser.json','eval.png','eval-mobile.png',
    'eval-jvm.png','eval-program.png','eval-javascript.png','eval-typescript.png','eval-csharp.png','eval-python.png','eval-cpp.png','eval-drizzle.png','eval-go.png','eval-database.png','eval-database-mobile.png'])
    fs.rmSync(path.join(out,name),{force:true})
  const work=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-eval-'))
  const rows=[]
  let active='inputs'
  try {
    const {manifest,inputs,database,verify}=context()
    const expected=expectations(manifest)
    function record(id,observed,extra) {
      active=id
      assert(expected.has(id),'Duplicate or unregistered evaluation '+id)
      const oracle=expected.get(id)
      if(oracle)assert.deepEqual(observed,oracle,id)
      expected.delete(id)
      rows.push({id,observed,...extra,...(manifest.runtime[id] && {runtime:manifest.runtime[id]})})
    }
    // Replay the DB evidence validator against archived independent observations.
    // Live database execution is a separate acceptance job.
    execFileSync(process.execPath,['compiler/test/database-reports.mjs','--verify'],{cwd:root,timeout:60000})
    const {matrix}=await import('./matrix.mjs')
    const {interfaces}=await import('./interfaces.mjs')
    const {navigation}=await import('./navigation.mjs')
    const {database:checkDatabase}=await import('./database.mjs')
    const {dashboard,markdown}=await import('./presentation.mjs')
    const models=matrix(manifest,record)
    await interfaces(manifest,record,work)
    await navigation(models,record,work)
    checkDatabase(record)
    active='coverage'
    assert.deepEqual([...expected.keys()],[],'Unexecuted cases')
    assert.deepEqual(context().inputs,inputs,'Evaluation inputs changed during execution. Retry with a stable tree.')
    const report=receipt(manifest,inputs,rows,database)
    const bytes=json(report)
    active='archive'
    if(mode==='--check') {
      const stored=verify()
      for(const [i,row] of report.rows.entries())if(!isDeepStrictEqual(stored.rows[i],row))
        throw Error('Evaluation changed for '+row.id+'. Review the diff before using eval:record.')
      assert.equal(report.sha256,stored.sha256,'Evaluation digest changed')
      assert(bytes===fs.readFileSync(path.join(root,reviewed),'utf8'),'Non-canonical evaluation archive')
    }
    const html=dashboard(report),summary=markdown(report)
    write(path.join(out,'summary.md'),summary)
    write(path.join(out,'index.html'),html)
    if(mode==='--record')write(path.join(root,reviewed),bytes)
    write(path.join(out,'result.json'),bytes)
    return describe(report,mode.slice(2))
  } catch(error) {
    write(path.join(out,'failure.json'),json({after:rows.length,active,error:error.message.slice(0,3000)}))
    throw error
  } finally {fs.rmSync(work,{recursive:true,force:true})}
}

try {process.stdout.write(json(await evaluate()))}
catch(error){
  // A diagnostic from the merge tree must not add extra lines to a CI log.
  if(process.argv.includes('--candidate'))
    console.error('Invaria eval failed '+JSON.stringify(error.message.split('\n')[0].slice(0,500)))
  else console.error('Invaria eval failed\n'+(error.stack??error.message).slice(0,4000))
  process.exitCode=process.argv[2]==='--diff'?2:1
}
