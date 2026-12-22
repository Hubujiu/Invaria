import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const client = 'src/api/entry.py', models = 'src/ledger/models.py', managers = 'src/ledger/managers.py'
const sets = 'src/ledger/querysets.py', patch = 'src/other/patch.py', item = models+'#Item'
const django = 'from django.db import models\n'
const source = `from ledger.models import Item
def save(): return Item.objects.persist()
`
const model = django+`from .managers import Rows
class Item(models.Model):
    objects = Rows()
`
const manager = django+`class Rows(models.Manager):
    def persist(self): return self.update(active=True)
`
const readers = Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,async analyze(){
  return {effect:'write',targets:[item],evidence:[item],complete:true,rationale:'Test the open receiver.'}
}}]))

function project(files,inspect) {
  return fixture({[client]:source,[models]:model,[managers]:manager,...files},async(root,put)=>{
    const run = (cmd,args={},analysts)=>bus.dispatch(cmd,args,{root,analysts})
    async function scan(edit) {
      if (edit) put(edit)
      const result = await run('sync')
      const {facts} = await run('facts')
      assert.deepEqual(facts.parseErrors,[])
      const issues = facts.uncertainties.filter(u=>u.site.file===client && u.plugin==='fw-django-orm')
      const edges = facts.accesses.filter(a=>a.file===client)
      if (edit) assert.equal(result.factsSha,(await run('sync',{full:true})).factsSha)
      return {...result,issues,edges}
    }
    const resolve = id=>run('uncertainty resolve',{id,binding:item,kind:'write',rationale:'Review selected provider'})
    return inspect(await scan(),scan,run,resolve)
  })
}

test('A new writer outside the import graph retracts only affected ORM reads and can be removed',async()=>{
  const use = `from ledger.models import Item, Shelf
def load(): return Item.objects.first(), list(Item.objects.all()), Shelf.objects.first()
`
  await project({[models]:model+'class Shelf(models.Model): pass\n',[client]:use},async(before,scan)=>{
    const shelf = models+'#Shelf'
    assert.deepEqual(before.edges.map(a=>a.binding),[item,item,shelf])
    for (const body of [
      'from ledger.models import Item\nsetattr(Item.objects, "first", lambda: None)\n',
      'from ledger.managers import Rows\nRows.first = lambda self: None\n',
      'from ledger.managers import Rows\nclass Patch:\n    Rows.first = lambda self: None\n',
      'from ledger import managers\ngetattr(managers, "Rows").first = lambda self: None\n',
      'from ledger.managers import Rows\napply = setattr\napply(Rows, "first", replacement)\n',
      'from ledger.managers import Rows\n(lambda target: setattr(target, "first", replacement))(Rows)\n',
      'from ledger.managers import Rows\n(lambda *, cls: delattr(cls, "first"))(cls=Rows)\n',
      'from ledger import managers\nsetattr(managers, name, replacement)\n'
    ]) {
      const changed = await scan({[patch]:body})
      assert.deepEqual(changed.edges.map(a=>a.binding),[shelf])
      assert.deepEqual(changed.issues.map(u=>u.reason.expression),['Item.objects.first()','Item.objects.all()'])
      assert(changed.issues.every(u=>u.subject.effectBound==='may-write' && u.subject.targetSymbol===item))
      for (const u of changed.issues) assert.deepEqual(u.providerWrites,[patch])
    }
    const restored = await scan({[patch]:null})
    assert.equal(restored.factsSha,before.factsSha)
  })
})

test('A change to a patched inherited manager expires the review even when the provider itself is unchanged',async()=>{
  const inherited = model.replace('class Item','class Base')+'class Item(Base): pass\n'
  const body = 'from ledger.managers import Rows\nsetattr(Rows, "persist", lambda self: 0)\n'
  await project({[models]:inherited},async({issues:[u]},scan,run,resolve)=>{
    const id = u.id
    assert.deepEqual(u.providerSymbols,[models+'#Base',managers+'#Rows'])
    await resolve(id)
    const first = await scan({[patch]:body})
    assert.deepEqual(first.stale,[id])
    assert.deepEqual(first.issues[0].providerWrites,[patch])
    assert.deepEqual(first.issues[0].providerSymbols,u.providerSymbols)
    const batch = await run('bindings generate',{ids:[id]},readers)
    assert.deepEqual(batch.counts,{partial:1})
    const {reviewDigest,generationId} = await run('bindings preview')
    await run('bindings import',{reviewDigest,generationId})
    const edited = await scan({[patch]:body.replace('self: 0','self: self.delete()')})
    assert.deepEqual(edited.stale,[id])
    assert.notEqual(edited.issues[0].dependencyDigest,first.issues[0].dependencyDigest)
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.status,'stale')
  })
})

