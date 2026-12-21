// A source distribution need not be a Git checkout. Build a temporary object
// store, change only data blobs and invoke the trusted CLI on both trees.
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import {archive,context,localInputs,reviewed,root} from '../eval/inputs.mjs'
import {receipt,expectations} from '../eval/oracle.mjs'
import {json} from '../snapshot.mjs'

test('the trusted Git reader rejects missing fixtures and a recomputed receipt with weaker evidence',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-eval-tree-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const env={...process.env,GIT_DIR:path.join(dir,'objects.git'),GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_GLOBAL:os.devNull,GIT_WORK_TREE:root,GIT_INDEX_FILE:path.join(dir,'index')}
  const git=(args,input)=>execFileSync('git',args,{env,cwd:root,input,encoding:'utf8',timeout:30000}).trim()
  git(['init','-q'])
  const load=file=>JSON.parse(fs.readFileSync(path.join(root,file),'utf8'))
  const db=archive+'database-reports.json'
  const files=[...localInputs().names,reviewed,db,...Object.values(load(db).suites).map(r=>archive+r.file)]
  const hashes=git(['hash-object','-w','--no-filters','--stdin-paths'],files.join('\n')+'\n').split('\n')
  assert.equal(hashes.length,files.length)
  git(['update-index','-z','--index-info'],files.map((f,i)=>'100644 '+hashes[i]+'\t'+f+'\0').join(''))
  const tree=()=>git(['write-tree'])
  const before=tree()
  const store=(file,data)=>git(['update-index','--add','--cacheinfo',
    '100644,'+git(['hash-object','-w','--stdin'],json(data))+','+file])
  const compare=(expected,error)=>{
    const result=spawnSync(process.execPath,['compiler/eval/run.mjs','--diff','--base',before,'--candidate',tree()],
      {env,cwd:root,encoding:'utf8',timeout:60000})
    assert.equal(result.status,expected,result.stderr)
    if(error)assert.match(result.stderr,error)
    else assert.equal(JSON.parse(result.stdout).blocked,expected!==0)
    git(['read-tree',before])
    return result.stdout
  }
  compare(0)
  git(['update-index','--force-remove','--','examples/polyglot/java/src/orders/Checkout.java'])
  compare(2,/Missing fixture/)
  const stock='compiler/eval/stock/receipts.json'
  const saved=load(stock)
  delete saved.observations.retry
  store(stock,saved)
  compare(2,/stock fixtures changed/)

  // Rebuild a consistent candidate archive without running anything in it.
  const original=load(reviewed)
  const key='compiler/eval/manifest.json',plan=load(key)
  plan.policies['relax-only'].files=['src/orders/checkout.ts']
  plan.projects.java.signature='()'
  plan.jvm.finiteName.candidates[0]='Api#Hold:entry'
  store(key,plan)
  const previous=process.env.GIT_DIR
  try {
    process.env.GIT_DIR=env.GIT_DIR
    const {manifest,inputs,database}=context(tree())
    const expected=expectations(manifest)
    const rows=original.rows.map(row=>expected.get(row.id)?{...row,observed:expected.get(row.id)}:row)
    store(reviewed,receipt(manifest,inputs,rows,database))
  }finally{
    if(previous===undefined)delete process.env.GIT_DIR
    else process.env.GIT_DIR=previous
  }
  const result=JSON.parse(compare(1))
  assert.equal(result.common,original.rows.length)
  assert.deepEqual(result.regressions.map(r=>r.reason).sort(),[
    'dispatch-evidence-changed','pinned-signature-changed','pr-obligations-changed'])
})
