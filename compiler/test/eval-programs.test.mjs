import test from 'node:test'
import assert from 'node:assert/strict'
import { boundaryPrograms, checkedSource } from './boundary-programs.mjs'
import { programObservation } from '../eval/programs.mjs'
import { compareEvaluations } from '../eval/compare.mjs'
import { gateObservation } from '../eval/matrix.mjs'
import manifest from '../eval/manifest.json' with {type:'json'}
import measured from '../eval/runtime/probe-program.json' with {type:'json'}

test('every fixed program and build description is paired with its own measured source',()=>{
  const programs=boundaryPrograms()
  assert.deepEqual([...programs.keys()].sort(),Object.keys(measured).sort())
  assert.deepEqual([...programs.keys()].sort(),Object.keys(manifest.languageProbes['probe-program']).sort())
  for(const [id,{input}] of programs)assert.equal(checkedSource(input),measured[id].sourceSHA256,id)
})

test('retaining the same unresolved diagnostic cannot hide a changed dispatch candidate',()=>{
  const id='unknown-typescript-factory-dispatch',sample=boundaryPrograms().get(id)
  const run=record=>programObservation(id,sample,record,m=>gateObservation(m,manifest.modelSchema))
  assert.deepEqual(run(measured[id]),{...manifest.languageProbes['probe-program'][id],...measured[id]})
  const lost=structuredClone(measured[id])
  lost.runtime[0].candidates.pop()
  assert.throws(()=>run(lost),/dispatch candidates/)
  const other=boundaryPrograms().get('good-typescript-factory-dispatch')
  assert.throws(()=>run({...measured[id],sourceSHA256:checkedSource(other.input)}),/different input/)
})

test('program diff pins the source, build, column, occurrence count, private reference and measured result',()=>{
  const rows=Object.entries(manifest.languageProbes['probe-program']).map(([key,gate])=>({
    id:'probe-program/'+key,observed:{...gate,...measured[key]}
  }))
  const snapshot=rows=>({manifest,verify:()=>({rows,inputs:{},summary:{passed:rows.length}})})
  const changed=structuredClone(rows)
  const get=key=>changed.find(r=>r.id==='probe-program/'+key).observed
  get('good-python').sourceSHA256=measured['bad-python'].sourceSHA256
  get('good-native').runtime[0].reverse()
  get('bad-native').fail[0]=get('bad-native').fail[0].replace('#fast','#default')
  get('private-method-handle').fail[0]=get('private-method-handle').fail[0].replace(/:\d+$/,':1')
  get('bad-rust-exports').fail.pop()
  get('unknown-c-designators').fail.pop()
  const delta=compareEvaluations(snapshot(rows),snapshot(changed))
  assert.equal(delta.blocked,true)
  assert.deepEqual(delta.regressions.map(r=>r.reason).sort(),[
    ...Array(4).fill('language-evidence-changed'),'runtime-replaced','source-replaced'])
})