test('A manager factory retains the selected QuerySet from a fourth module as review evidence',async()=>{
  const factory = django+'from .querysets import Visible\nRows = models.Manager.from_queryset(Visible)\n'
  const classes = django+`class Visible(models.QuerySet):
    def persist(self): return self.update(active=True)
class Other(models.QuerySet): pass
`
  await project({[managers]:factory,[sets]:classes},async({issues:[u]},scan,run,resolve)=>{
    assert.deepEqual(u.providerSymbols,[managers+'#Rows',sets+'#Visible'])
    assert.deepEqual(u.evidence.candidates.map(c=>c.symbolId),[item])
    await resolve(u.id)
    const other = classes.replace('pass','note = 1')
    assert.deepEqual((await scan({[sets]:other})).stale,[])
    const changed = await scan({[sets]:other.replace('self.update(active=True)','0')})
    assert.deepEqual(changed.stale,[u.id])
    assert.equal((await run('uncertainty inspect',{id:u.id})).uncertainty.resolution.staleReason,'evidence-changed')
  })
})

test('Evaluation reviews follow the external helpers of the selected hook only',async()=>{
  const provider = django+`from .querysets import consume, enabled
class Rows(models.QuerySet):
    def __iter__(self): return consume(self)
    def __bool__(self): return enabled(self)
`
  const helpers = `def consume(qs):
    qs.update(active=True)
    return iter(())
def enabled(qs): return True
`
  const clientCode = `from ledger.models import Item
def load():
    if Item.objects.all():
        return list(Item.objects.all())
`
  await project({[client]:clientCode,[models]:model.replace('Rows()','Rows.as_manager()'),
    [managers]:provider,[sets]:helpers},async({issues:[truth,iteration]},scan,run,resolve)=>{
    assert.deepEqual(truth.evaluationProviders,[managers+'#Rows.__bool__'])
    assert.deepEqual(iteration.evaluationProviders,[managers+'#Rows.__iter__'])
    const {items:[{context}]} = await run('bindings context',{ids:[iteration.id]})
    assert(context.sources.some(s=>s.symbol===sets+'#consume' && s.role==='dependency'))
    assert(!context.sources.some(s=>s.symbol===sets+'#enabled'))
    await resolve(truth.id)
    await resolve(iteration.id)
    const changed = await scan({[sets]:helpers.replace('    qs.update(active=True)\n','')})
    assert.deepEqual(changed.stale,[iteration.id])
    assert.equal(changed.issues[0].dependencyDigest,truth.dependencyDigest)
    assert.notEqual(changed.issues[1].dependencyDigest,iteration.dependencyDigest)
    const {uncertainty} = await run('uncertainty inspect',{id:iteration.id})
    assert.equal(uncertainty.resolution.staleReason,'dependency-changed')
  })
})

test('Star sources may expose the same declaration but cannot overwrite it with a non-model binding',async()=>{
  const barrel = 'src/ledger/__init__.py', sibling = 'src/ledger/other.py'
  const imports = 'from .models import *\nfrom .other import *\n'
  const same = 'from .models import Item\n'
  await project({[client]:source.replace('ledger.models','ledger'),[barrel]:imports,[sibling]:same},
    async({issues:[u]},scan,run)=>{
      assert.equal(u.reason.code,'DJANGO_STAR_MANAGER')
      assert.equal(u.subject.targetSymbol,item)
      const batch = await run('bindings generate',{ids:[u.id]},readers)
      assert.deepEqual(batch.counts,{partial:1})
      const {reviewDigest,generationId} = await run('bindings preview')
      await run('bindings import',{reviewDigest,generationId})
      for (const body of ['class Item: pass\n','def Item(): pass\n','Item = other()\n',
        'from .managers import Rows as Item\n','from external import Item\n']) {
        const changed = await scan({[sibling]:body})
        assert.deepEqual(changed.edges,[])
        assert.deepEqual(changed.issues,[],body)
        if (body.startsWith('class')) assert.deepEqual(changed.archived,[u.id])
      }
      const excluded = await scan({[sibling]:'class Item: pass\n__all__ = []\n'})
      assert.equal(excluded.issues[0].subject.targetSymbol,item)
      const nested = await scan({[sibling]:'class Other:\n    def Item(self): pass\n'})
      assert.equal(nested.issues[0].subject.targetSymbol,item)
    })
})
