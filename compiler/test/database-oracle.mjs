// The expected row events and final balances come from reviewed cases, not
// the compiler. The two implementations have different SQLite hook behavior.
import assert from 'node:assert/strict'
import {sites,table} from './jdbc-cases.mjs'

export function compare(model,suite,observe) {
  const records=suite.cases.map(c=>{
    const observed=observe(c)
    const {id,operation,remaining}=observed
    assert.equal(id,c.id)
    assert.equal(operation,c.operation,id)
    assert.equal(remaining,c.qty,id)
    const {issues,effects,kind}=(suite.sites??sites)(model,id,suite.file)
    assert.equal(kind,c.expect,id)
    assert(effects.every(a=>a.binding===table && a.database==='warehouse.db'),id)
    if(operation && operation!=='SELECT') {
      assert(issues.length,id)
      if(kind==='review'){
        assert.equal(effects.length,0,id)
        assert(issues.every(d=>d.status==='unknown'),id)
      }else{
        assert.deepEqual(issues.map(d=>d.rule),['OWNER_WRITE'],id)
        // A helper may fetch last_insert_rowid() without reading a table.
        assert.deepEqual(effects.map(a=>a.method),operation.split(' ').filter(op=>op!=='SELECT'),id)
      }
    }else {
      assert.deepEqual(issues,[],id)
      assert.deepEqual(effects.map(a=>a.kind),c.expect==='read'?['read']:[],id)
    }
    return {...observed,sites:effects.map(a=>[a.kind,a.method,a.line,a.column]),
      gate:issues.map(d=>[d.rule,d.line,d.column]),classification:kind}
  })
  const writes=records.filter(r=>r.operation && r.operation!=='SELECT')
  const uncertainWrites=writes.filter(r=>r.classification==='review').length
  return {records,summary:{cases:records.length,writes:writes.length,preciseWrites:writes.length-uncertainWrites,
    uncertainWrites,nonWrites:records.length-writes.length}}
}
