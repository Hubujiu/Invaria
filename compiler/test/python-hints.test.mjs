import assert from 'node:assert/strict'
import test from 'node:test'
import { contextReader } from '../core/review/context.mjs'
import { bus } from '../commands/index.mjs'
import { digest } from '../core/util.mjs'
import { fixture } from './helpers.mjs'

const models = 'src/ledger/models.py', managers = 'src/ledger/managers.py'
const helper = 'src/ledger/helper.py', facade = 'src/ledger/facade.py', writer = 'src/ledger/writer.py'
const record = models+'#Record', member = record+'.transmit', save = writer+'#persist'
const files = {
  [models]:`from django.db import models
from ledger.managers import Records
class Record(models.Model):
    objects = Records()
    def transmit(self):
        return factory().persist(self)

def factory():
    return Durable if use_database else Transient

class Durable(models.Model):
    @classmethod
    def persist(cls, item):
        cls._default_manager.create(item=item)

class Transient:
    @classmethod
    def persist(cls, item):
        pass
`,
  [managers]:`from django.db import models
from ledger.helper import deliver
class Records(models.Manager):
    def submit(self, item):
        return deliver(item)

    def commit(self, item):
        from ledger.facade import persist
        return persist(item)
`,
  [helper]:`from ledger.models import Record as Row
def deliver(item: Row, notify: bool=True):
    return item.transmit()
`,
  [facade]:'from ledger.writer import persist\n',
  [writer]:'def persist(item): return flush(item)\ndef flush(item): item.save()\n',
  'src/ledger/other.py':'class Record: pass\ndef persist(item): return item.code\n',
  'src/client/api.py':`from ledger.models import Record
def process(item):
    return Record.objects.submit(item)
def finish(item):
    return Record.objects.commit(item)
`
}
const options = {effect:'may-write',plugin:'fw-django-orm'}
const has = (c,id)=>c.symbols.some(s=>s.id===id)
const analysts = Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,analyze:()=>({
  effect:'write',evidence:[record],targets:[record],complete:true,rationale:'The persistence helper calls save.'
})}]))
const examine = (extra,run)=>fixture({...files,...extra},async(root,put)=>{
  const ask = (name,args={})=>bus.dispatch(name,args,{root,analysts})
  async function scan(changes={}) {
    put(changes)
    await ask('sync')
    const {items} = await ask('bindings context',options)
    return Object.fromEntries(items.map(({context:c})=>[c.issue.method,c]))
  }
  return run(await scan(),scan,ask,put)
})

test('A delegated custom manager supplies its own method and expires when the binding changes',async()=>{
  const owned = 'src/library/models.py', catalogue = owned+'#Category'
  const first = 'src/library/primary.py', second = 'src/library/alternate.py'
  const declaration = 'from django.db import models\nfrom .primary import Entries\nclass Category(models.Model):\n    objects = Entries()\n'
  const provider = 'from django.db import models\nclass Entries(models.Manager):\n    def lookup(self): return self.get_or_create(pk=1)\n'
  const data = {
    [models]:'from django.db import models\nfrom .managers import Records\nclass Record(models.Model):\n    objects = Records()\n',
    [managers]:'from django.db import models\nfrom library.models import Category\nclass Records(models.Manager):\n'+
      '    def lookup(self): pass\n    def submit(self):\n        Category.objects.lookup()\n        self.create()\n',
    [owned]:declaration,[first]:provider,[second]:provider,
    'src/client/api.py':'from ledger.models import Record\ndef accept(): return Record.objects.submit()\n'
  }
  await fixture(data,async(root,put)=>{
    const pair = Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,async analyze(){
      return {effect:'write',evidence:[record],targets:[record,catalogue],complete:true,rationale:'Test two distinct managers.'}
    }}]))
    const run = (cmd,args={})=>bus.dispatch(cmd,args,{root,analysts:pair})
    await run('sync')
    const {items} = await run('bindings context',{plugin:'fw-django-orm',effect:'may-write'})
    const {context} = items.find(v=>v.context.issue.method==='submit')
    const id = context.issue.id
    assert(has(context,first+'#Entries.lookup'))
    assert(!has(context,second+'#Entries.lookup'))
    assert.deepEqual((await run('bindings generate',{ids:[id]})).counts,{proposed:1})
    const {generationId,reviewDigest} = await run('bindings preview')
    await run('bindings import',{generationId,reviewDigest})
    const edges = async()=>(await run('model')).model.accesses.filter(a=>a.uncertaintyId===id)
    assert.equal((await edges()).length,2)
    put({[owned]:declaration.replace('.primary','.alternate')})
    const changed = await run('sync')
    assert.deepEqual(changed.stale,[id])
    assert.deepEqual(await edges(),[])
    assert.equal((await run('sync',{full:true})).factsSha,changed.factsSha)
    const next = (await run('bindings context',{ids:[id]})).items[0].context
    assert(has(next,second+'#Entries.lookup'))
    assert(!has(next,first+'#Entries.lookup'))
  })
})

