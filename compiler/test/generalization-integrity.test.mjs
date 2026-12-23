import test from 'node:test'
import assert from 'node:assert/strict'
import {checkBatch} from './generalization/population.mjs'

const site = {file:'api.ts',line:2,column:3}
const entry = ['api.ts',2,3,'Api.save']
const target = ['data.ts',1,1,'Store.value']
const groupNames = ['resources','routes']

function sample(group) {
  // Separate static and hypothetical paths to the same operation are valid.
  const effects = {complete:false,frontiers:1,
    confirmed:[{kind:'write',target,path:[['api.ts',4,5,'write','static']]}],
    possible:[{kind:'write',target,path:[['api.ts',5,5,'call','candidate'],['data.ts',8,3,'write','static']]}]}
  const row = group==='resources' ? {site:0,declaration:entry,...effects} :
    {site:0,calls:[],candidates:[],writes:[],issues:[],inputs:[entry],referencesInside:[],invoked:false,
      effects:[{input:entry,...effects}]}
  return structuredClone(row)
}

function validate(group,row) {
  const identity = {group,repo:'demo/store'}
  checkBatch({...identity,errors:[],rows:[row]},identity,[site])
}

for (const group of groupNames) {
  const check = change=>{
    const row = sample(group)
    change(group==='resources' ? row : row.effects[0])
    validate(group,row)
  }
  test(group+' validate the entire witness before crediting a static or possible effect',()=>{
    check(()=>{})
    check(r=>{r.possible[0].path = [['api.ts',7,3,'write','candidate']]})
    check(r=>{r.confirmed.push({kind:'read',target,path:[['api.ts',6,1,'read','static']]})})
    for (const corrupt of [
      r=>{r.confirmed = r.possible.splice(0)},
      r=>{r.possible[0].path[0][4] = 'static'},
      r=>{r.confirmed[0].path[0][4] = 'reviewed'},
      r=>{r.confirmed[0].path = []},
      r=>{r.possible[0].path[0][3] = 'write'},
      r=>{r.possible[0].path[1][3] = 'read'},
      r=>{r.confirmed[0].kind = 'call'},
      r=>{r.possible[0].path[0][2] = 0},
      r=>{r.confirmed[0].target = ['data.ts',1,null,'Store.value']},
      r=>{r.possible[0].target = ['data.ts',1,1]},
      r=>{r.confirmed.push(structuredClone(r.confirmed[0]))}
    ]) assert.throws(()=>check(corrupt),assert.AssertionError)
  })

  test(group+' reject incompatible completeness, truncation and frontier counts',()=>{
    check(r=>{r.truncated = true})
    check(r=>{r.possible = []; r.frontiers = 0; r.complete = true})
    for (const corrupt of [
      r=>{r.complete = true},
      r=>{r.complete = 'false'},
      r=>{r.frontiers = 0},
      r=>{r.frontiers = -1},
      r=>{r.truncated = 'false'},
      r=>{r.possible = []; r.frontiers = 0; r.truncated = true; r.complete = true}
    ]) assert.throws(()=>check(corrupt),assert.AssertionError)
  })
}

test('unmatched and ambiguous storage entries stay in the census without paths or declarations',()=>{
  const check = row=>validate('resources',row)
  for (const unmatched of [0,2]) check({site:0,unmatched})
  for (const unmatched of [1,-1,1.5]) assert.throws(()=>check({site:0,unmatched}),assert.AssertionError)
  const row = sample('resources')
  for (const key of ['declaration','confirmed','possible','complete','frontiers','truncated']) {
    assert.throws(()=>check({site:0,unmatched:0,[key]:row[key] ?? true}),assert.AssertionError)
  }
  row.declaration[2]++
  assert.throws(()=>check(row),assert.AssertionError)
})

test('route effects belong to the supplied handlers and invocation follows actual calls',()=>{
  const check = change=>{
    const row = sample('routes')
    change(row)
    validate('routes',row)
  }
  check(r=>{r.calls = [entry]; r.invoked = true})
  check(r=>{r.candidates = [entry]})
  for (const corrupt of [
    r=>{r.entries = [entry]},
    r=>{r.effects = []},
    r=>{r.effects[0].input = ['api.ts',2,4,'Api.save']},
    r=>{r.inputs.push(entry); r.effects.push(r.effects[0])},
    r=>{r.invoked = true},
    r=>{r.calls = [entry]}
  ]) assert.throws(()=>check(corrupt),assert.AssertionError)
})

test('a conditional witness needs one consumption step and cannot masquerade as a primary path',()=>{
  const row = sample('resources')
  const path = [['api.ts',2,4,'call','candidate'],['api.ts',4,2,'consume','conditional'],['data.ts',9,1,'write','static']]
  Object.assign(row,{deferred:[{kind:'write',target,consumption:'async',path}],unmatchedReturns:0,deferredTruncated:false})
  validate('resources',row)
  for (const corrupt of [
    r=>r.deferred[0].path.splice(1,1),
    r=>r.deferred[0].path.push(path[1]),
    r=>r.deferred[0].path.unshift(path[1]),
    r=>r.deferred[0].path[1][4]='static',
    r=>r.deferred[0].consumption='forward',
    r=>r.confirmed=r.deferred.splice(0),
    r=>r.possible[0].path=path,
    r=>r.unmatchedReturns=-1,
    r=>r.deferredTruncated=null,
    r=>{ r.possible=[]; r.complete=true; r.frontiers=0 }
  ]) {
    const bad = structuredClone(row)
    corrupt(bad)
    assert.throws(()=>validate('resources',bad),assert.AssertionError)
  }
})

test('expanded operation evidence retains each original witness and cannot leak between evidence buckets',()=>{
  const row = sample('resources')
  const {confirmed,possible} = structuredClone(row)
  confirmed.push({kind:'write',target,path:[['api.ts',8,5,'write','static']]})
  row.operations = {confirmed,possible}
  validate('resources',row)
  for (const corrupt of [
    r=>r.operations.confirmed.shift(),
    r=>r.operations.possible.push(r.operations.confirmed.pop()),
    r=>r.operations.confirmed.push(r.operations.confirmed[1]),
    r=>r.operations.confirmed[1].target[3]='Other.value',
    r=>r.operations.confirmed[1].argument=[3,-1],
    r=>r.operations.deferred=[]
  ]) {
    const altered = structuredClone(row)
    corrupt(altered)
    assert.throws(()=>validate('resources',altered))
  }
})
