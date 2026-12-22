import assert from 'node:assert/strict'
import test from 'node:test'
import { runCase, storageFixture } from '../eval/suites/django-resources.mjs'

const {models, ledger, entry, vault, invoice, backup} = storageFixture
const direct = ledger.replace('    document = models.FileField(storage=sink)\n','')
  .replace('obj.attach(pdf)','sink.save("invoice",pdf)')
const alias = direct.replace('as sink','as current\nsink = current')
const delegated = direct.replace('sink.save("invoice",pdf)','store(pdf)')+'\ndef store(pdf): sink.save("invoice",pdf)\n'
const config = {modules:{local:['src/client','src/ledger'],files:'src/files'},
  entities:{objects:{owner:'files',binding:vault,public:['archive']}}}

const memberStore = direct.replace('    def collect','    store = sink\n    def collect').replace('sink.save','self.store.save')
const helperStore = direct.replace('sink.save("invoice",pdf)','persist_pdf(pdf)')+
  '\ndef persist_pdf(pdf, store=sink): return store.save("invoice", pdf)\n'
test('Storage selected by a manager attribute or a default parameter retains policy and change evidence',async()=>{
  for (const use of [memberStore,helperStore,helperStore.replace('pdf, store=sink','pdf, *, store=sink'),
    direct.replace('def collect(self, pdf)','def collect(self, pdf, store=sink)').replace('sink.save','store.save')]) {
    await runCase(async({id,run,context,generate,approve,edges,put})=>{
      assert.deepEqual(context.issue.storageHints?.map(h=>[h.storage,h.incomplete]),[[vault,true]])
      const {uncertainty:u} = await run('uncertainty inspect',{id})
      assert.deepEqual([u.scope,u.action,u.relatedResources],['CRITICAL_PROTECTED','block',[vault]])
      assert.deepEqual((await generate([invoice],true)).counts,{partial:1})
      assert.deepEqual((await generate()).counts,{partial:1})
      await approve('ai')
      assert.deepEqual(await edges(),[])
      put({[models]:use.replace('files.backends','files.alternate')})
      const changed = await run('sync')
      assert.deepEqual(changed.stale,[id])
      assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
      assert.deepEqual((await run('bindings context',{ids:[id]})).items[0].context.issue.storageHints.map(h=>h.storage),[backup])
    },{[models]:use,'invaria.json':config})()
  }
})

test('A supplied helper argument displaces its default and an unrelated attribute is never a receiver',async()=>{
  for (const choice of ['other','store=other']) {
    const use = 'from files.alternate import vault as other\n'+helperStore.replace('persist_pdf(pdf)','persist_pdf(pdf, '+choice+')')
    await runCase(async({context,generate})=>{
      assert.deepEqual(context.issue.storageHints.map(h=>h.storage),[backup])
      assert.deepEqual((await generate([invoice],true)).counts,{partial:1})
    },{[models]:use})()
  }
  await runCase(async({context})=>{
    assert.equal(context.issue.storageHints,undefined)
  },{[models]:memberStore.replace('self.store.save','pdf.store.save')})()
})

test('A direct manager storage call needs owner review before a vote',runCase(
  async({id,run,context,edges,facts})=>{
    assert.deepEqual(context.issue.storageHints.map(h=>h.storage),[vault])
    const {uncertainty:u} = await run('uncertainty inspect',{id})
    assert.deepEqual([u.scope,u.action],['CRITICAL_PROTECTED','block'])
    assert(u.entities.includes('objects'))
    assert.deepEqual(u.relatedResources,[vault])
    assert((await run('refs',{target:vault,kind:'unknown'})).items.some(r=>r.uncertaintyId===id))
    assert(!facts.accesses.some(a=>a.from===entry+'#upload'))
    assert.deepEqual(await edges(),[])
  },{[models]:direct,'invaria.json':config}))

for (const [name,source] of [['direct',direct],['alias',alias],['helper',delegated]]) {
  test('A manager cannot omit an identified '+name+' storage write',runCase(
    async({context,generate})=>{
      assert.deepEqual((await generate([invoice],true)).counts,{partial:1})
      assert.deepEqual(context.issue.storageHints?.map(h=>h.storage),[vault])
      assert.deepEqual((await generate([invoice,vault],true)).counts,{proposed:1})
    },{[models]:source}))
}

test('Retargeting the imported storage retracts a direct manual review',runCase(
  async({run,put,id,edges})=>{
    await run('uncertainty resolve',{id,supplementalFacts:{accesses:[invoice,vault].map(binding=>({
      from:entry+'#upload',binding,kind:'write'}))},rationale:'Review manager storage.'})
    assert.equal((await edges()).length,2)
    put({[models]:direct.replace('files.backends','files.alternate')})
    const changed = await run('sync')
    assert.deepEqual(changed.stale,[id])
    assert.deepEqual(await edges(),[])
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
  },{[models]:direct}))

