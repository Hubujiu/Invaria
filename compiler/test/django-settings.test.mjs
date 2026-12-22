import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { runCase, storageFixture } from '../eval/suites/django-resources.mjs'
import { fixture } from './helpers.mjs'

const stores = 'src/archive/store.py', config = 'src/shop/config.py', boot = 'src/app/boot.py'
const backends = 'src/archive/backends.py', vault = stores+'#vault'
const select = stores+'#resolve', setup = stores+'#Proxy._setup'
const storage = `from django.conf import settings as cfg
from django.core.files.storage import Storage
from django.utils.functional import LazyObject
from django.utils.module_loading import import_string as load
def resolve(path=None):
    return load(path or cfg.DOCUMENT_BACKEND)
class Proxy(LazyObject):
    def _setup(self):
        self._wrapped = resolve()()
vault: Storage = Proxy()
`
const entry = `import os as operating
operating.environ.setdefault('DJANGO_SETTINGS_MODULE', 'shop.config')
`
const settings = `UNRELATED = 'do-not-copy'
DOCUMENT_BACKEND = 'django.core.files.storage.FileSystemStorage'
if optional:
    DOCUMENT_BACKEND = 'archive.backends.Cloud'
ANOTHER_STORAGE = 'archive.backends.Other'
`
const options = 'class Cloud: pass\nclass Other: pass\n'
const files = {[stores]:storage,[boot]:entry,[config]:settings,[backends]:options}

async function examine(start,check) {
  await fixture({...files,...start},async(root,put)=>{
    async function scan(full=false) {
      const state = await bus.dispatch('sync',{full},{root})
      const {facts} = await bus.dispatch('facts',{},{root})
      assert.deepEqual(facts.parseErrors,[])
      const store = facts.resources.find(r=>r.id===vault)
      const metadata = store?.storageConfig
      // Even malformed values must not become raw setting excerpts.
      assert(!/do-not-copy|ANOTHER_STORAGE|UNRELATED/.test(JSON.stringify(metadata)))
      assert(!facts.accesses.some(a=>a.binding===vault))
      return {metadata,store,sha:state.factsSha}
    }
    await check(await scan(),async edits=>{
      put(edits)
      const incremental = await scan()
      assert.deepEqual(incremental,await scan(true))
      return incremental
    })
  })
}

test('A lazy selector exposes only verified defaults and literal class alternatives from this snapshot',async()=>{
  await examine({},async(initial,edit)=>{
    assert.deepEqual(initial.metadata,{
      key:'DOCUMENT_BACKEND',selectors:[setup,select],settingsFiles:[config],incomplete:false,
      defaults:[{file:boot,line:2,column:1,end:2,module:'shop.config'}],
      assignments:[
        {file:config,line:2,column:1,end:2,path:'django.core.files.storage.FileSystemStorage'},
        {file:config,line:4,column:5,end:4,path:'archive.backends.Cloud',symbol:backends+'#Cloud'}
      ]
    })
    const moved = await edit({[boot]:'\n'+entry,[config]:'\n\n'+settings})
    assert.deepEqual(moved.metadata.defaults.map(d=>d.line),[3])
    assert.deepEqual(moved.metadata.assignments.map(a=>a.line),[4,6])
    const changed = await edit({[config]:settings.replace('backends.Cloud','backends.Other')})
    assert.equal(changed.metadata.assignments[1].symbol,backends+'#Other')
    const missing = await edit({[backends]:'class Cloud: pass\n'})
    assert.equal(missing.metadata.incomplete,true)
    assert.equal(missing.metadata.assignments.length,1)
    const restored = await edit(files)
    assert.deepEqual(restored,initial)
  })
})

