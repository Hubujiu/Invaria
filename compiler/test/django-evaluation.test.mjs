import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const models = 'src/inventory/models.py', use = 'src/app/orders.py', manager = 'src/inventory/manager.py'
const item = models+'#Item'
const factory = `from django.db import models
class Active(models.QuerySet):
    def visible(self):
        return self.filter(enabled=True)
class Replacement(models.QuerySet):
    pass
ItemManager = models.Manager.from_queryset(Active)
`
const model = `from django.db import models
from .manager import ItemManager
class Item(models.Model):
    objects = ItemManager()
`
const source = `from inventory.models import Item
def deferred(alias):
    pending = Item.objects.using(alias).visible().order_by("pk")
    rows = pending
    if rows:
        return list(rows)
    return [r for r in pending]
def immediate():
    for row in Item.objects.visible():
        pass
    return Item.objects.visible()
`

function project(files,check) {
  return fixture({[models]:model,[use]:source,[manager]:factory,...files},async(root,put)=>{
    const run = (name,args={})=>bus.dispatch(name,args,{root})
    async function scan(full=false) {
      const {factsSha,archived,stale} = await run('sync',{full})
      const {facts} = await run('facts')
      assert.deepEqual(facts.parseErrors,[])
      const accesses = facts.accesses.filter(a=>a.file===use)
      const orm = facts.uncertainties.filter(u=>u.plugin==='fw-django-orm')
      const issues = orm.filter(u=>u.site.file===use)
      const evaluations = issues.filter(u=>u.reason.code==='DJANGO_QUERYSET_EVALUATION')
      return {factsSha,archived,stale,accesses,orm,issues,evaluations}
    }
    return check(await scan(),put,scan,run)
  })
}

test('A changed QuerySet factory keeps deferred and inline evaluations distinct from method calls',async()=>{
  await project({},async(before,put,scan,run)=>{
    const operations = [[5,'__bool__'],[6,'list'],[7,'__iter__'],[9,'__iter__']]
    assert.deepEqual(before.accesses.map(a=>[a.line,a.method]),operations)
    assert(before.accesses.every(a=>a.binding===item && a.kind==='read' && a.provenance==='static'))
    assert.equal(before.evaluations.length,0)
    const calls = rows=>rows.filter(u=>u.enclosing===use+'#immediate' && !u.subject.evaluation)
    const original = calls(before.issues)
    assert.equal(original.length,2)
    put({[manager]:factory.replace('from_queryset(Active)','from_queryset(Replacement)')})
    const after = await scan()
    assert.deepEqual(after.accesses,[])
    assert.deepEqual(after.evaluations.map(u=>[u.site.line,u.subject.evaluation]),operations)
    assert.deepEqual(calls(after.issues).map(u=>u.id),original.map(u=>u.id))
    const refs = await run('refs',{target:item,kind:'unknown',limit:50})
    for (const u of after.evaluations) {
      assert.equal(u.subject.receiverSymbol,manager+'#Replacement')
      assert.equal(u.subject.targetSymbol,item)
      assert.equal(u.subject.effectBound,'may-write')
      assert.equal(u.evidence.candidateSetClosed,false)
      assert.deepEqual(u.evidence.candidates.map(c=>c.symbolId),[item])
      assert(refs.items.some(r=>r.uncertaintyId===u.id))
      const {uncertainty} = await run('uncertainty inspect',{id:u.id})
      assert.equal(uncertainty.staticTruth,'unknown')
      assert.equal(uncertainty.status,'pending')
      assert.notEqual(uncertainty.action,'none')
    }
    const inline = after.evaluations.at(-1)
    assert.deepEqual(inline.site,original[0].site)
    assert.equal(inline.reason.expression,original[0].reason.expression)
    assert.notEqual(inline.id,original[0].id)
    assert.equal(after.factsSha,(await scan(true)).factsSha)
    await run('uncertainty escalate',{id:inline.id,rationale:'Review evaluation separately from the call'})
    assert.equal((await run('uncertainty inspect',{id:original[0].id})).uncertainty.status,'pending')
    put({[use]:'\n'+source})
    const moved = await scan()
    assert.deepEqual(moved.evaluations.map(u=>[u.id,u.site.line]),after.evaluations.map(u=>[u.id,u.site.line+1]))
    assert.equal(moved.factsSha,(await scan(true)).factsSha)
    put({[manager]:factory,[use]:source})
    const restored = await scan()
    assert.deepEqual(restored.archived,[inline.id])
    assert.equal(restored.factsSha,before.factsSha)
    assert.deepEqual(restored.accesses,before.accesses)
    assert.equal((await run('uncertainty inspect',{id:original[0].id})).uncertainty.status,'pending')
  })
})

