// Pair standalone programs with independently measured behavior. Evaluation
// runs the analyzers, never the compiler drivers used for the runtime tests.
import assert from 'node:assert/strict'
import { compile } from '../model.mjs'
import { boundaryPrograms, checkedSource, checkGate } from '../test/boundary-programs.mjs'
import measured from './runtime/probe-program.json' with {type:'json'}

export function programObservation(id,{input,expected},{sourceSHA256,runtime},gate) {
  assert.equal(checkedSource(input),sourceSHA256,id+' measurement belongs to different input')
  const model=compile(input)
  checkGate(id,model,expected)
  // Some drivers record the analyzer's alternatives alongside the run.
  // A location alone cannot detect a dropped or substituted receiver.
  for(const {candidates} of runtime)if(candidates!==undefined){
    const names=model.diagnostics.flatMap(d=>d.proof?.candidates?.map(c=>c.name)??[])
    assert.deepEqual(names,candidates,id+' dispatch candidates')
  }
  return {...gate(model),sourceSHA256,runtime}
}

export function programChecks(record,gate) {
  const samples=boundaryPrograms()
  assert.deepEqual([...samples.keys()].sort(),Object.keys(measured).sort(),'Missing execution sample')
  for(const [id,sample] of samples)
    record('probe-program/'+id,programObservation(id,sample,measured[id],gate))
}
