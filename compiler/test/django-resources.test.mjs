import assert from 'node:assert/strict'
import test from 'node:test'
import { cases, runCase, storageFixture } from '../eval/suites/django-resources.mjs'
import { FrameworkIR, validate } from '../core/schema.mjs'

for (const [id,run] of Object.entries(cases)) test('Django storage / '+id,run)

const {models,backend,other,entry,settings,boot,invoice,vault,backup,ledger,disk,proxy,configuration,
  entrypoint,configured} = storageFixture

test('A second field does not send unrelated storage or allow an extra target',runCase(
  async({context,generate,edges})=>{
    assert.deepEqual(context.issue.storageHints.map(h=>h.storage),[vault])
    assert(!context.sources.some(s=>s.file===other))
    assert.deepEqual((await generate([invoice,vault,backup])).counts,{failed:1})
    assert.deepEqual(await edges(),[])
    assert.deepEqual((await generate([invoice,vault])).counts,{proposed:1})
  },
  {[models]:ledger.replace('class Invoices','from files.alternate import vault as extra\nclass Invoices')
    .replace('    def attach','    photo = models.ImageField(storage=extra)\n    def attach')}))

test('Multiple active fields require separate logical targets even for a conditional delete',runCase(
  async({context,generate,approve,edges})=>{
    assert.deepEqual(context.issue.storageHints.map(h=>[h.field,h.method,h.storage]),
      [['document','save',vault],['photo','delete',backup]])
    assert.deepEqual((await generate([invoice,vault],true)).counts,{partial:1})
    assert.deepEqual((await generate([invoice,vault,backup])).counts,{proposed:1})
    await approve()
    assert.deepEqual((await edges()).map(a=>a.binding).sort(),[invoice,vault,backup].sort())
  },
  {[models]:ledger.replace('class Invoices','from files.alternate import vault as extra\nclass Invoices')
    .replace('    def attach','    photo = models.ImageField(storage=extra)\n    def attach')+
    '        if content:\n            self.photo.delete(save=False)\n'}))

test('A different receiver with the same field cannot prove a complete target set',runCase(
  async({context,generate})=>{
    assert.equal(context.issue.storageHints[0].storage,null)
    assert.deepEqual((await generate([invoice])).counts,{partial:1})
  },{[models]:ledger.replace('self.document.save','content.document.save')}))

test('An unused field, a string and comments do not imply storage access',runCase(
  async({context,generate})=>{
    assert(!context.issue.storageHints)
    assert(!context.sources.some(s=>s.file===backend))
    assert.deepEqual((await generate([invoice])).counts,{proposed:1})
  },{[models]:ledger.replace('obj.attach(pdf)','log("obj.attach(pdf)")  # self.document.save(blob)')}))

test('A related store never relaxes a stricter policy at the original site',runCase(
  async({id,run})=>{
    const {uncertainty:u} = await run('uncertainty inspect',{id})
    assert.deepEqual(u.relatedResources,[vault])
    assert.deepEqual([u.scopeBeforeResources,u.scope,u.action],['INTERNAL_CONTAINED','CROSS_BOUNDARY','block'])
  },{'invaria.json':{modules:{local:['src/client','src/ledger'],files:'src/files'},
    uncertainty:{INTERNAL_CONTAINED:'block',CROSS_BOUNDARY:'warn'}}}))

test('Storage and partial or stale business targets keep the strictest action in either order',async()=>{
  const cache = 'src/aux/cache.py', seen = cache+'#seen'
  const modules = {local:['src/client','src/ledger'],files:'src/files',aux:'src/aux'}
  const declaration = {version:1,bindings:[{id:'possible-cache',from:entry+'#upload',
    expression:'Invoice.objects.collect(pdf)',kind:'write',target:seen,evidence:[invoice],
    complete:false,rationale:'The cache is a possible secondary target.'}]}
  for (const [protectedTarget,strict,hasStore=true] of [
    ['storage','CROSS_BOUNDARY',false],['storage','CROSS_BOUNDARY'],
    ['cache','CROSS_BOUNDARY'],['storage','INTERNAL_CONTAINED']
  ]) {
    const entities = protectedTarget==='storage' ? {objects:{owner:'files',binding:vault,public:['archive']}} :
      {cache:{owner:'aux',binding:seen,public:['touch']}}
    const uncertainty = {INTERNAL_CONTAINED:'warn',CROSS_BOUNDARY:'warn',CRITICAL_PROTECTED:'warn',[strict]:'block'}
    await runCase(async({id,put,run,approve,edges})=>{
      put({'invaria.bindings.json':declaration})
      await run('sync')
      await approve()
      for (const status of ['partial','stale']) {
        if (status==='stale') {
          put({'invaria.bindings.json':null})
          assert.deepEqual((await run('sync')).stale,[id])
        }
        const {uncertainty:u} = await run('uncertainty inspect',{id})
        assert.equal(u.status,status)
        assert.deepEqual(u.relatedResources ?? [],hasStore?[vault]:[])
        assert.deepEqual(u.targetModules,hasStore?['aux','files','local']:['aux','local'])
        assert.equal(u.scope,hasStore?'CRITICAL_PROTECTED':'CROSS_BOUNDARY')
        assert.equal(u.action,'block')
        assert.equal((await run('model')).model.diagnostics.find(d=>d.uncertaintyId===id).action,'block')
        assert.deepEqual(await edges(),[])
      }
    },{'invaria.json':{modules,entities,uncertainty},[cache]:'seen = {}\ndef touch(): pass\n',
      [models]:hasStore?ledger:ledger.replace('storage=sink','storage=choose()')})()
  }
})