test('External factory and QuerySet evidence expires manual call and evaluation reviews independently',async()=>{
  const selected = factory.replace('return self.filter(enabled=True)','return choose(self)')
  const classes = model+`    @classmethod
    def view(cls):
        for obj in cls.objects.visible():
            pass
`
  const code = `from inventory.models import Item
def load():
    for obj in Item.objects.visible():
        pass
`
  await project({[manager]:selected,[models]:classes,[use]:code},async({orm,accesses},put,scan,run)=>{
    assert.deepEqual(accesses,[])
    assert.equal(orm.length,4)
    for (const file of [models,use]) {
      const pair = orm.filter(u=>u.site.file===file)
      assert.equal(pair.length,2)
      assert.deepEqual(pair[0].site,pair[1].site)
      assert.notEqual(pair[0].id,pair[1].id)
      assert.equal(pair.filter(u=>u.subject.evaluation==='__iter__').length,1)
    }
    for (const u of orm) {
      assert.deepEqual(u.providerSymbols,[manager+'#Active',manager+'#ItemManager'])
      assert.deepEqual(u.evidence.candidates.map(c=>c.symbolId),[item])
      assert.equal(u.subject.providerSymbols,undefined)
      assert.equal(u.evidence.providerSymbols,undefined)
      await run('uncertainty resolve',{id:u.id,binding:item,kind:'read',rationale:'Synthetic manual review'})
    }
    const unrelated = selected.replace('    pass','    def visible(self): return self.none()')
    put({[manager]:unrelated})
    assert.deepEqual((await scan()).stale,[])
    put({[manager]:unrelated.replace('return choose(self)','self.update(enabled=False)\n        return choose(self)')})
    const changed = await scan()
    assert.deepEqual(changed.stale.sort(),orm.map(u=>u.id).sort())
    assert.equal(changed.factsSha,(await scan(true)).factsSha)
    for (const u of orm) {
      const {uncertainty} = await run('uncertainty inspect',{id:u.id})
      assert.equal(uncertainty.status,'stale')
      assert.equal(uncertainty.resolution.staleReason,'evidence-changed')
      assert.equal(uncertainty.astDigest,u.astDigest)
      assert.equal(uncertainty.dependencyDigest,u.dependencyDigest)
    }
  })
})

test('A method returning a mutated receiver cannot certify a later terminal or evaluation',async()=>{
  const code = `from inventory.models import Item
def read():
    return Item.objects.visible().first(), list(Item.objects.visible())
`
  const base = factory.replace('return self.filter(enabled=True)','return self')
  await project({[manager]:base,[use]:code},async(before,put,scan)=>{
    assert.deepEqual(before.accesses.map(a=>a.method),['first','list'])
    for (const change of [
      'setattr(self, "first", lambda: self.update(flag=True))',
      'copy = self\n        copy.first = lambda: self.update(flag=True)',
      'self.__dict__["first"] = lambda: self.update(flag=True)',
      'vars(self).update(first=lambda: self.update(flag=True))',
      'attrs = self.__dict__\n        attrs.__setitem__("first", replacement)',
      'attrs = vars(self)\n        attrs.popitem()',
      'vars(self).__ior__({"first": replacement})',
      'pairs = [(self := other) for other in options]'
    ]) {
      put({[manager]:base.replace('return self',change+'\n        return self')})
      const after = await scan()
      assert.deepEqual(after.accesses,[],change)
      assert.equal(after.evaluations.length,1,change)
      assert(after.issues.some(u=>u.reason.expression.endsWith('.first()') && u.subject.effectBound==='may-write'))
      assert.equal(after.factsSha,(await scan(true)).factsSha)
    }
    for (const change of [
      'vars(self).get("first")',
      'attrs = self.__dict__.copy()\n        attrs.update(first=replacement)',
      'attrs = {}\n        attrs.update(first=replacement)',
      'vars(self).update({})'
    ]) {
      put({[manager]:base.replace('return self',change+'\n        return self')})
      const after = await scan()
      assert.deepEqual(after.accesses.map(a=>a.method),['first','list'],change)
      assert.deepEqual(after.evaluations,[])
    }
    put({[manager]:base})
    assert.equal((await scan()).factsSha,before.factsSha)
  })
})

