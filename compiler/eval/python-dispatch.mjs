import assert from 'node:assert/strict'
import {hash,json} from '../snapshot.mjs'
import {compile} from '../model.mjs'
import {cases,client,pythonFixture} from '../test/python-dispatch-cases.mjs'
import measurements from './runtime/probe-python.json' with {type:'json'}

export function pythonDispatch(record,gate) {
  assert.deepEqual(Object.keys(measurements),cases)
  for(const id of cases){
    const input=pythonFixture(id),model=compile(input)
    const data=measurements[id]
    assert.equal(data.sourceSHA256,hash(json(input.sources)),id+' source changed')
    const here=s=>s.file===client
    const at=s=>s.line+':'+s.column
    const sites=[
      ...model.facts.accesses.filter(here).map(s=>[s.kind,s.method,at(s)]),
      ...model.facts.calls.filter(here).map(s=>['call',s.to,at(s)]),
      ...(model.facts.references??[]).filter(here).map(s=>['reference',s.to,at(s)])]
    const candidates=model.diagnostics.flatMap(d=>d.proof?.candidates??[]).map(c=>c.target+':'+c.surface)
    record('probe-python/'+id,{...gate(model),sites,candidates,...data})
  }
}