test('A guard imported by its full module path invalidates approved writes, drafts and no-write opinions',async()=>{
  const {configured,configuration,settings,invoice} = storageFixture
  const flags = 'src/files/flags.py'
  const inputs = {...configured,[flags]:'enabled = True\nother = 0\n',
    [settings]:'import files.flags\n'+configuration.replace('enable_cloud','files.flags.enabled')}
  for (const mode of ['approved','draft','no-write']) await runCase(async({id,put,run,generate,approve,edges,context})=>{
    assert(!context.sources.some(s=>s.file===flags || s.text.includes('files.flags.enabled')))
    const pair = {analysts:Object.fromEntries(['proposer','reviewer'].map(role=>[role,{id:role,async analyze(input){
      assert.deepEqual(input,context)
      return {effect:'no-write',targets:[],evidence:[invoice],complete:false,rationale:'Check the local evidence digest.'}
    }}]))}
    if (mode==='no-write') assert.deepEqual((await run('bindings generate',{ids:[id]},pair)).counts,{'no-write':1})
    else {
      assert.deepEqual((await generate()).counts,{proposed:1})
      if (mode==='approved') await approve()
    }
    put({[flags]:'enabled = True\nother = 1\n'})
    const unrelated = await run('sync',{reanalyze:true},pair)
    assert.deepEqual(unrelated.stale,[])
    assert.equal(unrelated.reanalysis.total,0)
    assert.equal((await edges()).length,mode==='approved'?2:0)
    put({[flags]:'enabled = False\nother = 1\n'})
    const changed = await run('sync',{reanalyze:mode==='no-write'},pair)
    assert.deepEqual(changed.stale,mode==='approved'?[id]:[])
    assert.deepEqual(await edges(),[])
    if (mode==='no-write') {
      assert.deepEqual(changed.reanalysis.counts,{'no-write':1})
      assert.equal(changed.reanalysis.items[0].expired,true)
      assert.equal((await run('sync',{reanalyze:true},pair)).reanalysis.total,0)
    } else await assert.rejects(run('bindings preview'),{code:'STALE_PROPOSAL'})
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
  },{...inputs,...(mode==='draft' && {'src/files/__init__.py':''})})()
})

test('A dotted dependency requires the exact imported module and an unshadowed package name',async()=>{
  const flags = 'src/shop/flags.py'
  const provider = 'import shop.flags\n'+storage.replace('vault: Storage = Proxy()',`    def shadowed(self, shop):
        return shop.flags.enabled
    def local(self):
        shop = self.other
        return shop.flags.enabled
    def masked(self):
        return [shop.flags.enabled for shop in self.values], (lambda shop: shop.flags.enabled)
vault: Storage = Proxy()`)
  const guard = settings.replace('optional','shop.flags.enabled')
  for (const prefix of ['import shop\n','import shop.flags as other\n','import shop.flags\nshop = replacement\n']) {
    await examine({[config]:prefix+guard,[flags]:'enabled = True\n',[stores]:provider},async(initial,edit)=>{
      const changed = await edit({[flags]:'enabled = False\n'})
      assert.equal(changed.store.storageBasis,initial.store.storageBasis,prefix)
    })
  }
  const visible = provider.replace('shadowed(self, shop)','visible(self)')
  await examine({[flags]:'enabled = True\n',[stores]:visible},async(initial,edit)=>{
    const changed = await edit({[flags]:'enabled = False\n'})
    assert.notEqual(changed.store.storageBasis,initial.store.storageBasis)
  })
})

test('Settings can be selected directly or through a verified helper, never by call spelling alone',async()=>{
  const direct = storage.replace('resolve()()','load(cfg.DOCUMENT_BACKEND)()')
  await examine({[stores]:direct},async({metadata},edit)=>{
    assert.equal(metadata.incomplete,false)
    assert.deepEqual(metadata.selectors,[setup])
    const indirect = await edit({[stores]:storage.replace('resolve()()','resolve()').replace('cfg.DOCUMENT_BACKEND)','cfg.DOCUMENT_BACKEND)()')})
    assert.equal(indirect.metadata.incomplete,false)
    for (const changed of [
      storage.replace('from django.conf','from local'),
      storage.replace('django.utils.module_loading','other'),
      storage.replace('path=None','path="alternate"'),
      storage.replace('resolve()()', 'resolve("alternate")()'),
      storage.replace('return load(path or cfg.DOCUMENT_BACKEND)','load(cfg.DOCUMENT_BACKEND)\n    return unrelated()'),
      storage.replace('def resolve','@replace\ndef resolve'),
      storage.replace('resolve()()','unknown()'),
      storage.replace('path or cfg.DOCUMENT_BACKEND','path or choose() or cfg.DOCUMENT_BACKEND'),
      storage.replace('cfg.DOCUMENT_BACKEND','getattr(cfg, "DOCUMENT_BACKEND")')
    ]) {
      const next = await edit({[stores]:changed})
      assert.equal(next.metadata.incomplete,true,changed)
      assert.deepEqual(next.metadata.settingsFiles,[config],changed)
      assert.deepEqual(next.metadata.assignments,[],changed)
    }
  })
})

