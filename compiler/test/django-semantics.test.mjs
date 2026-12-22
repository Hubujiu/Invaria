import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { djangoDecisions, djangoDependencies } from '../plugins/builtin/frameworks/python.mjs'
import { fixture } from './helpers.mjs'

const models = 'src/ledger/models.py', consumer = 'src/store/service.py'
const stock = models+'#Stock'
const simple = `from django.db import models
class Stock(models.Model):
    units = models.IntegerField()
`
const django = (model,source,check,extra={}) => fixture({[models]:model,[consumer]:source,...extra}, async(root,put)=>{
  const run = (name,args={})=>bus.dispatch(name,args,{root})
  async function scan(full=false) {
    const result = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    const anchors = facts.anchors.filter(a=>a.file===consumer)
    const declarations = file => facts.anchors.filter(a=>a.file===file && a.kind==='decl-anchor')
    const imported = facts.imports.filter(d=>d.file===consumer).flatMap(d=>declarations(d.target))
    const dependencies = djangoDependencies({anchors,imported})
    imported.push(...dependencies.flatMap(declarations))
    const decisions = djangoDecisions({file:consumer,anchors,imported})
    const accesses = facts.accesses.filter(a=>a.file===consumer)
    const issues = facts.uncertainties.filter(u=>u.site.file===consumer)
    return {result,decisions,accesses,issues,facts,dependencies}
  }
  await check(await scan(),put,scan)
})

test('Django keeps QuerySet builders lazy and links each terminal operation at its member',async()=>{
  const source = `from ledger.models import Stock as Item
def commit(alias):
    rows = (Item.objects.using(alias)
            .select_related("warehouse")
            .prefetch_related("warehouse__zones")
            .filter(units__gte=0))
    locked = rows.select_for_update(of=("self",))
    current = locked.first()
    rows.update(units=3)
    for row in locked.iterator(chunk_size=100):
        pass
    rows._raw_delete(rows.db)
    return Item.objects.none()
`
  await django(simple,source,({decisions,accesses,issues,facts})=>{
    assert.deepEqual(issues,[])
    assert.deepEqual(decisions.filter(d=>d.kind==='lazy').map(d=>d.method).sort(),
      ['filter','none','prefetch_related','select_for_update','select_related','using'])
    assert.equal(decisions.find(d=>d.method==='select_for_update').reason,'row-lock-option')
    assert.deepEqual(decisions.find(d=>d.method==='iterator').chain,
      ['objects','using','select_related','prefetch_related','filter','select_for_update','iterator'])
    assert(decisions.every(d=>d.target===stock && d.enclosing===consumer+'#commit' && d.manager==='django.db.models.Manager'))
    const expected = [['first','read',8],['update','write',9],['iterator','read',10],['_raw_delete','write',12]]
    const operations = facts.operations.filter(o=>o.file===consumer)
    assert.deepEqual(operations.map(o=>[o.method,o.kind,o.line]),expected)
    assert.deepEqual(accesses.map(a=>[a.method,a.kind,a.line]),expected)
    for (const a of accesses) {
      const d = decisions.find(d=>d.method===a.method)
      assert.equal(a.binding,stock)
      assert.equal(a.provenance,'static')
      assert.equal(a.column,source.split('\n')[a.line-1].indexOf(a.method)+1)
      assert.equal(d.memberSite.column,a.column)
      assert.equal(d.site.file,a.file)
      assert(d.anchorId && d.expression)
    }
  })
})

