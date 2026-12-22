import test from 'node:test'
import assert from 'node:assert/strict'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const file = 'src/ledger/models.py', use = 'src/api/service.py', managers = 'src/ledger/managers.py'
const entry = file+'#Entry', abstract = file+'#Abstract'
const model = `from django.db import models as orm
class Abstract(orm.Model):
    class Meta:
        abstract = True
class Entry(Abstract):
    pass
`
const client = 'from ledger.models import Entry as Item\ndef persist(): return Item.objects.update(value=1)\n'
const project = (files,inspect)=>fixture({[file]:model,[use]:client,...files},async(root,put)=>{
  const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
  async function scan(full=false) {
    const {factsSha} = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    const issues = facts.uncertainties.filter(u=>u.reason.code==='DJANGO_INHERITED_MANAGER' &&
      u.subject.effectBound==='may-write')
    return {facts,issues,factsSha}
  }
  await inspect(await scan(),put,scan,run)
})

test('Inherited models open independent calls without identifying a table or manager',async()=>{
  const source = model.replace('class Entry(Abstract):',`class Reader(orm.Manager):
    def visible(self): return self.all()
class Left(Abstract):
    objects = Reader()
class Right(Abstract): pass
class Entry(Left,Right):`)
  const code = client+`def inspect():
    items = Item.objects.filter(active=True)
    items.delete()
    Item.objects.get(pk=1).save()
    Item.objects.visible().delete()
    for row in Item.objects.all(): pass
`
  await project({[file]:source,[use]:code},({facts,issues})=>{
    const rows = facts.resources.filter(s=>s.inherited)
    assert.deepEqual(rows.map(s=>s.id),[entry])
    assert(!('table' in rows[0] || 'database' in rows[0]))
    assert.deepEqual(facts.operations,[])
    assert.deepEqual(facts.accesses,[])
    assert.deepEqual(issues.map(u=>u.reason.expression),[
      'Item.objects.update(value=1)','Item.objects.filter(active=True)','items.delete()',
      'Item.objects.get(pk=1)','Item.objects.visible()','Item.objects.all()'])
    for (const u of issues) {
      assert.deepEqual(u.providerSymbols,[file+'#Left',file+'#Right',abstract,file+'#Reader'])
      assert.equal(u.subject.targetSymbol,entry)
      assert.deepEqual(u.evidence.candidates.map(c=>c.symbolId),[entry])
      assert.equal(u.evidence.candidateSetClosed,false)
    }
  })
})

test('The selected factory, QuerySet and ancestors all invalidate review independently',async()=>{
  const source = 'from ledger.managers import Factory\n'+model.replace('    class Meta:', '    objects = Factory()\n    class Meta:')
  const provider = `from django.db import models
class First(models.QuerySet): pass
class Second(models.QuerySet): pass
Factory = models.Manager.from_queryset(First)
`
  const updated = provider.replace('from_queryset(First)','from_queryset(Second)')
  await project({[file]:source,[managers]:provider},async(before,put,scan,run)=>{
    const id = before.issues[0].id
    for (const [edit,name] of [
      [{[managers]:updated},'Second'],
      [{[managers]:updated.replace('class Second(models.QuerySet): pass','class Second(models.QuerySet): x = 2')},'Second'],
      [{[file]:source.replace('    class Meta:', '    note = 2\n    class Meta:')},'Second']
    ]) {
      await run('uncertainty escalate',{id,rationale:'Review the selected manager.'})
      put(edit)
      const next = await scan()
      assert.deepEqual(next.issues[0].providerSymbols,[abstract,managers+'#Factory',managers+'#'+name])
      const {uncertainty} = await run('uncertainty inspect',{id})
      assert.equal(uncertainty.status,'stale')
      assert.equal(uncertainty.resolution.staleReason,'evidence-changed')
      assert.equal(next.factsSha,(await scan(true)).factsSha)
    }
  })
})

test('Reject dynamic, rebound, foreign, forward and inconsistent bases',async()=>{
  for (const source of [
    model.replace('orm.Model','other.Model'),
    model.replace('class Abstract','@replace\nclass Abstract'),
    model.replace('class Entry','@replace\nclass Entry'),
    model.replace('Entry(Abstract)','Entry(Abstract,metaclass=Meta)'),
    model.replace('Entry(Abstract)','Entry(Abstract,supplier())'),
    model.replace('Entry(Abstract)','Entry(Abstract,Abstract)'),
    model.replace('class Entry(Abstract):','class Child(Abstract): pass\nclass Entry(Abstract,Child):'),
    model.replace('Abstract(orm.Model)','Abstract(Entry,orm.Model)'),
    model.replace('class Entry(Abstract):','Alias = Abstract\nclass Entry(Alias):'),
    model+'Entry = other\n',model+'Abstract = other\n',model+'Abstract.objects = other\n',
    model+'setattr(Abstract,"objects",other)\n',model+'orm.Model = other\n',
    model+'from foreign import *\n','from foreign import Abstract\nclass Entry(Abstract): pass\n'
  ]) await project({[file]:source},({facts,issues})=>{
    assert.deepEqual(issues,[],source)
    assert(!facts.resources.some(s=>s.id===entry),source)
    assert.deepEqual(facts.accesses,[],source)
  })
})

test('A replacement in a third file retracts the candidate on incremental sync',()=>
  project({},async(before,put,scan)=>{
    assert.deepEqual(before.issues[0].providerSymbols,[abstract])
    put({'src/tools/patch.py':'from ledger.models import Abstract\nAbstract.objects = custom()\n'})
    const next = await scan()
    assert.deepEqual(next.issues,[])
    assert(!next.facts.resources.some(s=>s.id===entry))
    assert(next.facts.uncertainties.some(u=>u.site.file===use && u.subject.effectBound==='may-call'))
    assert.equal(next.factsSha,(await scan(true)).factsSha)
  }))
