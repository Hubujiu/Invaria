import assert from 'node:assert/strict'
import test from 'node:test'
import { runCase, storageFixture } from '../eval/suites/django-resources.mjs'

const {models,ledger,invoice,vault,backup,backend,configured,settings} = storageFixture
const patch = 'src/extra/patch.py'
const prepend = statement=>ledger.replace('self.document.save(',statement+'\n        self.document.save(')

async function unresolved(source,field='document') {
  await runCase(async({context,generate,edges})=>{
    assert.deepEqual(context.issue.storageHints.map(h=>[h.field,h.storage]),[[field,null]],source)
    assert(!context.symbols.some(s=>s.id===vault))
    assert.deepEqual((await generate([invoice])).counts,{partial:1})
    assert.deepEqual(await edges(),[])
  },{[models]:source})()
}

test('An instance field or backend replaced on the retrieved route cannot prove a store',async()=>{
  for (const statement of [
    'self.document.storage = content.backend',
    'self.document = content.document',
    'self.document.storage.save = other',
    'alias = self.document\n        alias.storage = content.backend',
    'alias = None\n        alias = self.document\n        alias.storage = content.backend',
    'setattr(self.document, "storage", content.backend)',
    'delattr(self.document, "storage")',
    'self.document.__dict__["storage"] = other',
    'vars(self.document).update(storage=other)',
    'vars(self).update({"document": other})',
    'attrs = self.document.__dict__\n        attrs.pop("storage", None)',
    'attrs = vars(self.document)\n        del attrs["save"]',
    'self.document.__dict__.clear()',
    'self.document.__setattr__("storage", other)',
    'object.__setattr__(self.document, "storage", other)',
    'getattr(self, "document").storage = content.backend'
  ]) await unresolved(prepend(statement))
  await unresolved(ledger.replace('    def attach',
    '    def __init__(self):\n        super().__init__()\n        self.document.storage = other\n    def attach'))
  await unresolved(ledger.replace('obj.attach(pdf)','obj.document.storage = pdf.backend\n        obj.attach(pdf)'))
  await unresolved(prepend('change(self)')+'\ndef change(obj):\n    obj.document.storage = other\n')
  await unresolved(prepend('change(self.document)')+'\ndef change(field):\n    field.storage = other\n'+
    'def unrelated():\n    change = 1\n')
  await unresolved(ledger+'    def __init__(self):\n        self.configure()\n'+
    '    def configure(self):\n        self.document.storage = other\n')
})

test('Reflective and rebound file access stays visible even when both readers omit storage',async()=>{
  for (const path of [
    'getattr(self, "document").save',
    'getattr(self, "missing", self.document).save',
    'getattr(self.document, "save")',
    'getattr(self, "document").storage.save',
    'self.__dict__["document"].save',
    'vars(self)["document"].save',
    'file = None\n        file = self.document\n        file.save',
    'file = self.document if ready else other\n        file.save',
    'if ready:\n            file = self.document\n        else:\n            file = other\n        file.save'
  ]) await unresolved(ledger.replace('self.document.save',path))
  await unresolved(ledger.replace('self.document.save','getattr(self, key).save'),'*')
  await unresolved(ledger.replace('obj.attach(pdf)','getattr(obj, "attach")(pdf)'))
  await unresolved(ledger.replace('self.persist(content)','callback = getattr(self, "persist")\n        callback(content)'))
  await unresolved(ledger.replace('obj.attach(pdf)','handler = obj.attach if ready else other\n        handler(pdf)'))
})

test('Helpers receiving a file match its argument slot or keyword and keep the target open',async()=>{
  const save = 'self.document.save("invoice", content, save=False)'
  const helper = '\ndef send(body, file):\n    file.save("name", body)\n'
  for (const call of ['send(content, self.document)','send(file=self.document, body=content)'])
    await unresolved(ledger.replace(save,call)+helper)
  await unresolved(ledger.replace(save,'self.send(content, self.document)')+
    '    def send(self, body, file):\n        file.storage.save("name", body)\n')
  await runCase(async({context,generate})=>{
    assert(!context.issue.storageHints)
    assert.deepEqual((await generate([invoice])).counts,{proposed:1})
  },{[models]:ledger.replace(save,'send(self.document, content)')+helper})()
})

test('An unrelated patch or an unchanged local alias does not invalidate a known file access',runCase(
  async({context,generate})=>{
    assert.deepEqual(context.issue.storageHints.map(h=>h.storage),[vault])
    assert.deepEqual((await generate()).counts,{proposed:1})
  },{[models]:prepend('self.other.storage = other\n        self.document.name = "name"\n        '+
    'vars(self.document).update({"size": 2}, name="name")\n        file = self.document')
    .replace('self.document.save','file.save')}))

async function invalidated(code,edits={},target=null) {
  await runCase(async({id,generate,approve,edges,put,run})=>{
    assert.deepEqual((await generate()).counts,{proposed:1})
    await approve()
    assert.equal((await edges()).length,2)
    put({[patch]:code+'\n'})
    const after = await run('sync')
    assert.deepEqual(after.stale,[id],code)
    assert.deepEqual(await edges(),[])
    const {items:[{context}]} = await run('bindings context',{ids:[id]})
    const [hint] = context.issue.storageHints
    assert.equal(hint.storage,target,code)
    if (target) assert.equal(hint.incomplete,true,code)
    assert.deepEqual((await generate(target?[invoice,vault]:[invoice],true)).counts,{partial:1})
    assert.equal(after.factsSha,(await run('sync',{full:true})).factsSha)
    assert.deepEqual(await edges(),[])
  },edits)()
}