test('The same textual module alias can point to a new store and must expire no-write votes',runCase(
  async({run,put,id})=>{
    const pair = {analysts:Object.fromEntries(['proposer','reviewer'].map(role=>[role,{id:role,async analyze(){
      return {effect:'no-write',targets:[],evidence:[invoice],complete:false,rationale:'Review input test.'}
    }}]))}
    assert.deepEqual((await run('bindings generate',{ids:[id]},pair)).counts,{'no-write':1})
    assert.equal((await run('sync',{reanalyze:true},pair)).reanalysis.total,0)
    put({[models]:alias.replace('files.backends','files.alternate')})
    const changed = await run('sync',{reanalyze:true},pair)
    assert.deepEqual(changed.reanalysis.counts,{'no-write':1})
    assert.equal(changed.reanalysis.items[0].expired,true)
    assert.equal((await run('sync',{reanalyze:true},pair)).reanalysis.total,0)
  },{[models]:alias}))

const manager = 'src/ledger/managers.py'
const body = direct.slice(direct.indexOf('class Invoices('),direct.indexOf('class Invoice('))
const provider = 'from django.db import models\nfrom files.backends import vault as sink\n'+body
const namesake = direct.replace(body,'from ledger.managers import Invoices\n')+
  '\nfrom files.alternate import vault as other\ndef collect(): other.delete("dead")\n'

test('Package exports, renamed imports and ordinary forwarding modules keep store ownership open',async()=>{
  for (const [file,module,exported,ref] of [
    ['__init__','files','from .backends import vault','vault'],
    ['stores','files.stores','from files.backends import vault','vault'],
    ['renamed','files.renamed','from files.backends import vault as archive_store','archive_store']
  ]) for (const use of [direct,ledger]) {
    const path = 'src/files/'+file+'.py', source = use.replace('files.backends import vault',module+' import '+ref)
    await runCase(async({id,run,context,generate,approve,put,edges})=>{
      assert.equal(context.issue.storageHints.length,1)
      const [hint] = context.issue.storageHints
      assert.equal(hint.storage,vault)
      assert(hint.incomplete)
      const {uncertainty:u} = await run('uncertainty inspect',{id})
      assert.deepEqual([u.scope,u.action,u.relatedResources],['CRITICAL_PROTECTED','block',[vault]])
      assert((await run('refs',{target:vault,kind:'unknown'})).items.some(r=>r.uncertaintyId===id))
      assert.deepEqual((await generate([invoice],true)).counts,{partial:1})
      assert.deepEqual((await generate()).counts,{partial:1})
      await approve('ai')
      assert.deepEqual(await edges(),[])
      put({[path]:exported.replace('backends','alternate')+'\n'})
      const change = await run('sync')
      assert.deepEqual(change.stale,[id])
      const [next] = (await run('bindings context',{ids:[id]})).items
      assert.deepEqual(next.context.issue.storageHints.map(h=>h.storage),[backup])
      assert.equal(change.factsSha,(await run('sync',{full:true})).factsSha)
    },{[models]:source,[path]:exported+'\n','invaria.json':config})()
  }
})

test('Only module imports can forward a store, and a third-party change invalidates its definition',async()=>{
  const path = 'src/files/bridge.py'
  await runCase(async({context,id,run,put,edges})=>{
    assert.equal(context.issue.storageHints,undefined)
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.relatedResources,undefined)
    put({[path]:'from files.backends import vault\n'})
    await run('sync')
    assert.deepEqual((await run('uncertainty inspect',{id})).uncertainty.relatedResources,[vault])
    await run('uncertainty resolve',{id,binding:vault,kind:'write',rationale:'Review forwarding path.'})
    put({'src/client/patch.py':'from files.bridge import vault\nvault.save = override\n'})
    const changed = await run('sync')
    assert.deepEqual(changed.stale,[id])
    assert.deepEqual(await edges(),[])
    const [next] = (await run('bindings context',{ids:[id]})).items
    assert.deepEqual(next.context.issue.storageHints.map(h=>h.storage),[null])
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
  },{[models]:direct.replace('files.backends','files.bridge'),[path]:'def unrelated():\n    from files.backends import vault\n',
    'invaria.json':config})()
})

