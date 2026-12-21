// Pair standalone programs with independently measured behavior. Evaluation
// runs the analyzers, never the compiler drivers used for the runtime tests.
import assert from 'node:assert/strict'
import { compile } from '../model.mjs'
import { boundaryPrograms, checkedSource, checkGate } from '../test/boundary-programs.mjs'
import measured from './runtime/probe-program.json' with {type:'json'}

export function programChecks(record,gate) {
  const samples=boundaryPrograms()
  assert.deepEqual([...samples.keys()].sort(),Object.keys(measured).sort(),'Missing execution sample')
  for(const [id,{input,expected}] of samples){
    const {sourceSHA256,runtime}=measured[id]
    assert.equal(checkedSource(input),sourceSHA256,id+' measurement belongs to different input')
    const model=compile(input)
    checkGate(id,model,expected)
    record('probe-program/'+id,{...gate(model),sourceSHA256,runtime})
  }
}