test('Plain dotted imports revoke cached field and store evidence in packages and namespaces',async()=>{
  await invalidated('import files.backends\nfiles.backends.vault = replacement')
  await invalidated('import ledger.models\nledger.models.Invoice.document.storage = other',
    {'src/ledger/__init__.py':''})
})

test('Indirect descriptor and class body patches revoke cached field and backend evidence',async()=>{
  for (const code of [
    'from ledger.models import Invoice\nInvoice._meta.get_field("document").storage = other',
    'from ledger.models import Invoice\nsetattr(Invoice._meta.get_field("document"), "storage", other)',
    'from files.backends import vault\nclass Patch:\n    setattr(vault, "save", other)',
    'from files import backends\ngetattr(backends, "vault").save = other'
  ]) await invalidated(code)
  for (const code of [
    'from files.cloud import Cloud\nclass Patch:\n    Cloud._save = other',
    'from files.cloud import Cloud\nclass Patch:\n    vars(Cloud)["_save"] = other',
    'from files import cloud\ngetattr(cloud, "Cloud")._save = other'
  ]) await invalidated(code,configured,vault)
})

test('Attribute dictionary mutations in another module revoke approved writes',async()=>{
  for (const statement of [
    'vars(vault).update(save=other)',
    'vault.__dict__.update({"save": other})',
    'attrs = vars(vault)\nalias = attrs\nalias.setdefault("save", other)',
    'attrs = vars(vault)\ndef patch(vault):\n    captured = attrs\n    captured.update(save=other)',
    'attrs = vault.__dict__\nattrs |= {"save": other}',
    'attrs = vars(vault)\nattrs["save"] = other',
    'class Patch:\n    vault.__dict__.__delitem__("save")',
    'from builtins import vars as attributes\nattributes(vault).pop("save", None)',
    'dict.update(vars(vault), [("save", other)])'
  ]) await invalidated('from files.backends import vault\n'+statement)
  await invalidated('from files import backends\nvars(backends).update(**changes)')
})

test('Only a mutation of the selected attribute dictionary reopens an unpublished no-write review',runCase(
  async({id,run,put,edges})=>{
    const reviewed = []
    const votes = {analysts:Object.fromEntries(['proposer','reviewer'].map(role=>[role,{id:role,async analyze(context){
      reviewed.push(context.issue.storageHints[0].storage)
      return {effect:'no-write',targets:[],complete:false,evidence:[invoice],rationale:'Test an unpublished review.'}
    }}]))}
    const initial = await run('bindings generate',{ids:[id]},votes)
    assert.deepEqual(initial.counts,{'no-write':1})
    assert(!initial.written)
    const sync = ()=>run('sync',{reanalyze:true},votes)
    const other = `from files import backends
from files.backends import vault
from files.alternate import vault as backup
vars(backup).clear()
vars(backends).update({"archive": other})
vars(vault).update()
vars(vault).get("save")
vars(vault).copy().update(save=other)
attrs = vars(vault)
attrs = {}
attrs.update(save=other)
captured = vars(vault)
def inner(captured):
    captured.update(save=other)
def shadow(vars):
    vars(vault).update(save=other)
`
    put({[patch]:other})
    assert.equal((await sync()).reanalysis.total,0)
    assert.deepEqual(reviewed,[vault,vault])
    const {facts} = await run('facts')
    const mutations = facts.anchors.filter(a=>a.file===patch && a.mutationOnly)
    assert.deepEqual(mutations.map(a=>a.mutates),[[backup],[backend+'#archive']])
    assert(!facts.accesses.some(a=>a.file===patch && a.binding===vault))
    put({[patch]:other+'mapping = vars(backends)\nmapping.pop("vault")\n'})
    const changed = await sync()
    assert.deepEqual(changed.reanalysis.counts,{'no-write':1})
    assert.equal(changed.reanalysis.items[0].expired,true)
    assert.deepEqual(reviewed,[vault,vault,null,null])
    assert.equal((await sync()).reanalysis.total,0)
    assert.equal((await run('uncertainty inspect',{id})).uncertainty.status,'pending')
    assert.deepEqual(await edges(),[])
    assert.equal(changed.factsSha,(await run('sync',{full:true})).factsSha)
  }))

test('Settings overrides and patches to a configured Django backend withdraw approved writes',async()=>{
  for (const code of [
    'from django.conf import settings as cfg\ncfg.configure(DOCUMENT_STORE=other)',
    'from django.conf import settings\nsettings._wrapped = other',
    'import os\nos.environ.__setitem__("DJANGO_SETTINGS_MODULE", other)',
    'from os import putenv\nputenv("DJANGO_SETTINGS_MODULE", other)',
    'from django.core.files import storage\nstorage.FileSystemStorage = other',
    'from django.core.files.storage.filesystem import FileSystemStorage as Disk\nDisk.save = other'
  ]) await invalidated(code,configured,vault)
})

test('A configure homonym, unrelated environment key and different backend do not create drift',runCase(
  async({generate,approve,put,run,edges})=>{
    assert.deepEqual((await generate()).counts,{proposed:1})
    await approve()
    put({[patch]:'from external import settings\nsettings.configure()\nimport os\nos.environ.__setitem__("OTHER", "x")\n'+
      'from django.core.files.storage import InMemoryStorage\nInMemoryStorage.save = other\n'})
    const after = await run('sync')
    assert.deepEqual(after.stale,[])
    assert.equal((await edges()).length,2)
    assert.equal(after.factsSha,(await run('sync',{full:true})).factsSha)
  },{...configured,[settings]:"DOCUMENT_STORE = 'django.core.files.storage.FileSystemStorage'\n"}))
