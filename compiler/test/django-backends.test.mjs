import assert from 'node:assert/strict'
import test from 'node:test'
import { runCase, storageFixture } from '../eval/suites/django-resources.mjs'

const {backend,models,provider,invoice,vault,ledger,cloud,configured} = storageFixture
const manager = 'src/files/manager.py', helper = 'src/files/helper.py', other = 'src/files/other.py'
const managerBody = ledger.slice(ledger.indexOf('class Invoices('),ledger.indexOf('class Invoice('))

test('A local namesake cannot hide the actual manager and its file write',runCase(
  async({context,generate,edges})=>{
    assert(context.sources.some(s=>s.role==='implementation' && s.symbol===manager+'#Invoices.collect'))
    assert.deepEqual(context.issue.storageHints.map(h=>h.storage),[vault])
    assert.deepEqual((await generate([invoice])).counts,{partial:1})
    assert.deepEqual(await edges(),[])
  },{[manager]:'from django.db import models\n'+managerBody,
    [models]:ledger.replace(managerBody,'from files.manager import Invoices\n')+'def collect(): pass\n'}))

test('An inherited FileField does not prove dispatch to a particular descriptor',runCase(
  async({facts,generate,edges})=>{
    assert.deepEqual(facts.resources.find(r=>r.id===invoice).fileFields,[{name:'document',storage:null}])
    assert.deepEqual((await generate([invoice])).counts,{partial:1})
    assert.deepEqual(await edges(),[])
  },{[models]:ledger.replace('class Invoice(', 'class Base(')+'class Invoice(Base):\n    pass\n'}))

const code = 'from files.helper import save_object\n'+cloud
const body = 'def save_object(key, stream): return "opaque"\n'
const libraries = {[helper]:body,[other]:body}
test('Direct use of an imported store requires coverage even without a file field',async()=>{
  const direct = ledger.replace('    document = models.FileField(storage=sink)\n','')
  for (const method of ['save','delete']) for (const opaque of [true,false]) {
    const call = method==='save' ? 'sink.save("invoice", pdf)' : 'sink.delete("invoice")'
    await runCase(async({context,generate,edges})=>{
      const [h] = context.issue.storageHints
      assert.deepEqual([h.storage,h.method,h.field,!!h.incomplete],[vault,method,undefined,opaque])
      assert(context.sources.some(s=>s.symbol===provider+'#Cloud'))
      assert.deepEqual((await generate([invoice],true)).counts,{partial:1})
      assert.deepEqual((await generate([invoice,vault],true)).counts,{[opaque?'partial':'proposed']:1})
      assert.deepEqual(await edges(),[])
    },{...configured,[models]:direct.replace('obj.attach(pdf)',call),
      [provider]:opaque?cloud.replace('django.core.files.storage','external'):cloud})()
  }
  await runCase(async({context,generate})=>{
    assert(!context.issue.storageHints)
    assert.deepEqual((await generate([invoice],true)).counts,{proposed:1})
  },{...configured,[models]:direct.replace('obj.attach(pdf)','sink.other.save("invoice", pdf)')})()
})

test('An explicit storage with custom truth semantics can fall back to the default backend',async()=>{
  for (const hook of ['__bool__','__len__']) {
    const altered = cloud+'    def '+hook+'(self): return '+(hook==='__bool__'?'False':'0')+'\n'
    await runCase(async({context,generate})=>{
      assert.equal(context.issue.storageHints[0].storage,null)
      assert.deepEqual((await generate([invoice])).counts,{partial:1})
    },{[backend]:altered+'vault = Cloud()\ndef archive(): pass\n'})()
    await runCase(async({context,generate})=>{
      assert(context.issue.storageHints[0].incomplete)
      assert.deepEqual((await generate()).counts,{partial:1})
    },{...configured,[provider]:altered})()
  }
})

for (const lazy of [false,true]) test('Storage helper, binding and base drift revoke '+(lazy?'configured':'direct')+' writes',async()=>{
  const path = lazy ? provider : backend
  const source = code+(lazy?'':'vault = Cloud()\ndef archive(): pass\n')
  const files = {...libraries,...(lazy && configured),[path]:source}
  for (const change of [
    {[helper]:body.replace('opaque','other')},
    {[path]:source.replace('files.helper','files.other')},
    {[path]:source.replace('import Storage','import InMemoryStorage as Storage')}
  ]) await runCase(async({context,generate,approve,put,run,edges,id})=>{
    assert(context.sources.some(s=>s.symbol===helper+'#save_object'))
    assert.deepEqual(context.symbols.find(s=>s.id===path+'#Cloud').bases,['django.core.files.storage.Storage'])
    assert.deepEqual((await generate()).counts,{proposed:1})
    await approve()
    assert.equal((await edges()).length,2)
    put(change)
    const changed = await run('sync')
    assert.deepEqual(changed.stale,[id])
    assert.deepEqual(await edges(),[])
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
    assert.deepEqual(await edges(),[])
    await assert.rejects(run('bindings preview'),{code:'STALE_PROPOSAL'})
  },files)()
})