test('Django distinguishes evaluating a lazy alias from passing, slicing or returning it',async()=>{
  await django(simple,`from ledger.models import Stock
def load(replica):
    qs = Stock.objects.using(replica).only("units")
    subset = qs[:3]
    rows = list(qs)
    found = [s for s in qs]
    first = qs[0]
    total = len(qs)
    if qs:
        return qs
    return subset
def shadow(list):
    return list(Stock.objects.using("replica"))
`,({accesses,issues})=>{
    assert.deepEqual(accesses.map(a=>[a.method,a.line]),[['list',5],['__iter__',6],['__getitem__',7],['len',8],['__bool__',9]])
    assert(accesses.every(a=>a.kind==='read' && a.binding===stock))
    assert(issues.some(u=>u.enclosing===consumer+'#shadow' && u.subject.parameter))
  })
})

test('Truth contexts evaluate the last short-circuit operand only when its truth is required',async()=>{
  await django(simple,`from ledger.models import Stock
def load(flag):
    qs = Stock.objects.filter(active=True)
    if not qs:
        pass
    if flag and qs:
        pass
    if qs or flag:
        pass
    keep = flag and qs
    check = qs and flag
    other = not (flag or qs)
    nested = bool((flag and qs) or flag)
    found = [item for item in [] if flag or qs]
    return flag or qs
`,({accesses,issues})=>{
    assert.deepEqual(issues,[])
    assert.deepEqual(accesses.map(a=>a.line),[4,6,8,11,12,13,14])
    assert(accesses.every(a=>a.kind==='read' && a.method==='__bool__' && a.binding===stock))
  })
})

test('Inherited reads cannot conceal a write in an overridden QuerySet hook',async()=>{
  const source = `from ledger.models import Stock
def load():
    for row in Stock.objects.iterator():
        pass
    Stock.objects.get(pk=1)
    Stock.objects.first()
    Stock.objects.in_bulk([1])
`
  for (const hook of ['_iterator','filter','__iter__']) {
    const model = `from django.db import models
class Custom(models.QuerySet):
    def ${hook}(self, *args, **kwargs):
        self.update(units=42)
        return super().${hook}(*args, **kwargs)
class Stock(models.Model):
    objects = Custom.as_manager()
`
    await django(model,source,({accesses,issues,decisions})=>{
      assert.deepEqual(accesses,[],hook)
      assert.deepEqual(issues.map(u=>u.site.line),[3,5,6,7],hook)
      assert(issues.every(u=>u.subject.targetSymbol===stock && u.subject.effectBound==='may-write'),hook)
      assert(decisions.every(d=>d.kind==='uncertain' && d.reason==='overridden-hook'),hook)
    })
  }
})

test('An ordered last() may delegate to a QuerySet reverse() with side effects',async()=>{
  const model = `from django.db import models
class Custom(models.QuerySet):
    def reverse(self):
        self.update(units=42)
        return super().reverse()
class Stock(models.Model):
    units = models.IntegerField()
    objects = Custom.as_manager()
`
  const source = `from ledger.models import Stock
def load():
    return Stock.objects.order_by("pk").last()
`
  await django(simple,source,async(initial,put,scan)=>{
    assert.deepEqual(initial.accesses.map(a=>[a.method,a.kind]),[['last','read']])
    put({[models]:model})
    const {accesses,issues,decisions,result} = await scan()
    assert.deepEqual(accesses,[])
    assert.deepEqual(issues.map(u=>[u.site.line,u.subject.effectBound,u.subject.targetSymbol]),[[3,'may-write',stock]])
    assert.equal(decisions.find(d=>d.method==='last').reason,'overridden-hook')
    assert.equal(result.factsSha,(await scan(true)).result.factsSha)
  })
})

test('Rebinding a member invalidates the local receiver and its aliases, not other queries',async()=>{
  const use = `from ledger.models import Stock
def change(external):
    qs = Stock.objects.filter(active=True)
    alias = qs
    qs.update = external
    qs.update(units=1)
    alias.update(units=2)
    return Stock.objects.filter(active=False).update(units=3)
def separate():
    qs = Stock.objects.filter(active=True)
    return qs.update(units=4)
`
  for (const member of ['qs','alias']) await django(simple,use.replace('qs.update =',member+'.update ='),
    ({accesses,issues,decisions})=>{
      assert.deepEqual(accesses.map(a=>[a.line,a.kind]),[[8,'write'],[11,'write']])
      assert.deepEqual(issues.map(u=>u.site.line),[6,7])
      assert(issues.every(u=>u.subject.targetSymbol===stock && u.subject.effectBound==='may-write'))
      assert.equal(decisions.filter(d=>d.reason==='modified-receiver').length,2)
    })
})

