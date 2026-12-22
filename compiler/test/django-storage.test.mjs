import assert from 'node:assert/strict'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { fixture } from './helpers.mjs'

const backend = 'src/archive/__init__.py', models = 'src/ledger/models.py'
const vault = backend+'#vault', document = models+'#Document'
const provider = `from django.core.files.storage import Storage as Store
from django.utils.functional import LazyObject as Proxy
class Private(Proxy):
    def _setup(self):
        self._wrapped = choose_backend()()
vault: Store = Private()
`
const declaration = `from django.db import models as orm
from archive import vault as sink
class Document(orm.Model):
    data = orm.FileField(storage=sink, upload_to='reports')
    def upload(self, name, body):
        self.data.save(name, body, save=False)
`

async function inspect(files,check) {
  await fixture(files,async(root,put)=>{
    async function scan(full=false) {
      const result = await bus.dispatch('sync',{full},{root})
      const {facts} = await bus.dispatch('facts',{},{root})
      assert.deepEqual(facts.parseErrors,[])
      const stores = facts.resources.filter(s=>s.storage==='django-file')
      const fileFields = facts.resources.find(s=>s.id===document)?.fileFields
      return {facts,stores,fileFields,result}
    }
    await check(await scan(),async edits=>{
      put(edits)
      const next = await scan()
      const full = await scan(true)
      assert.equal(next.result.factsSha,full.result.factsSha)
      assert.deepEqual(next.facts,full.facts)
      return next
    })
  })
}

test('A typed lazy store has its own declaration, no SQL table and no implicit write',async()=>{
  await inspect({[backend]:provider,[models]:declaration,
    'src/site/use.py':`from ledger.models import Document
def send(item):
    return Document.objects.upload(item)
`},({facts,stores,fileFields})=>{
    assert.equal(stores.length,1)
    const [store] = stores
    const symbol = facts.symbols.find(s=>s.id===vault)
    assert.equal(symbol.kind,'value')
    assert.equal(store.astDigest,symbol.astDigest)
    assert.equal(store.id,vault)
    assert.equal(store.kind,'resource')
    assert.equal(store.storageClass,backend+'#Private')
    assert.equal(store.storageType,'django.utils.functional.LazyObject')
    assert.equal(store.storageInputs,undefined)
    assert.equal(store.storageInputsIncomplete,undefined)
    assert.equal(facts.exports[vault],vault)
    assert.equal(store.line,6)
    assert.equal(store.file,backend)
    assert(!('table' in store || 'database' in store))
    assert.deepEqual(fileFields,[{name:'data',storage:vault}])
    assert.deepEqual(facts.operations,[])
    assert.deepEqual(facts.accesses,[])
    assert(facts.uncertainties.some(u=>u.reason.expression?.startsWith('self.data.save(')))
    assert(facts.uncertainties.some(u=>u.subject.targetSymbol===document && u.subject.effectBound==='may-write'))
  })
})

test('Local stores and storage subclasses bind only explicit, direct file-field arguments',async()=>{
  const code = `from django.db.models import Model, FileField as Blob
from django.db.models.fields.files import ImageField
from django.core.files.storage import FileSystemStorage as Factory, Storage
import django.core.files.storage as stores
class Indexed(Storage):
    pass
disk = Factory(location='files')
cache = stores.InMemoryStorage()
lookup = Indexed()
class Document(Model):
    primary = Blob(storage=disk)
    backup = Blob(storage=cache)
    cover = ImageField('cover','cover','width','height',storage=lookup)
    fallback = Blob()
    unresolved = Blob(storage=select())
    subclass = Blob(storage=Indexed)
    shadow = Blob(storage=disk.alternate)
    nested = Blob(storage=disk())
    merged = Blob(storage=disk, **options)
    repeated = Blob(storage=other, storage=disk)
    packed = Blob(*options, storage=disk)
    late = Blob(storage=later)
    duplicate = Blob(storage=disk)
    duplicate = other
    fake = other.FileField(storage=disk)
later = Factory()
class Disk(Model):
    pass
def count():
    return Disk.objects.count()
`
  await inspect({[models]:code},({facts,stores,fileFields})=>{
    assert.deepEqual(stores.map(s=>s.id),['disk','cache','lookup','later'].map(key=>models+'#'+key))
    assert.deepEqual(stores.map(s=>s.storageClass),[undefined,undefined,models+'#Indexed',undefined])
    assert.deepEqual(stores.map(s=>s.storageType),['FileSystemStorage','InMemoryStorage','Storage','FileSystemStorage']
      .map(name=>'django.core.files.storage.'+name))
    assert.deepEqual(fileFields,[{name:'primary',storage:models+'#disk'},{name:'backup',storage:models+'#cache'},
      {name:'cover',storage:models+'#lookup'},
      ...['fallback','unresolved','subclass','shadow','nested','merged','repeated','packed','late']
        .map(name=>({name,storage:null}))])
    // A store called "disk" must not compete with a table of the same name.
    assert.deepEqual(facts.accesses.map(a=>[a.binding,a.kind]),[[models+'#Disk','read']])
  })
})

