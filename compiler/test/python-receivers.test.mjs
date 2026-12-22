import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { digest } from '../core/util.mjs'
import { fixture } from './helpers.mjs'

const file = 'src/ledger/models.py', item = file+'#Item'
const source = `from django.db import models
class Item(models.Model):
    @classmethod
    def persist(owner, /, key):
        return owner.objects.update_or_create(pk=key)
`
const inspect = (code,check,extra={})=>fixture({[file]:code,...extra},async(root,put)=>{
  const run = (name,args={})=>bus.dispatch(name,args,{root})
  async function scan(full=false) {
    const {factsSha} = await run('sync',{full})
    const {facts} = await run('facts')
    assert.deepEqual(facts.parseErrors,[])
    const calls = facts.anchors.filter(a=>a.kind==='call-anchor')
    const issues = facts.uncertainties.filter(u=>u.reason.code==='DJANGO_CLASS_MANAGER')
    return {factsSha,facts,calls,issues}
  }
  await check(await scan(),put,scan,run)
})

test('A built-in classmethod gives an open model candidate, while explicit model calls keep their static edges',async()=>{
  const code = `from builtins import classmethod as by_class
import builtins
`+source+`    @by_class
    def lookup(cls):
        return cls.objects.get(pk=1)
    @builtins.classmethod
    def purge(receiver):
        return receiver.objects.filter(active=False).delete()
    @classmethod
    def explicit(cls):
        return Item.objects.update(active=True)
class Other(Item):
    objects = custom_manager()
`
  await inspect(code,async({facts,issues,calls},put,scan,run)=>{
    assert.deepEqual(facts.accesses.map(a=>[a.method,a.binding,a.kind]),[['update',item,'write']])
    assert.deepEqual(calls.filter(a=>a.classReceiver===item).map(a=>a.chain.at(-1).name).sort(),
      ['delete','filter','get','update_or_create'])
    assert.equal(issues.length,4)
    const refs = await run('refs',{kind:'unknown',target:item})
    for (const u of issues) {
      assert.equal(u.plugin,'fw-django-orm')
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
    put({[file]:code.replace('    @classmethod','    @staticmethod')})
    const changed = await scan()
    assert(!changed.issues.some(u=>u.enclosing===item+'.persist'))
    assert.equal(changed.factsSha,(await scan(true)).factsSha)
  })
})

test('Class parameters require an unshadowed descriptor, an unrebound receiver and a direct manager chain',async()=>{
  for (const code of [
    source.replace('    @classmethod\n',''),
    source.replace('@classmethod','@staticmethod'),
    source.replace('@classmethod','@classmethod\n    @wrap'),
    source.replace('@classmethod','@other.classmethod'),
    source.replace('    @classmethod','    classmethod = wrapper\n    @classmethod'),
    'from other import classmethod\n'+source,
    'from other import *\n'+source,
    'import builtins\nbuiltins.classmethod = wrapper\n'+source,
    'import builtins\nsetattr(builtins, "classmethod", wrapper)\n'+source,
    'import builtins\ndelattr(builtins, key)\n'+source,
    source.replace('class Item','@decorate\nclass Item'),
    source.replace('models.Model','ForeignModel'),
    source.replace('django.db','other.db'),
    source.replace('        return','        owner = select_model()\n        return'),
    source.replace('        return','        owner.objects = alternate\n        return'),
    source.replace('        return','        setattr(owner, "objects", alternate)\n        return'),
    source.replace('        return','        import builtins\n        builtins.setattr(owner, key, alternate)\n        return'),
    source.replace('        return','        from builtins import delattr as remove\n        remove(owner.objects, key)\n        return'),
    source.replace('        return','        [(owner := x) for x in items]\n        return'),
    source.replace('return owner','alias = owner\n        return alias'),
    source.replace('owner.objects','owner.other.objects'),
    source.replace('owner.objects','owner.objects.named'),
    source.replace('return owner.objects.update_or_create(pk=key)','return [owner.objects.update() for owner in items]'),
    source.replace('return owner.objects.update_or_create(pk=key)','return lambda owner: owner.objects.update()'),
    source+'    persist = wrapper\n',
    source+'Item.objects = different_manager\n',
    source.replace('class Item(models.Model):\n','').replaceAll('\n    ','\n')
  ]) await inspect(code,({facts,issues})=>{
    assert.deepEqual(issues,[],code)
    assert.deepEqual(facts.accesses,[],code)
    assert(facts.uncertainties.length>0,code)
  })
  await inspect(source.replace('owner.objects.update_or_create(pk=key)','owner.objects.get(pk=key).save()'),
    ({facts,issues})=>{
      assert.deepEqual(issues.map(u=>u.reason.expression),['owner.objects.get(pk=key)'])
      assert.deepEqual(facts.accesses,[])
    })
})

test('Two readers naming only the declaring model cannot close a class-relative manager or its evaluation',async()=>{
  const body = source.replace('return owner.objects.update_or_create(pk=key)','return bool(owner.objects.all())')+
    'class Derived(Item):\n    objects = other()\n'
  await fixture({[file]:body},async root=>{
    const run = (name,args={},analysts)=>bus.dispatch(name,args,{root,analysts})
    await run('sync')
    const {facts} = await run('facts')
    const ids = facts.uncertainties.filter(u=>u.classReceiver).map(u=>u.id)
    assert.equal(ids.length,2)
    const pair = Object.fromEntries(['proposer','reviewer'].map(id=>[id,{id,async analyze(){
      return {effect:'write',targets:[item],complete:true,evidence:[item],rationale:'Test an open class method.'}
    }}]))
    assert.deepEqual((await run('bindings generate',{ids},pair)).counts,{partial:2})
    const {generationId,reviewDigest} = await run('bindings preview')
    await run('bindings import',{generationId,reviewDigest})
    assert(!(await run('model')).model.accesses.some(a=>ids.includes(a.uncertaintyId)))
  })
})

test('Class-relative query calls and evaluations are separate open sites except for proven terminal results',async()=>{
  const code = `from django.db import models
class Rows(models.QuerySet):
    def visible(self): return self
    def get(self, **kwargs): return self
    def count(self): return 0
    def metadata(self): return {}
class Item(models.Model):
    objects = Rows.as_manager()
    @classmethod
    def load(cls):
        for row in cls.objects.visible(): pass
        if cls.objects.filter(active=True): pass
        if cls.objects.get(pk=1): pass
        if cls.objects.count(): pass
        if cls.objects.metadata(): pass
        if cls.objects.exists(): pass
        for row in cls.objects.iterator(): pass
        return bool(cls.objects.all())
`
  await inspect(code,async({facts,issues},put,scan)=>{
    assert.deepEqual(facts.accesses,[])
    assert.equal(issues.length,8)
    const evaluations = facts.uncertainties.filter(u=>u.reason.code==='DJANGO_QUERYSET_EVALUATION')
    assert.deepEqual(evaluations.map(u=>[u.site.line,u.subject.evaluation]),
      [[11,'__iter__'],[12,'__bool__'],[13,'__bool__'],[18,'bool']])
    for (const u of evaluations) {
      const call = issues.find(i=>i.site.line===u.site.line)
      assert.deepEqual(u.site,call.site)
      assert.notEqual(u.id,call.id)
      assert.equal(u.subject.receiverSymbol,file+'#Rows')
      assert.equal(u.subject.targetSymbol,item)
      assert.equal(u.subject.effectBound,'may-write')
      assert.equal(u.evidence.candidateSetClosed,false)
    }
    put({[file]:code.replace('    objects = Rows.as_manager()','    objects = models.Manager()')})
    const defaults = await scan()
    assert.deepEqual(defaults.facts.accesses,[])
    const pending = defaults.facts.uncertainties.filter(u=>u.reason.code==='DJANGO_QUERYSET_EVALUATION')
    assert.deepEqual(pending.map(u=>u.site.line),[11,12,15,18])
    assert(pending.every(u=>!u.subject.receiverSymbol))
    assert.equal(defaults.factsSha,(await scan(true)).factsSha)
  })
})

test('Mutation-only metadata does not renumber an existing Python review site',async()=>{
  const code = `import os
from vendor import loader, settings
def load():
    os.environ['MODE'] = 'prod'
    del os.environ['MODE']
    settings.counter += 1
    del settings.cache
    return loader()
def update(value):
    settings.mode = value
    setattr(settings, 'level', value)
`
  await inspect(code,({facts})=>{
    const load = file+'#load'
    const scope = facts.symbols.find(s=>s.id===load)
    const review = facts.uncertainties.find(u=>u.reason.expression==='loader()')
    assert.equal(review.astDigest,digest([scope.astDigest,0]))
    const extra = facts.anchors.filter(a=>a.mutationOnly)
    assert.deepEqual(extra.map(a=>a.line),[4,5,6,7,11])
    assert(extra.every(a=>a.kind==='decl-anchor' && a.mutates.length))
    assert(facts.anchors.some(a=>a.line===10 && a.mutates && !a.mutationOnly))
    assert(facts.anchors.some(a=>a.line===11 && a.kind==='call-anchor' && !a.mutationOnly))
  })
})

test('An external fallback stays dynamic and the return marker only follows a direct call without required arguments',async()=>{
  const code = `from thirdparty import settings, loader
def load(path=None):
    """Resolve from an explicit path or the default."""
    return loader(path or settings.BACKEND)
def required(path):
    return loader(path or settings.BACKEND)
def bound(path='default'):
    return loader(path or settings.BACKEND)
def nested(path=None):
    return loader(loader(path or settings.BACKEND))
def rebound(path=None):
    path = dynamic
    return loader(path or settings.BACKEND)
def masked(settings=None):
    return loader(None or settings.BACKEND)
@wrapped
def decorated(path=None):
    return loader(path or settings.BACKEND)
async def deferred(path=None):
    return loader(path or settings.BACKEND)
def conditional(path=None):
    return loader(path and settings.BACKEND)
`
  await inspect(code,async({calls},put,scan)=>{
    const select = name=>calls.filter(c=>c.from===file+'#'+name)
    const argument = name=>select(name)[0].chain[0].args[0]
    assert.deepEqual(argument('load'),{kind:'dynamic',expr:'path or settings.BACKEND',fallbackParameter:'path',
      fallback:{module:'thirdparty',root:'settings',imported:'settings',chain:[{name:'BACKEND'}]}})
    assert.equal(select('load')[0].returned,true)
    assert.deepEqual(select('nested').map(a=>a.returned),[true,undefined])
    for (const name of ['required','rebound','decorated','deferred'])
      assert.equal(select(name)[0].returned,undefined,name)
    for (const name of ['bound','required','rebound']) assert.equal(argument(name).fallbackParameter,undefined,name)
    for (const name of ['conditional','masked']) assert.equal(argument(name).fallback,undefined,name)
    put({'src/thirdparty.py':'settings = custom\ndef loader(value): return value\n'})
    const changed = await scan()
    assert(!changed.calls.some(a=>a.returned || a.chain[0].args?.[0]?.fallback))
    assert.equal(changed.factsSha,(await scan(true)).factsSha)
  })
})
