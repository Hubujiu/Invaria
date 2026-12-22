import assert from 'node:assert/strict'
import { bus } from '../../commands/index.mjs'
import { fixture } from '../../test/helpers.mjs'

const backend = 'src/files/backends.py', other = 'src/files/alternate.py'
const models = 'src/ledger/models.py', entry = 'src/client/entry.py'
const upload = entry+'#upload', invoice = models+'#Invoice', vault = backend+'#vault', backup = other+'#vault'
const disk = `from django.core.files.storage import FileSystemStorage
vault = FileSystemStorage(location="receipts")
def archive():
    pass
`
const boot = 'src/client/boot.py', settings = 'src/files/config.py', provider = 'src/files/cloud.py'
const proxy = `from django.conf import settings
from django.core.files.storage import Storage
from django.utils.functional import LazyObject
from django.utils.module_loading import import_string
class Private(LazyObject):
    def _setup(self):
        self._wrapped = import_string(settings.DOCUMENT_STORE)()
vault: Storage = Private()
def archive():
    pass
`
const entrypoint = `import os
os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'files.config')
`
const configuration = `UNRELATED = 'omit-this'
DOCUMENT_STORE = 'django.core.files.storage.FileSystemStorage'
if enable_cloud:
    DOCUMENT_STORE = 'files.cloud.Cloud'
OTHER = 'omit-too'
`
const cloud = `from django.core.files.storage import Storage
class Cloud(Storage):
    def _save(self, key, stream):
        return save_object(key, stream)
`
const configured = {[backend]:proxy,[settings]:configuration,[boot]:entrypoint,[provider]:cloud}
const ledger = `from django.db import models
from files.backends import vault as sink
class Invoices(models.Manager):
    def collect(self, pdf):
        obj = self.create()
        obj.attach(pdf)
        return obj
class Invoice(models.Model):
    objects = Invoices()
    document = models.FileField(storage=sink)
    def attach(self, content):
        self.persist(content)
    def persist(self, content):
        self.document.save("invoice", content, save=False)
`
const files = {
  [backend]:disk,[other]:disk.replace('receipts','elsewhere').replace('archive','another'),
  [models]:ledger,[entry]:`from ledger.models import Invoice
def upload(pdf):
    return Invoice.objects.collect(pdf)
`,
  'invaria.json':{modules:{client:'src/client',ledger:'src/ledger',files:'src/files'},
    entities:{rows:{owner:'client',binding:invoice,public:['upload']},objects:{owner:'files',binding:vault,public:['archive']}}}
}

export const runCase = (check,edits={})=>()=>fixture({...files,...edits},async(root,put)=>{
  const run = (name,args={},options={})=>bus.dispatch(name,args,{root,...options})
  const before = await run('sync',{initFromRepo:true})
  const {facts} = await run('facts')
  assert.deepEqual(facts.parseErrors,[])
  const [issue,...others] = facts.uncertainties.filter(u=>u.enclosing===upload && u.subject.effectBound==='may-write')
  assert(issue && !others.length)
  const {id} = issue, ids = [id]
  const requests = []
  // Mock votes test the acceptance boundary, never business accuracy.
  const pair = (destinations=[invoice,vault])=>({analysts:Object.fromEntries(['proposer','reviewer'].map(role=>
    [role,{id:role,async analyze(c) {
      requests.push([role,c.issue.id])
      return {effect:'write',targets:typeof destinations==='function'?destinations(role):destinations,
        evidence:[invoice],complete:true,rationale:'Both the record and the associated storage need review.'}
    }}]))})
  const generate = (destinations,dryRun=false)=>run('bindings generate',{ids,dryRun},pair(destinations))
  const approve = async(actor='human')=>{
    const {generationId,reviewDigest,items} = await run('bindings preview')
    assert.equal(items.length,1)
    return run('bindings import',{generationId,reviewDigest},{actor})
  }
  const edges = async()=>(await run('model')).model.accesses.filter(a=>a.uncertaintyId===id)
  const context = (await run('bindings context',{ids})).items[0].context
  return check({before,facts,put,run,id,requests,context,generate,approve,pair,edges})
})