test('Only the selected local manager or factory is a provider, never a resource candidate',async()=>{
  const code = `from inventory.models import Item
def read():
    return Item.objects.visible()
`
  const classes = `from django.db import models
class Rows(models.Manager):
    def visible(self): return self.all()
class Item(models.Model):
    objects = Rows()
`
  for (const [body,providers] of [[classes,['Rows']],[factory+model.slice(model.indexOf('class Item')),['Active','ItemManager']]]) {
    await project({[models]:body,[use]:code},({issues,accesses})=>{
      assert.deepEqual(accesses,[])
      assert.equal(issues.length,1)
      assert.deepEqual(issues[0].providerSymbols,providers.map(name=>models+'#'+name))
      assert.deepEqual(issues[0].evidence.candidates.map(c=>c.symbolId),[item])
    })
  }
})

test('Reflective changes to imported declarations and query aliases invalidate static reads',async()=>{
  const code = `from inventory.models import Item
def load(name):
    rows = Item.objects.all()
    return rows.first()
`
  await project({[use]:code},async(before,put,scan)=>{
    assert.deepEqual(before.accesses.map(a=>a.method),['first'])
    for (const changed of [
      {[models]:model+'setattr(Item, "objects", replacement)\n'},
      {[models]:model+'from . import manager\nsetattr(manager, name, replacement)\n'},
      {[manager]:factory+'setattr(Active, name, replacement)\n'},
      {[manager]:factory+'from builtins import delattr as remove\nremove(ItemManager, "first")\n'},
      {[use]:code.replace('return rows.first()','vars(rows).update(first=replacement)\n    return rows.first()')},
      {[use]:code.replace('return rows.first()','attrs = rows.__dict__\n    attrs.clear()\n    return rows.first()')},
      {[use]:code.replace('return rows.first()','setattr(rows, "first", replacement)\n    return rows.first()')},
      {[use]:code.replace('return rows.first()','import builtins\n    builtins.delattr(rows, name)\n    return rows.first()')}
    ]) {
      put({[models]:model,[manager]:factory,[use]:code,...changed})
      const after = await scan()
      assert.deepEqual(after.accesses,[],JSON.stringify(changed))
      assert(after.issues.some(u=>u.reason.expression==='rows.first()' && u.subject.effectBound==='may-write'))
      assert.equal(after.factsSha,(await scan(true)).factsSha)
    }
    put({[models]:model,[manager]:factory,[use]:code.replace('return rows.first()','getattr(rows, name)\n    return rows.first()')})
    assert.deepEqual((await scan()).accesses.map(a=>a.method),['first'])
  })
})

test('Evaluation context shows the active QuerySet, and a change to its body expires the review',async()=>{
  const changed = factory.replace('from_queryset(Active)','from_queryset(Replacement)')
  await project({[manager]:changed},async(before,put,scan,run)=>{
    const inline = before.evaluations.find(u=>u.site.line===9)
    const call = before.issues.find(u=>u.site.line===9 && !u.subject.evaluation)
    const {items} = await run('bindings context',{ids:[inline.id,call.id]})
    const context = items.find(i=>i.context.issue.id===inline.id).context
    assert.equal(context.issue.method,'__iter__')
    assert.deepEqual(context.issue.receiverChain,['objects','visible'])
    assert(context.sources.some(s=>s.role==='provider' && s.symbol===manager+'#Replacement'))
    assert(!context.sources.some(s=>s.role==='implementation' && s.symbol===manager+'#Active.visible'))
    assert.equal(items.find(i=>i.context.issue.id===call.id).context.issue.method,'visible')
    await run('uncertainty escalate',{id:inline.id,rationale:'Review the active evaluation hook'})
    put({[manager]:changed.replace('    pass','    def __iter__(self): return iter(())')})
    const after = await scan()
    const current = after.evaluations.find(u=>u.id===inline.id)
    assert.equal(current.astDigest,inline.astDigest)
    assert.equal(current.dependencyDigest,inline.dependencyDigest)
    const {uncertainty} = await run('uncertainty inspect',{id:inline.id})
    assert.equal(uncertainty.status,'stale')
    assert.equal(uncertainty.resolution.staleReason,'evidence-changed')
    assert.equal(after.factsSha,(await scan(true)).factsSha)
  })
})

