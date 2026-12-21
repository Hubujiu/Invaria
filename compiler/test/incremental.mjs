import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { root } from './fixture.mjs'
import { reviewExtractor } from '../facts.mjs'
import { review } from '../pr.mjs'
import { verdict } from '../verdict.mjs'
import { snapshot, json } from '../snapshot.mjs'
import { render } from '../render.mjs'
import { variations } from './variations.mjs'

const four = snapshot(path.join(root,'examples/polyglot/bridge'))
const order = 'src/orders/checkout.py'
const write = variations('bridge',four.sources[order]).direct
const edit = (name,text)=>({...four,sources:{...four.sources,[name]:text}})
test('incremental PR is byte-identical to two independent builds including ABI, diff, verdict and map',()=>{
  const head = edit(order,write)
  const log = []
  const cached = review(four,head,{onGroup:g=>log.push(g)})
  const full = review(four,head,{incremental:false})
  assert.equal(json(cached),json(full))
  assert.equal(json(verdict(cached)),json(verdict(full)))
  assert.equal(render(cached),render(full))
  assert.deepEqual(log.filter(g=>g.reused).map(g=>g.id),['clang','rust'])
  assert.deepEqual(cached.diagnostics.map(d=>[d.rule,d.file,d.line]),[['OWNER_WRITE',order,12]])
})
test('changing a provider relinks untouched consumers and removes invalid foreign edges',()=>{
  const file='src/inventory/mod.rs'
  const result=review(four,edit(file,four.sources[file].replace('fn Reserve','fn Missing')))
  assert(result.diagnostics.some(d=>d.rule==='UNRESOLVED' && d.file===order))
  assert(!result.facts.calls.some(c=>c.file===order))
  assert.equal(verdict(result).exit,1)
})
test('renames, edits, deletions, previously returned objects and session boundaries cannot poison reuse',()=>{
  const groups=[]
  const extract=reviewExtractor(g=>groups.push(g))
  const source={'src/a/state.py':'def state(): return 1\n'}
  const g=extract(source)
  g.symbols.length=0
  g.exports['src/a/state.py#state']='bad'
  assert.equal(extract(source).symbols.length,1)
  assert.equal(extract(source).exports['src/a/state.py#state'],'src/a/state.py#state')
  extract({'src/a/other.py':Object.values(source)[0]})
  extract({...source,'src/a/other.py':''})
  extract(source)
  extract({'src/a/state.py':'def state(): return 2\n'})
  reviewExtractor(g=>groups.push(g))(source)
  assert.deepEqual(groups.map(g=>g.reused),[false,true,true,false,false,false,false,false])
})
