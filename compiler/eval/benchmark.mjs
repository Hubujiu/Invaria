import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { parseArgs } from 'node:util'
import { performance } from 'node:perf_hooks'
import { bus } from '../commands/index.mjs'
import { WorkerPool } from '../plugins/worker.mjs'
import { fixture } from '../test/helpers.mjs'
import { limits } from '../core/snapshot.mjs'
import { json } from '../core/util.mjs'
import { fingerprint, root } from './audit.mjs'
import { warehouse } from './corpus.mjs'

function bench(root,put) {
  return async function measure(changes={},options={}) {
    put(changes)
    const t = performance.now()
    const r = await bus.dispatch('sync',options,{root})
    const ms = Math.round((performance.now()-t)*10)/10
    const {parsedFiles,liftedFiles,linkedKeys,syntaxCutoff,exportsCutoff,durability} = r.builds[0].stats
    return {ms,parsedFiles,liftedFiles,linkedKeys,syntaxCutoff:syntaxCutoff.length,exportsCutoff:exportsCutoff.length,
      durability,verdict:r.verdict,factsSha:r.factsSha}
  }
}

const trial = 'src/generated/entry.ts'
function mixed(large) {
  const files = warehouse()
  if (large) {
    files['invaria.json'].modules.generated='src/generated'
    files[trial]='export function adjust(x:number):number { return x+1 }'
    for (let i=1;i<1200;i++) files['src/generated/f'+i+'.ts'] = i<=10 ?
      'import {adjust} from "./entry"\nexport function test'+i+'(){ return adjust('+i+') }':
      'export function test'+i+'(){ return '+i+' }'
  }
  return fixture(files,async (root,put)=>{
    const run = bench(root,put)
    const cold = await run({},{initFromRepo:true})
    assert.equal(cold.parsedFiles,large ? 1250:50)
    assert.notEqual(cold.verdict,'blocked')
    const noop = await run()
    assert.equal(noop.factsSha,cold.factsSha)
    assert.equal(noop.parsedFiles,0)
    const file = large ? trial : 'src/orders/checkout.ts'
    const body = await run({[file]:files[file]+(large?'\n':'\n// new local note\n')})
    assert.equal(body.syntaxCutoff,1)
    assert.equal(body.liftedFiles+body.linkedKeys,0)
    assert.equal(body.durability.verified,0)
    // Measure an actual edit inside a function, in addition to a trivia change.
    const text = large ? files[file].replace('x+1','x+2') : files[file].replace('return Reserve','if (quantity < 1) return false\n  return Reserve')
    assert.notEqual(text,files[file])
    const edit = await run({[file]:text})
    assert.equal(edit.parsedFiles,1)
    const fullEdit = await run({},{full:true})
    assert.equal(edit.factsSha,fullEdit.factsSha,'Incremental body edit differs from a full sync')
    const signature = large ? await run({[file]:text.replace('x:number','x:number, optional?:string')}) : null
    const abi = large ? null : await run({'src/inventory/api.cpp':files['src/inventory/api.cpp'].replace('int ReserveBulk','long ReserveBulk')})
    const full = await run({},{full:true})
    assert.equal((abi??signature).factsSha,full.factsSha)
    return {cold,noop,trivia:body,edit,fullEdit,...(signature ? {signature} : {abi}),full,
      speedup:Math.round(fullEdit.ms/edit.ms*10)/10}
  })
}

// Pair identical edits in two independent projects. Both use the same Node
// host and transaction path. Only the parser subprocess lifetime differs.
async function workers() {
  const scenarios = {
    'java':n=>'class Main { static int f(){return '+n+';} }',
    'py':n=>'def f(): return '+n+'\n',
    'sql':n=>'create table event'+n+'(id int);'
  }
  const result = {}
  for (const [ext,source] of Object.entries(scenarios)) {
    const file = 'src/Main.'+ext
    const measure = pool=>fixture({[file]:source(0)},async(root,put)=>{
      const run = bench(root,put)
      const sample = changes=>pool ? pool.run(()=>run(changes)) : run(changes)
      const cold = await sample(), edits = [], hashes = [cold.factsSha]
      for (let n=1;n<=7;n++) {
        const value = await sample({[file]:source(n)})
        assert.equal(value.parsedFiles,1)
        assert.equal(value.verdict,'pass')
        edits.push(value.ms)
        hashes.push(value.factsSha)
      }
      return {hashes,timing:{coldMs:cold.ms,editsMs:edits,medianMs:[...edits].sort((a,b)=>a-b)[3]}}
    })
    const oneshot = await measure()
    const pool = new WorkerPool()
    try {
      const worker = await measure(pool)
      assert.deepEqual(worker.hashes,oneshot.hashes)
      assert.equal(pool.starts,1)
      result[ext] = {oneshot:oneshot.timing,worker:worker.timing,workerStarts:pool.starts,
        matchingSnapshots:worker.hashes.length,speedup:Math.round(oneshot.timing.medianMs/worker.timing.medianMs*10)/10}
    } finally { pool.close() }
  }
  return result
}

async function capacity() {
  const rows = {}
  const size = Math.floor(limits.bytes/limits.files)
  for (let i=0;i<limits.files;i++) {
    const bytes = size + Number(i<limits.bytes%limits.files)
    rows['src/bin/file'+i+'.ts'] = ('export function fn'+i+'(){ return 1 }\n//').padEnd(bytes,'x')
  }
  return fixture(rows,async(root,put)=>{
    const run = bench(root,put)
    const cold = await run()
    assert.equal(cold.parsedFiles,limits.files)
    const first = 'src/bin/file0.ts'
    const edit = await run({[first]:rows[first].replace('return 1','return 2')})
    assert.equal(edit.parsedFiles,1)
    const fullEdit = await run({},{full:true})
    assert.equal(edit.factsSha,fullEdit.factsSha)
    await assert.rejects(run({'src/bin/extra.ts':''}),/exceeds 10,000 files/)
    await assert.rejects(run({'src/bin/extra.ts':null,[first]:rows[first]+'x'}),/exceeds 10,000 files/)
    assert.equal((await bus.dispatch('status',{},{root})).factsSha,edit.factsSha)
    return {files:limits.files,bytes:limits.bytes,cold,edit,fullEdit,overLimitRejected:true}
  })
}

export async function benchmark({skipCapacity=false,quiet=false}={}) {
  const inputs = fingerprint()
  const results = {schema:3,inputs,host:{node:process.version,platform:process.platform,arch:process.arch,
    parallelism:os.availableParallelism()},recordedAt:new Date().toISOString()}
  for (const [key,run] of [['workers',workers],['mixed',()=>mixed(false)],['large',()=>mixed(true)],...(!skipCapacity?[['capacity',capacity]]:[])]) {
    results[key]=await run()
    if (!quiet) console.log(key,JSON.stringify(results[key]))
  }
  assert.equal(inputs,fingerprint(),'Benchmark inputs changed')
  return results
}
if (import.meta.main) {
  const {values:opts} = parseArgs({options:{out:{type:'string'},'skip-capacity':{type:'boolean'}}})
  const data = await benchmark({skipCapacity:opts['skip-capacity']})
  const file = opts.out??path.join(root,'output/benchmark.json')
  fs.mkdirSync(path.dirname(file),{recursive:true})
  fs.writeFileSync(file,json(data))
  console.log(file)
}