test('Uninspected backend bases remain open even when two readers assert completeness',runCase(
  async({context,generate,edges})=>{
    assert.deepEqual(context.symbols.find(s=>s.id===provider+'#Cloud').bases,['other.framework.Store'])
    assert(context.issue.storageHints[0].incomplete)
    assert.deepEqual((await generate()).counts,{partial:1})
    assert.deepEqual(await edges(),[])
  },{...configured,[provider]:cloud.replace('django.core.files.storage import Storage','other.framework import Store as Storage')}))

const base = 'src/files/base.py'
const options = 'BUCKET = "reports"\nREGION = "north"\nROOT = "/data"\nURL = "/public"\n'
const subclass = `from files.base import Remote
from files.helper import BUCKET
class Cloud(Remote):
    bucket = BUCKET
`
const parent = `from django.core.files.storage import FileSystemStorage
from files.helper import REGION, ROOT, URL
class Remote(FileSystemStorage):
    region = REGION
    def __init__(self):
        self.base_url = URL
        super().__init__(location=ROOT)
`
const selection = {...configured,[provider]:subclass,[base]:parent,[helper]:options,[other]:options}

test('Configured backend and base inputs invalidate a write even when the class ASTs stay equal',async()=>{
  for (const change of [
    ...['reports','north','/data','/public'].map(v=>({[helper]:options.replace(v,'reassigned')})),
    {[provider]:subclass.replace('files.helper','files.other')},
    {[base]:parent.replace('files.helper','files.other')}
  ]) await runCase(async({facts,generate,approve,put,run,edges,id})=>{
    const store = facts.resources.find(s=>s.id===vault)
    assert.deepEqual(store.storageInputs,['BUCKET','REGION','ROOT','URL'].map(name=>helper+'#'+name))
    assert(!store.storageInputsIncomplete)
    assert.deepEqual((await generate()).counts,{proposed:1})
    await approve()
    put({[other]:options+'OTHER = 1\n'})
    assert.deepEqual((await run('sync')).stale,[])
    assert.equal((await edges()).length,2)
    put(change)
    const edited = await run('sync')
    assert.deepEqual(edited.stale,[id])
    assert.deepEqual(await edges(),[])
    assert.equal(edited.factsSha,(await run('sync',{full:true})).factsSha)
    await assert.rejects(run('bindings preview'),{code:'STALE_PROPOSAL'})
  },selection)()
})

test('Opaque configuration of a backend or its base cannot produce a complete write',async()=>{
  for (const change of [
    {[provider]:subclass.replace('bucket = BUCKET','bucket = choose()')},
    {[provider]:subclass.replace('bucket = BUCKET','def __new__(cls): return choose()')},
    {[provider]:'from django.core.files.storage import Storage\nclass Cloud(Remote): pass\nclass Remote(Storage): pass\n'},
    {[base]:'from files.cloud import Cloud\nclass Remote(Cloud): pass\n'},
    {[base]:'class Remote(Storage): pass\nfrom django.core.files.storage import Storage\n'},
    {[base]:parent.replace('region = REGION','region = REGION\n    if flag: region = override')},
    {[base]:parent.replace('location=ROOT','location=choose(ROOT)')}
  ]) await runCase(async({facts,context,generate,edges})=>{
    assert(facts.resources.find(s=>s.id===vault).storageInputsIncomplete)
    assert(context.issue.storageHints[0].incomplete)
    assert.deepEqual((await generate()).counts,{partial:1})
    assert.deepEqual(await edges(),[])
  },{...selection,...change})()
})

test('Patching the concrete base of a configured subclass revokes both writes',runCase(
  async({generate,approve,put,run,edges,id})=>{
    assert.deepEqual((await generate()).counts,{proposed:1})
    await approve()
    assert.equal((await edges()).length,2)
    put({'src/patch.py':'from django.core.files.storage.filesystem import FileSystemStorage\nFileSystemStorage.save = other\n'})
    const changed = await run('sync')
    assert.deepEqual(changed.stale,[id])
    assert.deepEqual(await edges(),[])
    assert.deepEqual((await generate(undefined,true)).counts,{partial:1})
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
  },{...selection,[storageFixture.settings]:"DOCUMENT_STORE = 'files.cloud.Cloud'\n"}))
