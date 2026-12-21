import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { root } from './fixture.mjs'
import { snapshot,hash } from '../snapshot.mjs'
import { extract } from '../facts.mjs'
import { draft } from '../architecture.mjs'
import { compile } from '../model.mjs'
import { route } from '../route.mjs'
import { variations } from './variations.mjs'
const base=snapshot(path.join(root,'examples/polyglot/django'))
const file='src/orders/checkout.py',ledger='src/ledger/models.py'
const run=(text,other={})=>compile({...base,sources:{...base.sources,[file]:text,...other}})
const body=(code,params='',start='def')=>'from ledger.models import Stock as Item\n'+start+' bad('+params+'):\n    '+code.replaceAll('\n','\n    ')+'\n'
const rows=m=>m.facts.accesses.filter(x=>x.file===file).map(x=>[x.kind,x.method])

test('a single conditional Django update belongs to the owner. Query, draft, proof and navigation use one model',()=>{
  const m=compile(base)
  assert.deepEqual(m.diagnostics,[])
  assert.deepEqual(draft(m.facts,m.sources).entities.Stock,JSON.parse(base.policy).entities.stock)
  assert.equal(m.facts.symbols.find(x=>x.id===ledger+'#Stock').storage,'django-model')
  assert.deepEqual(m.facts.accesses.map(x=>[x.kind,x.method,x.line,x.column]),[
    ['read','quantity',7,17],['write','update',15,21]])
  assert.match(route(m,'stock','Reserve'),/WRITE via Reserve → Hold src\/inventory\/api\.py:15/)
  const {direct,privateCall,uncertain}=variations('django',base.sources[file])
  assert.deepEqual(run(direct).diagnostics.map(x=>[x.rule,x.line,x.column]),[['OWNER_WRITE',8,11]])
  assert.deepEqual(run(privateCall).diagnostics.map(x=>x.rule),['PRIVATE_ENTRY'])
  assert.deepEqual(run(uncertain).diagnostics.map(x=>x.rule),['UNCERTAIN'])
})
test('manager, queryset, row aliases, multi-line operations and UTF-16 columns use AST sites',()=>{
  const m=run(body('mgr = Item.objects\nrows = mgr.filter(pk=1)\n(rows\n .exclude(pk=2)\n .delete())\nx = mgr.get(pk=1)\ny = x\ny.quantity = 1\n"🍐"; y.save()'))
  assert.deepEqual(rows(m),[['write','delete'],['write','quantity'],['write','save']])
  assert.deepEqual(m.diagnostics.map(x=>[x.rule,x.line,x.column]),[
    ['OWNER_WRITE',7,7],['OWNER_WRITE',10,7],['OWNER_WRITE',11,13]])
})
test('Django async, annotated rows, created rows and model methods retain binding identity',()=>{
  for(const [code,param,kind,methods] of [
    ['await Item.objects.filter(pk=1).aupdate(quantity=1)','','async def',['aupdate']],
    ['row = await Item.objects.aget(pk=1)\nawait row.adelete()','','async def',['adelete']],
    ['x.save()','x: Item','def',['save']], ['x.delete()','x: "Item"','def',['delete']],
    ['row = Item.objects.create(quantity=1)\nrow.save_base()','','def',['create','save_base']],
    ['x, new = Item.objects.update_or_create(pk=3)\nx.delete()','','def',['update_or_create','delete']],
    ['x = Item.objects.get_or_create(pk=3)[0]\nx.save()','','def',['get_or_create','save']],
    ['Item.objects.bulk_update(objects, ["quantity"])','objects','def',['bulk_update']],
  ]) {
    const m=run(body(code,param,kind))
    assert.deepEqual(rows(m),methods.map(method=>['write',method]),code)
    assert.deepEqual(m.diagnostics.map(d=>d.rule),methods.map(()=> 'OWNER_WRITE'),code)
  }
  const model=base.sources[ledger]+'\n    def deduct(self):\n        self.quantity -= 1\n        self.save()\n'
  const m=run(base.sources[file],{[ledger]:model})
  assert.deepEqual(m.facts.accesses.filter(a=>a.from===ledger+'#Stock.deduct').map(x=>x.method),['quantity','save'])
})
test('custom, escaped, dynamic and ambiguous managers cannot pass. Similar names alone are not evidence',()=>{
  for(const code of ['return Item.objects.get(pk=2)','return Item.objects.all()',
    'q = Item.objects.all()\nmutate(q)','Item.objects.raw(query)','ref = Item.objects.update',
    'if on:\n    q = Item.objects.all()\nq.delete()', 'Item.objects = fake',
    'q = Item.objects.filter()\nq = fake\nq.delete()', 'getattr(Item.objects, action)()',
    'return Item.objects.create(pk=4)', 'rows = Item.objects.all()\nreturn rows.custom()']) {
    const m=run(body(code))
    assert(m.diagnostics.some(d=>d.rule==='UNCERTAIN'),code)
  }
  const m=run(body('return Item.objects.exists()'))
  assert.deepEqual(rows(m),[['read','exists']])
  assert.deepEqual(m.diagnostics,[])
  assert.deepEqual(rows(run(body('Item.objects.delete()','Item'))),[])
  assert(run(base.sources[file],{[ledger]:base.sources[ledger]+'\n    objects = manager()\n'}).diagnostics.length)
  assert(run(base.sources[file],{'src/orders/db.py':'from django.db import connection\n'}).diagnostics.length)
})
test('verified upstream Saleor blobs retain specific writes and explicit coverage gaps in the offline graph',()=>{
  const dir=path.join(root,'compiler/test/saleor')
  const manifest=JSON.parse(fs.readFileSync(path.join(dir,'sources.json')))
  const sources={}
  for(const [file,{sha256,gitBlob}] of Object.entries(manifest.files)) {
    const b=fs.readFileSync(path.join(dir,file))
    assert.equal(hash(b),sha256)
    assert.equal(createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex'),gitBlob)
    if(file.endsWith('.py'))sources['src/'+file]=b.toString()
  }
  const g=extract(sources)
  assert.deepEqual(g,extract(Object.fromEntries(Object.entries(sources).reverse())))
  const writes=g.accesses.filter(a=>a.kind==='write'&&a.binding==='src/saleor/warehouse/models.py#Stock')
  for(const [fn,line,column,method] of [
    ['create_stocks',199,36,'bulk_create'],['delete_stocks',67,11,'delete'],
    ['stock_bulk_update',77,23,'bulk_update'],['increase_stock',481,31,'create'],
    ['Stock.increase_stock',545,18,'save'],['Stock.decrease_stock',550,18,'save']]) {
    const w=writes.find(x=>x.from.endsWith('#'+fn)&&x.line===line&&x.column===column)
    assert.equal(w?.method,method,fn)
    assert.equal(sources[w.file].split('\n')[line-1].slice(column-1,column-1+method.length),method)
  }
  assert(g.problems.some(p=>p.message.includes('Custom Django manager')))
  assert(g.problems.some(p=>p.message.includes('Unresolved Python import')))
  console.log(JSON.stringify({upstream:manifest.remote,ref:manifest.ref,files:Object.keys(sources).length,
    symbols:g.symbols.length,calls:g.calls.length,accesses:g.accesses.length,
    unresolved:g.problems.length,stockWrites:writes.map(a=>[a.from,a.line,a.column,a.method])}))
})