test('Settings snippets are restricted across local, dependency, and provider expansion',async()=>{
  const moved = entrypoint.replace('files.config','files.backends')
  for (const value of [
    "DOCUMENT_STORE = 'django.core.files.storage.InMemoryStorage'; HIDDEN = 'omit-me'",
    'DOCUMENT_STORE = select_backend("omit-me")',
    configuration
  ]) {
    const body = proxy.replace('    def _setup', '    # UNRELATED\n    def _setup')+value+'\n'
    await runCase(async({context,generate})=>{
      assert(!JSON.stringify(context).includes('omit-'))
      assert(!context.sources.some(s=>s.file===backend && s.role!=='storage-setting'))
      assert(context.truncated || context.issue.storageHints.some(h=>h.incomplete))
      assert.deepEqual((await generate([invoice])).counts,{partial:1})
    },{...configured,[backend]:body,[boot]:moved,[settings]:''})()
  }
})

test('A changed selector guard reopens unpublished reviews even when the allowed excerpts are unchanged',async()=>{
  const flags = 'src/files/flags.py'
  const imported = body=>({...configured,[flags]:'enable_cloud = True\n',
    [settings]:'from files.flags import enable_cloud\n'+body})
  const scenarios = [
    ['no-write',configured,{[settings]:configuration.replace('enable_cloud','enable_alternate')}],
    ['unknown',configured,{[settings]:configuration.replace('enable_cloud','enable_alternate')}],
    ['no-write',imported('DOCUMENT_STORE = select_backend(enable_cloud)\n'),{[flags]:'enable_cloud = False\n'}],
    ['unknown',imported(configuration.replaceAll(/(DOCUMENT_STORE = .+)/g,'$1  # withheld')),{[flags]:'enable_cloud = False\n'}]
  ]
  for (const [effect,files,edit] of scenarios) await runCase(async({context,run,put,id,edges})=>{
    assert(!context.sources.some(s=>s.file===flags || /enable_cloud|withheld/.test(s.text)))
    const ids = [id], inputs = []
    const pair = {analysts:Object.fromEntries(['proposer','reviewer'].map(role=>[role,{id:role,async analyze(request){
      inputs.push(request)
      return {effect,targets:[],evidence:[invoice],complete:false,rationale:'Synthetic receipt for drift checks.'}
    }}]))}
    const initial = await run('bindings generate',{ids},pair)
    assert.deepEqual(initial.counts,{[effect==='no-write'?'no-write':'abstained']:1})
    assert(!initial.written)
    const sync = ()=>run('sync',{reanalyze:true},pair)
    assert.equal((await sync()).reanalysis.total,0)
    // Only literal assignments can be sent. The expression deciding
    // which assignment wins is part of the local review basis.
    put(edit)
    const changed = await sync()
    assert.deepEqual(changed.reanalysis.counts,initial.counts)
    assert.equal(changed.reanalysis.items[0].expired,true)
    assert.deepEqual(inputs,[context,context,context,context])
    assert.equal((await sync()).reanalysis.total,0)
    assert.deepEqual(await edges(),[])
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.status,'pending')
  },files)()
})

test('A change in an aliased constructor, base class or a direct argument expires an accepted write',async()=>{
  const direct = disk.replace('import FileSystemStorage','import FileSystemStorage as Disk').replace('= FileSystemStorage(', '= Disk(')
  const options = direct.replace('vault = Disk(location="receipts")','ROOT = "receipts"\nvault = Disk(location=ROOT)')
  const inherited = direct.replace('vault = Disk','class Provider(Disk):\n    pass\nvault = Provider')
  for (const [first,edited] of [
    [direct,direct.replace('FileSystemStorage','InMemoryStorage')],
    [inherited,inherited.replace('FileSystemStorage','InMemoryStorage')],
    [options,options.replace('receipts','archive')]
  ]) {
    await runCase(async({generate,approve,edges,put,id,run})=>{
      assert.deepEqual((await generate()).counts,{proposed:1})
      await approve()
      assert.equal((await edges()).length,2)
      put({[backend]:edited})
      const after = await run('sync')
      assert.deepEqual(after.stale,[id])
      assert.deepEqual(await edges(),[])
      assert.equal(after.factsSha,(await run('sync',{full:true})).factsSha)
      await assert.rejects(run('bindings preview'),{code:'STALE_PROPOSAL'})
    },{[backend]:first})()
  }
})

test('Invalid resource evidence is rejected by the framework schema',()=>{
  const description = {file:entry,line:1,column:1,name:'vault',kind:'resource',id:vault}
  const check = props=>validate(FrameworkIR,{consumedAnchorIds:[],resources:[{...description,...props}]})
  check({fileFields:[{name:'document',storage:null}]})
  for (const props of [{fileFields:'text'},{fileFields:[{name:'document'}]},{storageClass:42},
    {storageInputs:'string'},{storageConfig:{key:'DOCUMENT_STORE',incomplete:false}}])
    assert.throws(()=>check(props),{code:'INVALID_INPUT'})
})