test('A forwarded manager retains its store, but never proves complete dispatch',async()=>{
  for (const [module,file] of [['ledger','__init__'],['ledger.public','public']]) {
    const path = 'src/ledger/'+file+'.py'
    const use = direct.replace(body,'from '+module+' import Invoices\n')
    await runCase(async({context,generate,id,run,put,approve,edges})=>{
      assert.deepEqual(context.issue.providerModules,[path])
      assert.deepEqual(context.issue.storageHints.map(h=>h.storage),[vault])
      assert.deepEqual((await run('uncertainty inspect',{id})).uncertainty.relatedResources,[vault])
      assert.deepEqual((await generate([invoice],true)).counts,{partial:1})
      assert.deepEqual((await generate()).counts,{partial:1})
      await approve('ai')
      assert.deepEqual(await edges(),[])
      put({[path]:'from ledger.managers import Invoices\nconfigure(Invoices)\n'})
      const changed = await run('sync')
      assert.deepEqual(changed.stale,[id])
      assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
    },{[manager]:provider,[models]:use,[path]:'from ledger.managers import Invoices\n','invaria.json':config})()
  }
})

test('An unrelated module-level function sharing a manager method name cannot authorize an extra store',runCase(
  async({context,generate})=>{
    assert.deepEqual(context.issue.storageHints?.map(h=>h.storage),[vault])
    assert(!context.symbols.some(s=>s.id===backup))
    assert.deepEqual((await generate([invoice,vault],true)).counts,{proposed:1})
    assert(!(await generate([invoice,vault,backup],true)).counts.proposed)
  },{[manager]:provider,[models]:namesake}))

test('Removing a file declaration or altering the selected helper cannot preserve a complete review',async()=>{
  for (const [source,edits] of [
    [alias,{[models]:alias.replace('files.backends','files.alternate')}],
    [delegated,{[models]:delegated.replace('sink.save','sink.other.save')}],
    [direct,{'src/extra/patch.py':'from files.backends import vault\nvault.delete = replacement\n'}]
  ]) await runCase(async({put,id,generate,approve,run,edges})=>{
    assert.deepEqual((await generate()).counts,{proposed:1})
    await approve()
    assert.equal((await edges()).length,2)
    put(edits)
    const changed = await run('sync')
    assert.deepEqual(changed.stale,[id])
    assert.deepEqual(await edges(),[])
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
    if (source===direct) assert.deepEqual((await generate([invoice],true)).counts,{partial:1})
  },{[models]:source})()
})

test('Reflected, conditional and forwarded stores are review candidates with open effects',async()=>{
  const helper = '\ndef send(content, store): store.save("name", content)\n'
  for (const [call,stores] of [
    ['getattr(sink, "save")("invoice",pdf)',[vault]],
    ['send(pdf, sink)',[vault]],['send(store=sink, content=pdf)',[vault]],
    ['target = sink if pdf else extra\n        target.save("invoice",pdf)',[vault,backup]]
  ]) {
    const source = 'from files.alternate import vault as extra\n'+direct.replace('sink.save("invoice",pdf)',call)+helper
    await runCase(async({id,run,context,generate,edges})=>{
      const hints = context.issue.storageHints
      assert.deepEqual(hints.map(h=>h.storage).sort(),[...stores].sort())
      assert(hints.every(h=>h.incomplete),call)
      assert.deepEqual((await run('uncertainty inspect',{id})).uncertainty.relatedResources,[...stores].sort())
      assert.deepEqual((await generate([invoice],true)).counts,{partial:1})
      assert.deepEqual((await generate([invoice,...stores],true)).counts,{partial:1})
      assert.deepEqual(await edges(),[])
    },{[models]:source})()
  }
})

test('QuerySet evaluation checks file effects on the active hook independently of the method call',async()=>{
  const use = 'from ledger.models import Invoice\ndef upload(pdf): return list(Invoice.objects.all())\n'
  for (const [operation,expected] of [
    ['obj.document.delete()',null],['purge(obj)',null],
    ['obj.document.storage.delete("old")',null],['sink.delete("old")',vault]
  ]) {
    const source = `from django.db import models
from files.backends import vault as sink
class Invoices(models.QuerySet):
    def __iter__(self):
        for obj in super().__iter__():
            ${operation}
            yield obj
class Invoice(models.Model):
    objects = Invoices.as_manager()
${expected ? '' : '    document = models.FileField(storage=sink)'}
def purge(row):
    row.document.delete()
def list():
    raise RuntimeError('unrelated')
`
    await runCase(async({context,generate,edges,run,id})=>{
      assert.equal(context.issue.method,'list')
      assert(!context.truncated)
      assert(!context.symbols.some(s=>s.id===models+'#list'))
      assert.deepEqual(context.issue.storageHints.map(h=>[h.method,h.storage]),[['delete',expected]])
      assert.deepEqual((await run('uncertainty inspect',{id})).uncertainty.relatedResources,[vault])
      assert.deepEqual((await generate([invoice],true)).counts,{partial:1})
      if (expected) assert.deepEqual((await generate([invoice,vault],true)).counts,{proposed:1})
      assert.deepEqual(await edges(),[])
    },{[models]:source,[entry]:use})()
  }
})