test('Changing an import alias changes the storage type even when the constructor and subclass ASTs stay equal',async()=>{
  for (const body of ['vault = Disk()','class Named(Disk):\n    pass\nvault = Named()']) {
    const code = 'from django.core.files.storage import FileSystemStorage as Disk\n'+body+'\n'
    await inspect({[backend]:code,[models]:declaration},async(initial,edit)=>{
      const next = await edit({[backend]:code.replace('FileSystemStorage','InMemoryStorage')})
      const [before] = initial.stores, [after] = next.stores
      assert.equal(before.storageType,'django.core.files.storage.FileSystemStorage')
      assert.equal(after.storageType,'django.core.files.storage.InMemoryStorage')
      assert.equal(before.astDigest,after.astDigest)
      assert.equal(before.storageClass,after.storageClass)
      if (before.storageClass) {
        const hash = state=>state.facts.symbols.find(s=>s.id===before.storageClass).astDigest
        assert.equal(hash(initial),hash(next))
      }
      assert.deepEqual(next.fileFields,[{name:'data',storage:vault}])
      const fake = await edit({[backend]:code.replace('from django.','from unrelated.')})
      assert.deepEqual(fake.stores,[])
      assert.deepEqual(fake.fileFields,[{name:'data',storage:null}])
      const restored = await edit({[backend]:code})
      assert.equal(restored.result.factsSha,initial.result.factsSha)
    })
  }
})

test('Constructor evidence follows only resolved input names, including nested lists and provider configuration',async()=>{
  const config = 'src/config.py', other = 'src/alternate.py'
  const values = 'PREFIX = "do-not-copy"\nURL = "/cdn/"\nUNRELATED = "ignored"\n'
  const code = `from django.core.files.storage import FileSystemStorage as Disk
from config import PREFIX as folder
import config as options
LOCAL = "do-not-copy"
UNUSED = "ignored"
class Named(Disk):
    base_url = options.URL
    def __init__(self):
        self.prefix = folder
        super().__init__(location=LOCAL)
vault = Disk(LOCAL, base_url=[folder, (folder, options.URL)])
secondary = Named()
`
  await inspect({[backend]:code,[models]:declaration,[config]:values,[other]:values},async(initial,edit)=>{
    const expected = [backend+'#LOCAL',config+'#PREFIX',config+'#URL']
    for (const store of initial.stores) {
      assert.deepEqual(store.storageInputs,expected)
      assert.equal(store.storageInputsIncomplete,undefined)
      assert(!JSON.stringify(store).includes('do-not-copy'))
    }
    assert.equal(initial.stores.length,2)
    const changed = await edit({[config]:values.replace('do-not-copy','changed')})
    const digest = state=>state.facts.symbols.find(s=>s.id===config+'#PREFIX').astDigest
    assert.notEqual(digest(initial),digest(changed))
    // The constructor expressions stay identical. Named.__init__ also
    // depends on the imported variable through the provider method.
    const [vaultAfter,{storageBasis:after,...namedAfter}] = changed.stores
    const [vaultBefore,{storageBasis:before,...namedBefore}] = initial.stores
    assert.deepEqual(vaultAfter,vaultBefore)
    assert.deepEqual(namedAfter,namedBefore)
    assert.notEqual(after,before)
    const redirected = await edit({[backend]:code.replace('from config','from alternate')})
    for (const store of redirected.stores)
      assert.deepEqual(store.storageInputs,[other+'#PREFIX',backend+'#LOCAL',config+'#URL'])
    const missing = await edit({[other]:'PREFIX = one\nPREFIX = two\n'})
    for (const store of missing.stores) {
      assert.equal(store.storageInputsIncomplete,true)
      assert.deepEqual(store.storageInputs,[backend+'#LOCAL',config+'#URL'])
    }
    const restored = await edit({[backend]:code,[config]:values,[other]:values})
    assert.equal(restored.result.factsSha,initial.result.factsSha)
  })
})