test('Settings file exclusions follow the current default even when the backend key cannot be resolved',async()=>{
  const other = 'src/shop/stage/__init__.py'
  const stage = entry.replace('shop.config','shop.stage')
  await examine({[other]:settings},async(initial,edit)=>{
    assert.deepEqual(initial.metadata.settingsFiles,[config])
    const next = await edit({[boot]:stage+stage.split('\n')[1]+'\n'})
    assert.deepEqual(next.metadata.settingsFiles,[other])
    assert.deepEqual(next.metadata.assignments.map(a=>a.file),[other,other])
    assert.equal(next.metadata.incomplete,false)
    assert.equal(next.store.astDigest,initial.store.astDigest)
    for (const text of ['UNRELATED = "do-not-copy"\n','DOCUMENT_BACKEND = choose()\n']) {
      const dynamic = await edit({[other]:text})
      assert.deepEqual(dynamic.metadata.settingsFiles,[other])
      assert.deepEqual(dynamic.metadata.assignments,[])
      assert.equal(dynamic.metadata.incomplete,true)
    }
    const deferred = await edit({[boot]:stage.replace('operating.environ','def main():\n    operating.environ')})
    assert.deepEqual(deferred.metadata.settingsFiles,[other])
    assert.deepEqual(deferred.metadata.defaults,[])
    assert.equal(deferred.metadata.incomplete,true)
    for (const text of [stage.replace('shop.stage','shop.missing'),stage.replace("'shop.stage'",'choose()')]) {
      const unknown = await edit({[boot]:text})
      assert.deepEqual(unknown.metadata.settingsFiles,[])
      assert.equal(unknown.metadata.incomplete,true)
    }
    const restored = await edit({[boot]:entry,[other]:settings})
    assert.deepEqual(restored,initial)
  })
})

test('Conflicting or dynamic settings cannot establish a complete storage declaration',async()=>{
  await examine({},async(initial,edit)=>{
    for (const text of [
      settings.replace('archive.backends.Cloud','unknown.backends.Cloud'),
      settings.replace("'archive.backends.Cloud'",'choose_backend()'),
      settings.replace('archive.backends.Cloud','do-not-copy'),
      settings+'DOCUMENT_BACKEND = "archive.backends.Other"\n',
      settings+'del DOCUMENT_BACKEND\n',
      settings+'DOCUMENT_BACKEND += suffix\n',
      settings+'def patch():\n    global DOCUMENT_BACKEND\n    DOCUMENT_BACKEND = choose()\n',
      settings+'for DOCUMENT_BACKEND in other: pass\n',
      settings+'from extra import *\n',
      settings.replace('DOCUMENT_BACKEND =', 'if flag:\n    DOCUMENT_BACKEND =')
    ]) {
      const next = await edit({[config]:text})
      assert.equal(next.metadata.incomplete,true,text)
      assert.deepEqual(next.metadata.settingsFiles,[config])
    }
    const other = 'src/shop/extra.py'
    const second = entry.replace('shop.config','shop.extra')
    const conflict = await edit({[config]:settings,[boot]:entry+second.split('\n')[1]+'\n',[other]:settings})
    assert.equal(conflict.metadata.incomplete,true)
    assert.deepEqual(conflict.metadata.settingsFiles,[config,other])
    assert.deepEqual(conflict.metadata.defaults.map(r=>r.module),['shop.config','shop.extra'])
    for (const text of [
      entry.replace("'shop.config'",'choose()'),
      entry.replace('shop.config','shop.unknown'),
      entry.replace('import os','import custom'),
      entry+'operating.environ["DJANGO_SETTINGS_MODULE"] = choose()\n',
      entry+'operating.environ.update(DJANGO_SETTINGS_MODULE=selected)\n',
      entry+'operating.environ.setdefault(unknown, value)\n',
      entry+'operating.environ.setdefault = custom\n'
    ]) {
      const next = await edit({[boot]:text})
      assert.equal(next.metadata.incomplete,true,text)
    }
    const restored = await edit({[boot]:entry,[other]:null})
    assert.deepEqual(restored,initial)
  })
})

test('Competing modules, class decorators and provider replacements revoke configuration evidence',async()=>{
  await examine({},async(initial,edit)=>{
    for (const [file,text] of [
      ['src/shop/config/__init__.py',settings],
      ['src/archive/backends/__init__.py',options],
      ['src/os.py','class environ: pass\n'],
      ['src/patch.py','from django.conf import settings\nsettings.DOCUMENT_BACKEND = other\n'],
      ['src/patch.py','import archive.backends as backends\nbackends.Cloud = other\n'],
      ['src/patch.py','from django.utils import module_loading\nmodule_loading.import_string = other\n']
    ]) {
      const changed = await edit({[file]:text})
      assert.equal(changed.metadata.incomplete,true,file)
      if (file==='src/shop/config/__init__.py') {
        assert.deepEqual(changed.metadata.settingsFiles,[config,file])
        assert.deepEqual(changed.metadata.defaults,[])
        assert.deepEqual(changed.metadata.assignments,[])
      }
      const restored = await edit({[file]:null})
      assert.deepEqual(restored,initial)
    }
    for (const text of ['@decorate\n'+options,options+'Cloud = other\n']) {
      const changed = await edit({[backends]:text})
      assert.equal(changed.metadata.incomplete,true)
      assert.equal(changed.metadata.assignments.length,1)
    }
  })
})