test('Python import and receiver hints retrieve both factory paths without adding static edges',()=>{
  const decoys = Object.fromEntries(Array.from({length:9},(_,i)=>['src/decoys/d'+i+'.py',
    'def submit(item): pass\ndef persist(item): pass\nclass Record:\n    def transmit(self): pass\n']))
  return examine(decoys,async({submit,commit},scan,ask)=>{
    for (const id of [managers+'#Records.submit',member,models+'#factory',models+'#Durable',models+'#Transient'])
      assert(has(submit,id),id)
    assert(has(commit,save) && has(commit,writer+'#flush'))
    assert(!JSON.stringify([submit,commit]).includes('decoys'))
    for (const [c,file] of [[submit,helper],[commit,facade]]) {
      assert.equal(c.truncated,false)
      assert.deepEqual(c.sources.filter(s=>s.role==='import'),[
        {file,start:1,end:1,role:'import',text:files[file].split('\n')[0]}])
    }
    const {facts} = await ask('facts')
    assert(!facts.calls.some(e=>e.to===member || e.to===save))
    assert.equal(digest(await scan()),digest({submit,commit}))
  })
})

test('Rebinding, ambiguous forwarding, different receivers and strings cannot supply hints',()=>
  examine({},async({submit,commit},scan)=>{
    const src = files[helper], forward = files[facade]
    for (const [typed,bridge] of [
      [src.replace('ledger.models','ledger.other'),forward+'persist = None\n'],
      [src+'Row = object\n',forward+'from ledger.other import persist\n'],
      [src.replace('item: Row','other: Row, item'),'if ready:\n    '+forward],
      [src.replace('return item','item = unknown()\n    return item'),'from ledger.writer import *\n'],
      [src.replace('item: Row', "text='a, item: Row, b', item=None"),'def nested():\n    '+forward]
    ]) {
      const changed = await scan({[helper]:typed,[facade]:bridge})
      assert(!has(changed.submit,member) && !has(changed.commit,save))
      assert.notEqual(digest(changed.submit),digest(submit))
      assert.notEqual(digest(changed.commit),digest(commit))
    }
  }))

test('Hint evidence excludes extra statements, comments and mismatched import sources',()=>
  examine({},async({commit},scan,ask)=>{
    const {facts} = await ask('facts')
    const u = facts.uncertainties.find(s=>s.id===commit.issue.id)
    for (const text of ['from ledger.other import persist','from ledger.writer import another',
      'from ledger.writer import persist; private = "secret"','from ledger.writer import persist # secret']) {
      const reader = contextReader(facts,{source:f=>f===facade?text:files[f],lexical:()=>({})})
      const context = reader(u,commit.issue)
      assert(context.truncated && !has(context,save))
      assert(!context.sources.some(s=>s.file===facade))
    }
  }))

test('A fifth forwarding hint is clipped and unanimous complete votes stay partial',()=>{
  const names = Array.from({length:5},(_,i)=>'persist'+i)
  return examine({
    [managers]:files[managers].replace('import persist\n        return persist(item)',
      'import '+names.join(', ')+'\n        '+names.map(n=>n+'(item)').join('\n        ')),
    [facade]:names.map(n=>'from ledger.writer import '+n).join('\n'),
    [writer]:names.map(n=>'def '+n+'(item): item.save()').join('\n')
  },async({commit},scan,ask)=>{
    assert(commit.truncated)
    assert.equal(commit.sources.filter(s=>s.role==='import').length,4)
    assert.equal(commit.symbols.filter(s=>s.file===writer).length,4)
    const {items:[result]} = await ask('bindings generate',{ids:[commit.issue.id],dryRun:true})
    assert.equal(result.status,'partial')
    assert.equal(result.rule.complete,false)
  })
})

test('Two imports of the same helper retain distinct evidence when one route changes',()=>{
  const second = 'src/ledger/second.py'
  return examine({
    [second]:files[facade],
    [managers]:files[managers].replace('return persist(item)',`from ledger.second import persist as other
        persist(item)
        return other(item)`)
  },async({commit},scan,ask,put)=>{
    const id = commit.issue.id
    const {items:[result]} = await ask('bindings generate',{ids:[id]})
    for (const key of [facade,second,save]) assert(result.rule.evidence.includes(key),key)
    const {generationId,reviewDigest} = await ask('bindings preview')
    await ask('bindings import',{generationId,reviewDigest})
    put({[second]:'from ledger.replacement import persist\n','src/ledger/replacement.py':files[writer]})
    const changed = await ask('sync',{reanalyze:true})
    assert.deepEqual(changed.stale,[id])
    assert.equal(changed.reanalysis.total,1)
    const {model} = await ask('model')
    assert(!model.accesses.some(e=>e.uncertaintyId===id))
  })
})