test('Unknown or replaced constructor inputs remain open without guessing from expression text',async()=>{
  const code = 'from django.core.files.storage import FileSystemStorage as Disk\nBASE = "local"\nvault = Disk(location=BASE)\n'
  await inspect({[backend]:code,[models]:declaration},async(initial,edit)=>{
    assert.deepEqual(initial.stores[0].storageInputs,[backend+'#BASE'])
    for (const expr of ['BASE / "subdir"','unknown','choose(BASE)','[BASE, unknown]']) {
      const next = await edit({[backend]:code.replace('location=BASE','location='+expr)})
      const [store] = next.stores
      assert.equal(store.storageInputsIncomplete,true,expr)
      assert.deepEqual(store.storageInputs,expr.startsWith('choose') || expr.startsWith('[') ? [backend+'#BASE'] : undefined)
      assert.deepEqual(next.fileFields,initial.fileFields)
    }
    const dynamic = await edit({[backend]:code.replace('vault =', 'def choose(): return env()\nvault =')
      .replace('location=BASE','location=choose()')})
    assert.deepEqual(dynamic.stores[0].storageInputs,[backend+'#choose'])
    assert.equal(dynamic.stores[0].storageInputsIncomplete,true)
    const options = 'src/options.py'
    const imported = code.replace('BASE = "local"','from options import BASE\nBASE[0] = "changed"')
    const mutable = await edit({[backend]:imported,[options]:'BASE = ["local"]\n'})
    assert.deepEqual(mutable.stores[0].storageInputs,[options+'#BASE'])
    assert.equal(mutable.stores[0].storageInputsIncomplete,true)
    const fixed = await edit({[backend]:imported.replace('BASE[0] = "changed"',''),[options]:'BASE = ("local",)\n'})
    assert.deepEqual(fixed.stores[0].storageInputs,[options+'#BASE'])
    assert.equal(fixed.stores[0].storageInputsIncomplete,undefined)
    const patch = 'src/patch.py'
    const changed = await edit({[backend]:code,[options]:null,[patch]:'import archive\narchive.BASE = other\n'})
    assert.equal(changed.stores[0].storageInputsIncomplete,true)
    assert.equal(changed.stores[0].storageInputs,undefined)
    const restored = await edit({[patch]:null})
    assert.equal(restored.result.factsSha,initial.result.factsSha)
  })
})

