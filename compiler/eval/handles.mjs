import assert from 'node:assert/strict'
import {compile} from '../model.mjs'
import {client,openReceivers} from '../test/handle-cases.mjs'
import {handleObservations} from '../test/handle-runtime.mjs'
import {sameMembers} from './oracle.mjs'

const at=r=>r.line+':'+r.column
const api=id=>{
  assert.match(id,/^src\/inventory\/\w+\.java#\w+$/)
  return id.slice('src/inventory/'.length).replace('.java#','#')
}

// One stock ledger, multiple methods. Partition by the actual source range,
// never pretend to have invoked the gate independently for each method.
export function handles(record,gate) {
  const {input,cases,actual}=handleObservations()
  const model=compile(input)
  assert.equal(gate(model).exit,1)
  sameMembers('JVM runtime methods',Object.keys(actual),[...cases.map(c=>c.id),...openReceivers.map(id=>id+'Guard')])
  const assigned=new Set()
  for(const {id,start,end} of cases) {
    const here=r=>r.file===client && r.line>=start && r.line<=end
    const calls=model.facts.calls.filter(here)
    const accesses=model.facts.accesses.filter(here)
    const issues=model.diagnostics.filter(here)
    for(const row of [...calls,...accesses]) {
      assert.equal(row.from,client+'#'+id)
      assert.equal(row.proof.kind,'reflection')
    }
    for(const r of accesses)assert.equal(r.binding,'src/ledger/Data.java#Stock')
    for(const d of issues) {
      assert(!assigned.has(d.id),id+' overlapping case')
      assigned.add(d.id)
      assert.equal(d.status,d.rule==='UNRESOLVED'?'unknown':'violation')
    }
    const choices=issues.flatMap(d=>d.proof?.candidates??[])
    const origins=new Set([...calls,...issues].flatMap(d=>d.proof?.origin?[d.proof.origin.line]:[]))
    assert(origins.size<=1)
    const sites=[...calls.map(c=>api(c.to)+'@'+at(c)),
      ...accesses.map(r=>r.kind+'.'+r.method+'@'+at(r))]
    const findings=issues.map(d=>d.rule+'@'+at(d))
    if(findings.some(k=>k.startsWith('UNRESOLVED')))assert.deepEqual(sites,[])
    const observed={sites,gate:findings,...(origins.size?{lookup:[...origins][0]}:{}),
      ...(choices.length?{candidates:choices.map(o=>api(o.target)+':'+o.surface)}:{}),
      runtime:actual[id],...(openReceivers.includes(id)?{alternate:actual[id+'Guard']}:{})}
    record('jvm/'+id,observed)
  }
  assert.equal(assigned.size,model.diagnostics.length,'Unattributed JVM diagnostics')
}
