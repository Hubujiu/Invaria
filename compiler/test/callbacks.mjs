import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compile } from '../model.mjs'
import { snapshot } from '../snapshot.mjs'
import { root } from './fixture.mjs'
import path from 'node:path'

function add(language,file,body) {
  const input=snapshot(path.join(root,'examples/polyglot',language))
  return compile({...input,sources:{...input.sources,[file]:input.sources[file]+'\n'+body+'\n'}})
}
for(const [lang,ext,expose,wrapper,direct,read] of [
  ['typescript','ts','export function leaks() {return [Hold]}',
    'export function leaks(){return () => { Stock.clear() }}',
    'export function jobs(){const run: typeof Hold=Hold; return run("tea",3)}',
    'export function lookup(){return () => Stock.get("tea")}'],
  ['python','py','def leaks(): return [Hold]',
    'def leaks():\n    def drop():\n        Stock.clear()\n    return drop',
    'def jobs():\n    run = Hold\n    return run("tea", 3)',
    'def lookup():\n    def read():\n        return Stock.get("tea")\n    return read']
]){
  const file='src/inventory/api.'+ext
  test(lang+' escapes keep references distinct from calls, including nested writers',()=>{
    for(const text of [expose,wrapper]){
      const m=add(lang,file,text)
      const [ref]=m.facts.references
      assert.equal(ref.context,'callback')
      assert.equal(ref.from,file+'#leaks')
      assert(!m.facts.calls.some(c=>c.from===ref.from))
      assert.deepEqual(m.diagnostics.map(d=>d.rule),['UNCERTAIN'])
      const [first,last]=m.diagnostics[0].trace
      assert.equal(first.from,ref.from)
      assert.equal(first.to,ref.to)
      assert.equal(last.from,ref.to)
      assert(last.binding.endsWith('#Stock'))
    }
    const safe=add(lang,file,direct+'\n'+read)
    assert.deepEqual(safe.diagnostics,[])
    assert(safe.facts.calls.some(c=>c.from===file+'#jobs'&&c.to===file+'#Hold'))
    assert(!safe.facts.references.some(c=>c.from===file+'#jobs'))
  })
}
test('Django queries captured before assignment in a nested function retain the model binding',()=>{
  const m=add('django','src/orders/checkout.py',
    'from ledger.models import Stock\ndef jobs():\n    def run():\n        rows.delete()\n    rows = Stock.objects.filter(pk=1)\n    run()')
  assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.line,d.column]),[['OWNER_WRITE',11,14]])
  assert(m.facts.accesses.some(a=>a.from.endsWith('#jobs.<locals>.run')&&a.method==='delete'))
})