test('Provider changes, disappearance and restoration revalidate file fields and source positions',async()=>{
  await inspect({[backend]:provider,[models]:declaration},async(initial,edit)=>{
    const moved = await edit({[backend]:'\n\n'+provider})
    assert.equal(moved.stores[0].line,8)
    assert.equal(moved.stores[0].astDigest,initial.stores[0].astDigest)
    assert.deepEqual(moved.fileFields,initial.fileFields)
    const changed = await edit({[backend]:provider.replace('choose_backend','alternate')})
    const classHash = row=>row.facts.symbols.find(s=>s.id===backend+'#Private').astDigest
    assert.notEqual(classHash(changed),classHash(initial))
    for (const code of [
      provider.replace('django.core.files.storage','other'),
      provider.replace('django.utils.functional','other'),
      provider.replace('vault: Store','vault'),
      provider.replace('class Private','@dynamic\nclass Private'),
      provider.replace('def _setup','@dynamic\n    def _setup'),
      provider.replace('def _setup','async def _setup'),
      provider.replace('_setup(self)','_setup(self, required)'),
      provider.replace('self._wrapped = choose_backend()()','pass'),
      provider.replace('choose_backend()()','42'),
      provider.replace('choose_backend()()','object()'),
      provider.replace('Private()','Private(unknown)'),
      provider.replace('def _setup','def __init__(self): self._wrapped = other\n    def _setup'),
      provider.replace('def _setup','def __getattribute__(self, name): return other\n    def _setup'),
      provider.replace('def _setup','def __call__(self): return other\n    def _setup'),
      provider.replace('Private()','make()'),
      provider+'Private._setup = other\n',
      provider+'vault.save = other\n',
      provider+'vault = other\n',
      null
    ]) {
      const next = await edit({[backend]:code})
      assert.deepEqual(next.stores,[],code)
      assert.deepEqual(next.fileFields,[{name:'data',storage:null}],code)
    }
    const restored = await edit({[backend]:provider})
    assert.equal(restored.result.factsSha,initial.result.factsSha)
    assert.deepEqual(restored.fileFields,initial.fileFields)
  })
})

test('Third-file patches invalidate cached declarations regardless of file order',async()=>{
  const patch = 'src/zzz/patch.py'
  const direct = 'from django.core.files.storage import FileSystemStorage\nvault = FileSystemStorage()\n'
  const files = {[backend]:direct,[models]:declaration,[patch]:'pass\n'}
  await inspect(files,async(initial,edit)=>{
    assert.deepEqual(initial.fileFields,[{name:'data',storage:vault}])
    for (const body of [
      'from archive import vault as store\nstore.delete = other',
      'from archive import vault as store\nsetattr(store, "save", other)',
      'import archive\narchive.vault = other',
      'import archive\nsetattr(archive, field, other)',
      'import archive\ndel archive.vault',
      'from ledger.models import Document as Record\nRecord.data.storage = other',
      'from ledger.models import Document as Record\nRecord.data += other',
      'from ledger.models import Document as Record\ndelattr(Record, "data")',
      'from django.db import models\nmodels.FileField = other',
      'from django.core.files.storage import FileSystemStorage as Disk\nDisk.save = other'
    ]) {
      const invalid = await edit({[patch]:body+'\n'})
      assert.deepEqual(invalid.fileFields,[{name:'data',storage:null}],body)
      const restored = await edit({[patch]:files[patch]})
      assert.equal(restored.result.factsSha,initial.result.factsSha)
    }
    const shared = await edit({[backend]:direct.replace('vault =','standby = vault =')})
    assert.deepEqual(shared.stores,[])
    assert.deepEqual(shared.fileFields,[{name:'data',storage:null}])
  })
})

test('Imported stores follow the resolved module, never a same-name object or shadowed Django',async()=>{
  const other = 'src/audit/__init__.py'
  await inspect({[backend]:provider,[other]:provider,[models]:declaration},async(initial,edit)=>{
    assert.deepEqual(initial.fileFields,[{name:'data',storage:vault}])
    const redirected = await edit({[models]:declaration.replace('from archive','from audit')})
    assert.deepEqual(redirected.fileFields,[{name:'data',storage:other+'#vault'}])
    const opaque = await edit({[other]:'vault = object()\n'})
    assert.deepEqual(opaque.fileFields,[{name:'data',storage:null}])
    const late = await edit({[models]:declaration.replace('from archive import vault as sink\n','')+
      'from archive import vault as sink\n'})
    assert.deepEqual(late.fileFields,[{name:'data',storage:null}])
    const patched = await edit({[models]:declaration+'sink.save = other\n'})
    assert.deepEqual(patched.fileFields,[{name:'data',storage:null}])
    const indirect = await edit({[models]:declaration.replace('orm.FileField(', 'other.FileField(')})
    assert.equal(indirect.fileFields,undefined)
    const shadowed = await edit({[models]:declaration,'src/django.py':'def marker(): pass\n'})
    assert.deepEqual(shadowed.stores,[])
    assert.equal(shadowed.fileFields,undefined)
  })
})