test('Chained assignments and unpacking preserve shared receivers and nested member writes',async()=>{
  const source = `from ledger.models import Stock
def change(write, replacement):
    qs = Stock.objects.filter(active=True)
    alias = qs
    alias.first = write
    qs.first()
    return Stock.objects.filter(active=False).first()
`
  for (const [setup,patch] of [
    ['one = alias = qs','alias.first = write'],
    ['alias, active = qs, True','alias.first = write'],
    ['active, [alias, other] = True, (qs, 42)','alias.first = write'],
    ['*rest, alias = 1, 2, qs','alias.first = write'],
    ['alias, *rest = qs, *replacement','alias.first = write'],
    ['pair = (True, qs); active, alias = pair','alias.first = write'],
    ['alias = qs','qs.first, other = write, 42'],
    ['alias = qs','other, [alias.first, _] = replacement'],
    ['alias = qs','other, *rest, alias.first = replacement']
  ]) {
    const code = source.replace('alias = qs',setup).replace('alias.first = write',patch)
    await django(simple,code,({accesses,issues,decisions})=>{
      assert.deepEqual(accesses.map(a=>[a.line,a.kind]),[[7,'read']],code)
      assert.deepEqual(issues.map(u=>[u.site.line,u.subject.effectBound,u.subject.targetSymbol]),[[6,'may-write',stock]],code)
      assert.equal(decisions.find(d=>d.site.line===6).reason,'modified-receiver',code)
    })
  }
  await django(simple,`from ledger.models import Stock
def change(write):
    one = two = Stock.objects.filter(active=True)
    one.first = write
    two.first()
    left, right = Stock.objects.all(), Stock.objects.all()
    left.first = write
    return right.first()
`,({accesses,issues})=>{
    assert.deepEqual(accesses.map(a=>[a.line,a.kind]),[[8,'read']])
    assert.deepEqual(issues.map(u=>[u.site.line,u.subject.effectBound]),[[5,'may-write']])
  })
})

test('Django accepts traceable inherited manager and QuerySet methods and keeps application methods open',async()=>{
  const model = `from django.db.models import Model, Manager
from django.db.models.query import QuerySet
class Available(QuerySet["Stock"]):
    def visible(self):
        return self.filter(units__gt=0)
StockManager = Manager.from_queryset(Available)
class Stock(Model):
    objects: Manager = StockManager()
class Shelf(Model):
    objects = Available.as_manager()
class Events(Manager["Event"]):
    def dispatch(self):
        pass
class Event(Model):
    objects = Events()
`
  await django(model,`from ledger import models
def work(code):
    items = models.Stock.objects.using(code).all()
    items._raw_delete(items.db)
    models.Shelf.objects.filter(pk=1).iterator()
    models.Event.objects.using(code).get(pk=4)
    models.Stock.objects.visible().update(units=0)
`,({decisions,accesses,issues})=>{
    assert.deepEqual(accesses.map(a=>[a.method,a.kind,a.binding]),[
      ['_raw_delete','write',stock],['iterator','read',models+'#Shelf'],['get','read',models+'#Event'],
      ['update','write',stock]
    ])
    assert.equal(decisions.find(d=>d.method==='_raw_delete').manager,models+'#Available')
    assert.equal(decisions.find(d=>d.method==='get').manager,models+'#Events')
    assert.deepEqual(decisions.find(d=>d.method==='update').receiverMethods,[models+'#Available.visible'])
    assert.equal(issues.length,1)
    assert(issues.every(u=>u.site.line===7 && u.subject.targetSymbol===stock && u.subject.effectBound==='may-write'))
  })
})