test('An unproved custom return or overridden builder stays open through as_manager, without a read edge',async()=>{
  const code = `from inventory.models import Item
def read():
    return tuple(Item.objects.visible().values_list("pk"))
`
  for (const body of [
    'def visible(self): return custom(self)',
    'def visible(self): return self.visible()',
    'def visible(self): return self.filter()\n    def filter(self): return custom(self)',
    'def visible(self): return self.all()\n    def values_list(self, *args): return custom(self)',
    'def visible(self): return self.filter()\n    def __iter__(self): return custom(self)'
  ]) {
    const classes = `from django.db import models
class Rows(models.QuerySet):
    ${body}
class Item(models.Model):
    objects = Rows.as_manager()
`
    await project({[models]:classes,[use]:code},({accesses,evaluations,issues})=>{
      assert.deepEqual(accesses,[],body)
      assert.equal(evaluations.length,1,body)
      const [u] = evaluations
      assert.equal(u.subject.evaluation,'tuple')
      assert.equal(u.subject.receiverSymbol,models+'#Rows')
      assert.equal(u.subject.effectBound,'may-write')
      assert(issues.some(i=>!i.subject.evaluation && i.subject.targetSymbol===item))
    })
  }
})

test('Terminal values, manager attributes and unverified lookalikes do not acquire an extra ORM evaluation',async()=>{
  await project({[use]:`from inventory.models import Item
def load(ids):
    for row in Item.objects.iterator():
        pass
    if Item.objects.get(pk=1):
        pass
    if Item.objects.count():
        pass
    rows = Item.objects.in_bulk(ids)
    keys = list(rows.values())
    if Item.objects.first().enabled:
        pass
    if Item.objects:
        pass
    return tuple(Item.objects.get_or_create(pk=2))
`},({accesses,issues})=>{
    assert.deepEqual(issues,[])
    assert.deepEqual(accesses.map(a=>[a.method,a.kind]),[
      ['iterator','read'],['get','read'],['count','read'],['in_bulk','read'],['first','read'],['get_or_create','write']
    ])
  })
  await project({[models]:model.replace('objects = ItemManager()','objects = unknown_manager()')},
    ({accesses,issues,evaluations})=>{
      assert.deepEqual(accesses,[])
      assert.deepEqual(evaluations,[])
      assert(issues.length>0 && issues.every(u=>u.subject.effectBound==='may-write'))
    })
})

test('Replacing a terminal with a method returning the receiver keeps its evaluation open',async()=>{
  const code = `from inventory.models import Item
def load():
    row = Item.objects.get(pk=7)
    if row:
        return bool(Item.objects.count())
`
  for (const [base,declaration] of [['QuerySet','Rows.as_manager()'],['Manager','Rows()']]) {
    const classes = `from django.db import models
class Rows(models.${base}):
    def get(self, **kwargs): return self
    def count(self): return self.filter()
    def __bool__(self): return self.update(enabled=True) > 0
class Item(models.Model):
    objects = ${declaration}
`
    await project({[models]:classes,[use]:code},async({accesses,issues,evaluations},put,scan)=>{
      assert.deepEqual(accesses,[])
      assert.equal(issues.length,4)
      assert.deepEqual(evaluations.map(u=>[u.site.line,u.subject.evaluation]),[[4,'__bool__'],[5,'bool']])
      assert(evaluations.every(u=>u.subject.effectBound==='may-write' && u.subject.receiverSymbol===models+'#Rows'))
      put({[models]:classes.replace('return self.filter()','return 0').replace('return self\n','return {}\n')})
      const fixed = await scan()
      assert.deepEqual(fixed.accesses,[])
      assert.deepEqual(fixed.evaluations,[])
      assert.deepEqual(fixed.issues.map(u=>u.id),issues.filter(u=>!u.subject.evaluation).map(u=>u.id))
      assert.equal(fixed.factsSha,(await scan(true)).factsSha)
    })
  }
})

test('A literal or a proven ORM terminal on every return path avoids a duplicate evaluation warning',async()=>{
  const classes = `from django.db import models
class Rows(models.QuerySet):
    def enabled(self): return True
    def metadata(self): return {"n": self.count()}
    def amount(self): return self.filter(active=True).count()
    def mixed(self, flag):
        if flag: return self.exists()
        return 0
    def possible(self, flag):
        if flag: return {}
        return self
class Item(models.Model):
    objects = Rows.as_manager()
`
  const code = `from inventory.models import Item
def load(flag):
    if Item.objects.enabled(): pass
    if Item.objects.metadata(): pass
    if Item.objects.amount(): pass
    if Item.objects.mixed(flag): pass
    if Item.objects.possible(flag): pass
    return Item.objects.possible(flag).first()
`
  await project({[models]:classes,[use]:code},({accesses,issues,evaluations})=>{
    assert.deepEqual(accesses,[])
    assert.deepEqual(evaluations.map(u=>[u.site.line,u.subject.evaluation]),[[7,'__bool__']])
    assert.deepEqual(issues.filter(u=>!u.subject.evaluation).map(u=>u.site.line),[3,4,5,6,7,8,8])
    assert(issues.every(u=>u.subject.effectBound==='may-write'))
  })
})
