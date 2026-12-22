import assert from 'node:assert/strict'
import test from 'node:test'
import { runCase, storageFixture } from '../eval/suites/django-resources.mjs'

const {models,invoice,vault,backup} = storageFixture
const config = {modules:{local:['src/client','src/ledger'],files:'src/files'},
  entities:{objects:{owner:'files',binding:vault,public:['archive']}}}
const stores = [vault,backup].sort()
const provider = models+'#Invoices.collect'
const choose = `if pdf:
    selected = primary
else:
    selected = secondary`
const project = code=>({'invaria.json':config,[models]:`from django.db import models
from files.backends import vault as primary
from files.alternate import vault as secondary
class Invoices(models.Manager):
    def collect(self, pdf):
        ${code.replaceAll('\n','\n        ')}
        return self.create()
class Invoice(models.Model):
    objects = Invoices()
`})

test('Branch-selected stores require owner review even when both readers omit them',async()=>{
  for (const [code,method] of [
    [choose+'\nselected.save("invoice", pdf)','save'],
    ['selected = primary\nif pdf:\n    selected = secondary\nselected.delete("old")','delete'],
    ['selected: object = primary\nif pdf: selected = secondary\nselected.delete("old")','delete'],
    ['selected: object\n'+choose+'\nselected.save("invoice", pdf)','save'],
    [choose+'\ncopy = selected\ncopy.save("invoice", pdf)','save']
  ]) await runCase(async({facts,id,context,run,generate,approve,edges})=>{
    const call = facts.anchors.find(a=>a.from===provider && a.chain?.at(-1)?.name===method)
    assert.deepEqual(call.receiverChoices,stores,code)
    assert.equal(call.target,undefined)
    assert.deepEqual(context.issue.storageHints,stores.map(storage=>({from:provider,method,storage,incomplete:true})))
    const {uncertainty:u} = await run('uncertainty inspect',{id})
    assert.deepEqual([u.scope,u.action],['CRITICAL_PROTECTED','block'])
    assert.deepEqual(u.relatedResources,stores)
    assert(u.entities.includes('objects'))
    for (const target of stores) {
      assert(!facts.accesses.some(a=>a.binding===target))
      assert((await run('refs',{target,kind:'unknown'})).items.some(r=>r.uncertaintyId===id))
    }
    assert.deepEqual((await generate([invoice],true)).counts,{partial:1})
    assert.deepEqual((await generate([invoice,...stores])).counts,{partial:1})
    await approve('ai')
    assert.deepEqual(await edges(),[])
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.action,'block')
  },project(code))()
})

const files = project(choose+'\nselected.save("invoice", pdf)')
test('Retargeting an import expires the branch review without editing the manager body',runCase(
  async({facts,id,run,put,edges})=>{
    await run('uncertainty resolve',{id,binding:invoice,kind:'write',rationale:'Review both branches.'})
    assert.equal((await edges()).length,1)
    put({[models]:files[models].replace('files.alternate','files.backends')})
    const changed = await run('sync')
    assert.deepEqual(changed.stale,[id])
    assert.deepEqual(await edges(),[])
    const {facts:next} = await run('facts')
    const digest = f=>f.symbols.find(s=>s.id===provider).astDigest
    assert.equal(digest(next),digest(facts))
    assert.deepEqual(next.uncertainties.find(u=>u.id===id).storageUses,
      [{from:provider,method:'save',storage:vault,incomplete:true}])
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
  },files))

test('Reassigned models and shadowed names never inherit an unrelated storage choice',async()=>{
  for (const code of [
    choose+'\nselected = self.model()\nselected.save()',
    choose+'\n[selected.save() for selected in self.all()]',
    choose+'\n(lambda selected: selected.save())(self.model())',
    choose+'\ndef emit(selected): selected.save()\nemit(self.model())',
    'primary = self.model()\nsecondary = self.model()\n'+choose+'\nselected.save()'
  ]) await runCase(async({id,facts,context,run})=>{
    assert(!facts.anchors.some(a=>a.receiverChoices?.some(key=>stores.includes(key))),code)
    assert.equal(context.issue.storageHints,undefined,code)
    const {uncertainty:u} = await run('uncertainty inspect',{id})
    assert.equal(u.relatedResources,undefined,code)
    assert.deepEqual([u.scope,u.action],['INTERNAL_CONTAINED','warn'])
  },project(code))()
})