test('in_bulk returns a dictionary and looking up its keys does not read the model again',async()=>{
  await django(simple,`from ledger.models import Stock
def lookup(keys):
    found = Stock.objects.using("replica").in_bulk(keys)
    all_rows = found.values()
    return found.get(7)
`,({accesses,decisions,issues})=>{
    assert.deepEqual(accesses.map(a=>[a.method,a.kind,a.binding]),[['in_bulk','read',stock]])
    assert.deepEqual(issues,[])
    assert.deepEqual(decisions.filter(d=>d.kind==='local').map(d=>d.method),['values','get'])
  })
})

test('A manager factory in a third module is revalidated on edit, removal and restoration',async()=>{
  const third = 'src/ledger/manager.py'
  const factory = `from django.db import models
class Active(models.QuerySet["Stock"]):
    def available(self, strict):
        if strict:
            return self.strictly_available()
        return self.filter(units__gt=0)
    def strictly_available(self):
        return self.select_related("warehouse").filter(units__gte=10)
StockManager = models.Manager.from_queryset(Active)
`
  const model = `from django.db import models
from . import manager
class Stock(models.Model):
    objects = manager.StockManager()
`
  const use = `from ledger.models import Stock
def load(strict):
    rows = Stock.objects.using("replica").available(strict)
    return rows.iterator()
`
  await django(model,use,async(initial,put,scan)=>{
    const iterator = result=>result.decisions.find(d=>d.method==='iterator')
    assert.deepEqual(initial.dependencies,[third])
    assert.deepEqual(initial.accesses.map(a=>[a.kind,a.method,a.binding]),[['read','iterator',stock]])
    assert.equal(initial.issues.length,1)
    assert.equal(initial.issues[0].subject.effectBound,'may-write')
    assert.deepEqual(iterator(initial).receiverMethods,[third+'#Active.strictly_available',third+'#Active.available'])
    for (const change of [
      factory.replace('return self.strictly_available()','return list(self.filter())'),
      factory.replace('return self.strictly_available()','return self.available(False)'),
      factory.replace('    def strictly_available','    @decorate\n    def strictly_available'),
      factory.replace('    def strictly_available','    def iterator(self): return []\n    def strictly_available'),
      factory.replace('StockManager =','Alias = StockManager =')+'Alias.iterator = replacement\n',
      factory+'StockManager = unknown_factory()\n',
      null
    ]) {
      put({[third]:change})
      const invalid = await scan()
      assert.deepEqual(invalid.accesses,[])
      assert.equal(iterator(invalid).kind,'uncertain')
      assert(invalid.issues.some(u=>u.reason.expression==='rows.iterator()' && u.subject.effectBound==='may-write'))
      assert.equal(invalid.result.factsSha,(await scan(true)).result.factsSha)
      put({[third]:factory})
      const restored = await scan()
      assert.deepEqual(restored.accesses,initial.accesses)
      assert.equal(restored.result.factsSha,initial.result.factsSha)
    }
  },{[third]:factory})
})