export const cases = {
  'dual-targets':runCase(async({before,facts,run,id,context,generate,approve,edges})=>{
    assert(!facts.accesses.some(a=>a.from===upload))
    assert.deepEqual(context.issue.storageHints,[{from:invoice+'.persist',field:'document',method:'save',storage:vault}])
    assert.equal(context.symbols.find(s=>s.id===vault).kind,'resource')
    assert(!context.truncated)
    assert((await run('refs',{target:vault,kind:'unknown'})).items.some(i=>i.uncertaintyId===id))
    const {items:[result]} = await generate()
    assert.equal(result.status,'proposed')
    assert.deepEqual(await edges(),[])
    assert((await run('bindings preview')).items[0].humanRequired)
    await assert.rejects(approve('ai'),{code:'HUMAN_REQUIRED'})
    assert.deepEqual(await edges(),[])
    const approved = await approve()
    assert.equal(approved.factsSha,before.factsSha)
    assert.deepEqual((await run('facts')).facts,facts)
    const actual = await edges()
    assert.deepEqual(actual.map(a=>a.binding).sort(),[invoice,vault].sort())
    const {projection:p} = await run('projection')
    const violations = p.diagnostics.filter(d=>d.rule==='OWNER_WRITE' && d.uncertaintyId===id)
    assert.equal(violations.length,1)
    assert.equal(violations[0].entity,'objects')
    assert.equal(violations[0].staticTruth,'unknown')
    const views = p.topology.edges.filter(e=>e.uncertaintyId===id)
    assert.equal(views.length,2)
    assert.equal(views.find(e=>e.target===vault).diagnostic,violations[0].id)
    assert(!views.find(e=>e.target===invoice).diagnostic)
    for (const target of [invoice,vault]) {
      const trace = await run('trace',{start:upload,end:target})
      assert.deepEqual([trace.truth,trace.staticTruth,trace.assumptions],['true','unknown',[id]])
      const row = (await run('refs',{target,kind:'write'})).items.find(i=>i.uncertaintyId===id)
      assert.equal(row.bindingId,'ai.'+id)
      assert.equal(row.provenance,'human')
    }
    await run('undo')
    assert.deepEqual(await edges(),[])
    return {actual:{targets:2,unauthorized:1,afterUndo:0},regression:'provenance-leak'}
  }),
  'missing-storage':runCase(async({generate,approve,edges,run,id})=>{
    const rejected = await generate(role=>role==='proposer'?[invoice,vault]:[invoice],true)
    assert.deepEqual(rejected.counts,{disputed:1})
    const omitted = await generate([invoice])
    assert.deepEqual(omitted.counts,{partial:1})
    assert.equal(omitted.items[0].rule.complete,false)
    await approve('ai')
    assert.deepEqual(await edges(),[])
    const {uncertainty:u} = await run('uncertainty inspect',{id})
    assert.equal(u.status,'partial')
    assert.equal(u.scope,'CRITICAL_PROTECTED')
    assert.equal(u.action,'block')
    assert(u.entities.includes('objects'))
    return {actual:['disputed','partial',u.action],regression:'false-certainty'}
  }),
  'unverified-field':runCase(async({context,generate,edges})=>{
    assert.equal(context.issue.storageHints[0].storage,null)
    assert(!context.symbols.some(s=>s.id===vault && s.kind==='resource'))
    const proposal = await generate([invoice])
    assert.deepEqual(proposal.counts,{partial:1})
    assert.deepEqual(await edges(),[])
    return {actual:{complete:false,writes:0},regression:'false-certainty'}
  },{[models]:ledger.replace('storage=sink','storage=choose()')}),
  'helper-storage':runCase(async({context,generate,edges})=>{
    const [hint] = context.issue.storageHints
    assert.equal(hint.from,models+'#save_to_file')
    assert.equal(hint.storage,null)
    assert.deepEqual((await generate([invoice])).counts,{partial:1})
    assert.deepEqual(await edges(),[])
    return {actual:{helper:true,complete:false},regression:'false-certainty'}
  },{[models]:ledger.replace('obj.attach(pdf)','save_to_file(obj, pdf)')+
    'def save_to_file(record, pdf):\n    record.document.save("invoice", pdf)\n'}),
  'configuration-drift':runCase(async({context,generate,approve,edges,id,run,put,pair})=>{
    assert(!context.truncated)
    const declarations = context.sources.filter(s=>s.file===settings)
    assert.deepEqual(declarations.map(s=>s.role),['storage-setting','storage-setting'])
    assert(!JSON.stringify(context).includes('omit-'))
    assert(context.sources.some(s=>s.role==='storage-backend' && s.symbol===provider+'#Cloud'))
    assert.deepEqual((await generate()).counts,{proposed:1})
    await approve()
    assert.equal((await edges()).length,2)
    put({[provider]:cloud.replace('save_object','write_elsewhere')})
    const changed = await run('sync')
    assert.deepEqual(changed.stale,[id])
    assert.deepEqual(await edges(),[])
    put({[settings]:configuration.replace("'files.cloud.Cloud'",'choose_backend()')})
    const retry = await run('sync',{reanalyze:true},pair())
    assert.deepEqual(retry.reanalysis.counts,{partial:1})
    assert.equal((await run('bindings preview')).items[0].status,'partial')
    assert.deepEqual(await edges(),[])
    assert.equal(retry.factsSha,(await run('sync',{full:true})).factsSha)
    return {actual:{alternatives:2,stale:1,afterDynamic:'partial'},regression:'stale-miss'}
  },configured),
  'retarget-import':runCase(async({put,run,id,generate,approve,pair,edges,requests})=>{
    await generate()
    await approve()
    assert.equal((await edges()).length,2)
    // The model body and both backend declarations are byte-identical.
    put({[models]:ledger.replace('from files.backends','from files.alternate')})
    const changed = await run('sync',{reanalyze:true},pair([backup,invoice]))
    assert.deepEqual(changed.stale,[id])
    assert.deepEqual(changed.reanalysis.counts,{proposed:1})
    assert.equal(requests.length,4)
    assert.deepEqual(await edges(),[])
    assert.equal((await run('sync',{reanalyze:true},pair())).reanalysis.total,0)
    await approve()
    assert.deepEqual((await edges()).map(a=>a.binding).sort(),[backup,invoice].sort())
    put({[models]:ledger})
    const restored = await run('sync')
    assert.deepEqual(restored.stale,[id])
    assert.deepEqual(await edges(),[])
    await assert.rejects(run('bindings preview'),{code:'STALE_PROPOSAL'})
    assert.equal(restored.factsSha,(await run('sync',{full:true})).factsSha)
    return {actual:{stale:2,reanalysis:1,autoRestored:0},regression:'stale-miss'}
  })
}

export const storageFixture = {models,backend,other,provider,entry,settings,boot,invoice,vault,backup,
  ledger,disk,proxy,configuration,entrypoint,cloud,configured}
