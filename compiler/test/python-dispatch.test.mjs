import test from 'node:test'
import assert from 'node:assert/strict'
import {pythonFixture,client} from './python-dispatch-cases.mjs'
import {compile} from '../model.mjs'
import {review} from '../pr.mjs'
import {gateObservation} from '../eval/matrix.mjs'
import {pythonDispatch} from '../eval/python-dispatch.mjs'
import {json} from '../snapshot.mjs'

test('Python rebindings do not retain stale targets or pretend a borrowed function ran',()=>{
  const seen={}
  pythonDispatch((key,o)=>{seen[key.split('/')[1]]=o},m=>gateObservation(m,2))
  const clear=['direct','alias','nestedCapture','nestedAssignment','iteration','wildcard','dictionaryRead']
  for(const [name,o] of Object.entries(seen)){
    if(clear.includes(name)){
      assert.equal(o.exit,0,name)
      assert.deepEqual(o.runtime,o.alternate,name)
      assert.equal(o.sites.length,1)
    }else if(name==='internal'||name==='dictionaryWrite'){
      assert.equal(o.exit,1)
      assert.equal(o.fail.length,1)
    }else{
      assert.equal(o.exit,1,name)
      assert(o.unknown.length,name)
      assert(o.sites.every(([kind])=>kind==='reference'||kind==='unknown'),name)
    }
  }
  assert.deepEqual(seen.member.alternate,[true,9,true,11])
  assert.deepEqual(seen.method.alternate,[12,null,0,null])
  assert.deepEqual(seen.exception.runtime,['TypeError',12,'TypeError',12])
  assert.deepEqual(seen.alternatives.candidates,['src/inventory/api.py#Hold:private','src/inventory/api.py#Reserve:entry'])
})

test('nested default expressions and outer assignment expressions still invalidate a literal',()=>{
  for(const body of ['def inner(param=(name := "Hold")): pass',
    'items = [(name := "Hold") for _ in (1,)]',
    'def change():\n        nonlocal name\n        name = "Hold"\n    change()']){
    const input=pythonFixture('iteration')
    input.sources[client]=input.sources[client].replace('values = [name for name in ("Hold",)]',body)
    const m=compile(input)
    assert(m.diagnostics.some(d=>d.status==='unknown'),body)
    assert(!m.facts.calls.some(c=>c.file===client && c.to.endsWith('#Reserve')),body)
  }
})

test('new capture blocks the PR and changing the list of entry points cannot resolve runtime ambiguity',()=>{
  const good=pythonFixture('wildcard'),bad=pythonFixture('member')
  const m=review(good,bad)
  assert.deepEqual(gateObservation(m,2).pr,[1,0,0])
  const policy=JSON.parse(bad.policy)
  policy.entities.stock.public.push('Hold')
  const relaxed=gateObservation(review(bad,{...bad,policy:json(policy)}),2)
  assert.equal(relaxed.review,true)
  assert.equal(relaxed.exit,1)
  assert.deepEqual(relaxed.pr,[0,1,0])
  assert.deepEqual(gateObservation(review(bad,good),2).pr,[0,0,1])
})
