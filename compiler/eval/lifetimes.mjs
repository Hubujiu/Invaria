import assert from 'node:assert/strict'
import { compile } from '../model.mjs'
import { navigatorFor } from '../query.mjs'
import { verdict } from '../verdict.mjs'
import { hash, json } from '../snapshot.mjs'
import { cases, client, worker, lifetimeFixture } from '../test/lifetime-cases.mjs'
import { cases as extended, fixture } from '../test/lifetime-audit-cases.mjs'
import { cases as lambdas, fixture as lambdaFixture } from '../test/lambda-cases.mjs'
import { cases as copies, fixture as copyFixture } from '../test/lambda-copy-cases.mjs'
import measured from './lifetime-runtime.json' with {type:'json'}

export function lifetimeSource(id){
  if(cases.includes(id))return {...lifetimeFixture(id),client,worker}
  if(lambdas.includes(id))return lambdaFixture(id)
  if(copies.includes(id))return copyFixture(id)
  assert(extended.includes(id),'Unknown C++ fixture '+id)
  return fixture(id)
}

// Neither a check nor an evaluation launches a native binary. Only the
// separate trusted test command replays the frozen two-request measurements.
export function lifetimes(record){
  const ids=[...cases,...extended,...lambdas,...copies]
  assert.equal(new Set(ids).size,ids.length)
  assert.deepEqual(measured.map(([id])=>id),ids,'Incomplete C++ runtime observations')
  const at=s=>s.file+':'+s.line+':'+s.column
  for(const [id,digest,config,runtime] of measured){
    const {input,flag}=lifetimeSource(id)
    const sourceSHA256=hash(json(input.sources))
    assert.equal(digest,sourceSHA256,id+' C++ sources changed')
    assert.equal(config,flag??null,id+' build changed')
    const model=compile(input)
    const diagnostics=status=>model.diagnostics.filter(d=>d.status===status).map(d=>d.rule+'@'+at(d))
    const {rows}=navigatorFor(model).trace({start:client+'#Checkout',end:'stock'})
    const trace=rows.map(s=>[s.resolution??s.kind,s.to,at(s)])
    const proof=[...rows,...model.diagnostics.filter(d=>d.status==='unknown')]
      .filter(s=>s.proof?.origin).map(s=>[s.proof.detail,at(s.proof.origin)])
    record('native/'+id,{exit:verdict(model).exit,fail:diagnostics('violation'),unknown:diagnostics('unknown'),
      trace,proof,sourceSHA256,...(flag!==undefined&&{flag}),runtime})
  }
}