test('Django rejects custom receivers, overridden hooks, manager-only and post-terminal lookalikes',async()=>{
  const source = `from ledger.models import Stock
def load():
    return Stock.objects.using("replica").iterator()
`
  for (const extra of [
    '    objects = factory()',
    '    objects = Other()',
    '    objects = Custom.as_manager()',
    '    objects = models.Manager.from_queryset(Custom)()',
    '    objects = models.Manager()\n    objects = factory()',
    '    objects: object = factory()',
    '    published = models.Manager()',
    '    pass\nStock.objects = factory()'
  ]) await django(`from django.db import models
class Custom(models.QuerySet):
    def using(self,alias):
        return self.update(alias=alias)
class Other(models.Manager):
    def get_queryset(self):
        return Custom()
class Stock(models.Model):
${extra}
`,source,({accesses,issues})=>{
    assert.deepEqual(accesses,[],extra)
    assert.equal(issues.length,2,extra)
    assert(issues.every(u=>u.subject.effectBound==='may-write' && u.subject.targetSymbol===stock),extra)
  })
  await django(simple,`from ledger.models import Stock
def load():
    row = Stock.objects.get(pk=7)
    row.using("elsewhere")
    row._raw_delete("default")
    Stock.objects._raw_delete("default")
`,({accesses,issues})=>{
    assert.deepEqual(accesses.map(a=>a.method),['get'])
    assert.deepEqual(issues.map(u=>u.site.line),[4,5,6])
  })
})

test('Django does not trust class or method spellings on unrelated and shadowed receivers',async()=>{
  await django(`from django.fake import Model
class Stock(Model):
    pass
`,`from ledger.models import Stock
def read():
    return Stock.objects.using("replica").iterator()
def write(Stock):
    return Stock.objects.all()._raw_delete("primary")
`,({accesses,decisions,issues,facts})=>{
    assert.deepEqual(facts.resources,[])
    assert.deepEqual(decisions,[])
    assert.deepEqual(accesses,[])
    assert.equal(issues.length,4)
    assert(issues.every(u=>u.plugin==='unmodeled'))
  })
})

test('Imported QuerySet overrides invalidate cached operations and member positions track source edits',async()=>{
  const model = `from django.db import models
class Custom(models.QuerySet):
    pass
class Stock(models.Model):
    objects = Custom.as_manager()
`
  const use = `from ledger.models import Stock
def remove(alias):
    q = Stock.objects.using(alias).filter(active=False)
    return q._raw_delete(q.db)
`
  await django(model,use,async(initial,put,scan)=>{
    assert.deepEqual(initial.accesses.map(a=>a.method),['_raw_delete'])
    put({[models]:model.replace('    pass','    def _raw_delete(self, db): return 0')})
    const override = await scan()
    assert.deepEqual(override.accesses,[])
    assert.equal(override.issues.length,1)
    assert.equal(override.issues[0].subject.effectBound,'may-write')
    assert.equal(override.decisions.find(d=>d.method==='_raw_delete').reason,'overridden-method')
    assert.equal(override.result.factsSha,(await scan(true)).result.factsSha)
    put({[models]:model,[consumer]:'\n\n'+use})
    const restored = await scan()
    assert.deepEqual(restored.issues,[])
    assert.deepEqual(restored.accesses.map(a=>[a.line,a.column,a.kind,a.binding]),[[6,14,'write',stock]])
    assert.equal(restored.result.factsSha,(await scan(true)).result.factsSha)
  })
})

test('Switching imports with no declarations updates the reverse dependency for later changes',async()=>{
  const a = 'src/ledger/a.py', b = 'src/ledger/b.py'
  const initial = 'from ledger.common import patch\n'
  const body = `from ledger.models import Stock
from ledger.a import patch
def go():
    return Stock.objects.update(units=1)
`
  await django(simple,body,async(first,put,scan)=>{
    assert.deepEqual(first.accesses.map(a=>a.kind),['write'])
    put({[consumer]:body.replace('ledger.a','ledger.b')})
    const switched = await scan()
    assert.deepEqual(switched.accesses,first.accesses)
    put({[b]:initial+'from ledger.models import Stock\nStock.objects.update = patch\n'})
    const changed = await scan()
    assert.deepEqual(changed.accesses,[])
    assert.equal(changed.issues.length,1)
    assert.equal(changed.issues[0].subject.effectBound,'may-write')
    assert.equal(changed.result.factsSha,(await scan(true)).result.factsSha)
  },{[a]:initial,[b]:initial,'src/ledger/common.py':'def patch(**kwargs): return None\n'})
})
