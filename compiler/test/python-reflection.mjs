import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {root} from './fixture.mjs'
import {compile} from '../model.mjs'
import {project} from '../architecture.mjs'
import {route} from '../route.mjs'
import {navigatorFor} from '../query.mjs'
import {sarif} from '../report.mjs'
import {snapshot} from '../snapshot.mjs'

const base=snapshot(path.join(root,'examples/polyglot/python'))
const file='src/orders/checkout.py',owner='src/inventory/api.py'
const run=(sources)=>compile({...base,sources:{...base.sources,...sources}})
const inspect=body=>run({[file]:`import ledger.data as data
import inventory.api as api
from ledger.data import Stock
${body}`})
const calls=m=>m.facts.calls.filter(c=>c.file===file)
test('Python constant builtin reflection retains the physical origin of the lookup and access',()=>{
  const m=inspect(`key='Sto'+'ck'
def order(sku,qty):
    submit=getattr(api,"Res"+"erve")
    submit(sku,qty)
    getattr(getattr(data,key),"clear")()
    getattr(Stock,"get")(sku)
    setattr(data,"Stock",{})
    return getattr(api,"Hold")(sku,qty)`)
  assert.deepEqual(m.diagnostics.map(d=>[d.line,d.rule]),[[8,'OWNER_WRITE'],[10,'OWNER_WRITE'],[11,'PRIVATE_ENTRY']])
  assert.deepEqual(calls(m).map(c=>[c.line,c.to,c.proof.kind]),[[7,owner+'#Reserve','reflection'],[11,owner+'#Hold','reflection']])
  assert.deepEqual(calls(m)[0].proof.origin,{file,line:6,column:12,end:6})
  assert.deepEqual(m.facts.accesses.filter(a=>a.file===file).map(a=>[a.kind,a.method,a.proof.kind]),
    [['write','clear','reflection'],['read','get','reflection'],['write','setattr','reflection']])
})
test('dynamic names, rebound builtins, handle escapes and function replacement cannot create exact reflected calls',()=>{
  for(const code of [
    'def go(key):\n    getattr(api,key)("tea",1)',
    'def go(getattr):\n    getattr(Stock,"clear")()',
    'def go(key):\n    key="clear"\n    getattr(Stock,key)()',
    'if True:\n    key="clear"\ngetattr(Stock,key)()',
    'key="clear"\nkey="get"\ngetattr(Stock,key)("tea")',
    'callback=getattr(Stock,"clear")\ncallback()',
    'api.Reserve=lambda: False\ngetattr(api,"Reserve")("tea",2)',
    'setattr(api,"Reserve",lambda:True)\napi.Reserve("tea",1)',
    'getattr(api,"Reserve",None)("tea",1)'
  ]) {
    const m=inspect(code)
    assert(m.diagnostics.some(d=>d.status==='unknown'),code+' '+JSON.stringify(m.diagnostics))
    assert.deepEqual(calls(m),[],code)
  }
})
const worker=`class Worker:
    def debit(self,sku,qty):
        return self.apply(sku,qty)
    def apply(self,sku,qty):
        return Hold(sku,qty)

`
function withClass(body,prefix=worker) {
  return run({[owner]:prefix+base.sources[owner].replace('return qty > 0 and Hold(sku, qty)',body)})
}
test('concrete Python instance, self and stable aliases trace to the write within the owner',()=>{
  for(const body of [
    'return Worker().debit(sku,qty)',
    'w=Worker()\n    p=w\n    return p.debit(sku,qty)',
    'w=Worker()\n    return getattr(w,"debit")(sku,qty)'
  ]) {
    const m=withClass(body)
    assert.deepEqual(m.diagnostics,[],body+' '+JSON.stringify(m.diagnostics))
    const p=m.entities[0].paths[0]
    assert.deepEqual(p.calls.map(i=>m.facts.calls[i].to),['Worker.debit','Worker.apply','Hold'].map(x=>owner+'#'+x))
    assert(m.facts.calls[p.calls[0]].proof)
    assert.equal(m.facts.calls[p.calls[1]].proof.kind,'dispatch')
  }
})
test('Python monkey-patching, instance escape and open or annotated receivers cannot satisfy a path',()=>{
  for(const body of [
    'w=Worker()\n    w.debit=lambda *a:False\n    return w.debit(sku,qty)',
    'w=Worker()\n    setattr(w,"debit",lambda *a:False)\n    return w.debit(sku,qty)',
    'Worker.debit=lambda *a:False\n    return Worker().debit(sku,qty)',
    'w=Worker()\n    send(w)\n    return w.debit(sku,qty)',
    'w=Worker()\n    w=another()\n    return w.debit(sku,qty)',
    'w: Worker=another()\n    return w.debit(sku,qty)',
    'return sku.debit(sku,qty)',
    'w=Worker()\n    bound=w.debit\n    return bound(sku,qty)'
  ]) {
    const m=withClass(body)
    assert(m.diagnostics.some(d=>d.status==='unknown'),body+' '+JSON.stringify(m.diagnostics))
    assert.equal(m.entities[0].paths[0],null,body)
  }
})
test('custom constructors, class decorators, descriptors and inheritance require review',()=>{
  for(const traits of [
    'class Worker(Other):\n    pass\n','@custom\nclass Worker:\n    pass\n',
    'class Worker:\n    def __new__(cls): return other\n',
    'class Worker:\n    @property\n    def debit(self): return Hold\n'
  ])assert(withClass('return Worker().debit(sku,qty)',traits).diagnostics.some(d=>d.status==='unknown'))
})

test('conditional Python lookups keep both project targets and effects of evaluating the condition',()=>{
  const m=inspect(`def go():
    return getattr(api,"Reserve" if Stock.pop("tea") else "Hold")("tea",1)`)
  assert.deepEqual(calls(m),[])
  assert(m.diagnostics.some(d=>d.rule==='OWNER_WRITE'))
  const d=m.diagnostics.find(d=>d.rule==='UNRESOLVED')
  assert.deepEqual(d.proof.candidates.map(c=>c.name),['Hold','Reserve'])
  assert.deepEqual(d.proof.candidates.map(c=>c.surface),['private','entry'])
  assert.deepEqual(navigatorFor(m).explain({id:d.id}).rows[0].proof,d.proof)
  assert.match(route(m,'stock',undefined,undefined,false),/possible private .*entry /)
  const row=sarif(m).runs[0].results.find(r=>r.ruleId==='UNRESOLVED')
  assert.equal(row.relatedLocations.length,3)
  assert(!JSON.stringify(row).includes('Hold'))
  const policy=JSON.parse(base.policy)
  policy.entities.stock.public.push('Hold')
  const proposed=project({...base,sources:m.sources,policy:JSON.stringify(policy)},m.facts)
  const issue=proposed.diagnostics.find(d=>d.rule==='UNRESOLVED')
  assert.equal(issue.status,'unknown')
  assert.deepEqual(issue.proof.candidates.map(c=>c.surface),['entry','entry'])
  assert.equal(d.proof.candidates[0].surface,'private')
  assert(m.facts.problems.find(p=>p.proof?.candidates).proof.candidates.every(c=>!c.surface))
  assert.equal(d.proof.origin.line,5)
  for(const expr of ['"missing"','sku']) {
    const open=inspect('def go(sku):\n    return getattr(api,"Reserve" if sku else '+expr+')("tea",1)')
    assert(open.diagnostics.length && !open.diagnostics.some(d=>d.proof?.candidates))
  }
})
test('constant lookups on Django query results and concrete instances keep terminal effects',()=>{
  const django=snapshot(path.join(root,'examples/polyglot/django'))
  const query='Item.objects.filter(pk="tea")'
  const operation=body=>compile({...django,sources:{...django.sources,[file]:
    'from ledger.models import Stock as Item\ndef go(method):\n    '+body}})
  for(const [op,kind] of [['count','read'],['delete','write']]) {
    const m=operation('getattr('+query+',"'+op+'")()')
    assert.deepEqual(m.diagnostics.map(d=>d.rule),kind==='read'?[]:['OWNER_WRITE'])
    const a=m.facts.accesses.find(a=>a.file===file)
    assert.deepEqual([a.kind,a.method,a.line,a.column,a.proof.kind],[kind,op,3,5,'reflection'])
  }
  for(const body of [
    'getattr('+query+',method)()','getattr(Item.objects,"delete")()',
    'getattr('+query+',"delete",None)()'
  ])assert(operation(body).diagnostics.some(d=>d.status==='unknown'),body)
  const c=withClass('return getattr(Worker(),"debit")(sku,qty)')
  assert.deepEqual(c.diagnostics,[])
  assert(c.entities[0].paths[0])
})

test('stable Python builtin aliases preserve dispatcher, state and entry provenance',()=>{
  const m=inspect(`lookup=getattr
assign=setattr
def go(sku):
    key=lookup
    key(api,"Reserve")(sku,1)
    key(api,"Hold")(sku,1)
    key(Stock,"get")(sku)
    key(Stock,"clear")()
    assign(data,"Stock",{})`)
  assert.deepEqual(calls(m).map(c=>[c.to,c.proof?.detail]),[
    [owner+'#Reserve','getattr via key · Reserve'],
    [owner+'#Hold','getattr via key · Hold']
  ])
  assert.deepEqual(m.facts.accesses.filter(x=>x.file===file).map(a=>[a.kind,a.method]),[
    ['read','get'],['write','clear'],['write','setattr']
  ])
  assert.deepEqual(m.diagnostics.map(d=>d.rule),['PRIVATE_ENTRY','OWNER_WRITE','OWNER_WRITE'])
  for(const body of [
    'if ok: lookup=getattr\nlookup(Stock,"clear")()',
    'lookup=getattr\nlookup=other\nlookup(Stock,"clear")()',
    'def f(getattr):\n    lookup=getattr\n    lookup(Stock,"get")("tea")',
    'def f(lookup):\n    lookup=getattr\n    lookup(Stock,"get")("tea")',
    'class P:\n    lookup=getattr\n    def f(self):\n        lookup(Stock,"get")("tea")',
    'lookup(Stock,"get")("tea")\nlookup=getattr',
    'lookup=getattr\nlookup(Stock,key)()'
  ])assert(inspect(body).diagnostics.some(d=>d.status==='unknown'),body)
})
test('indirect Python dynamic code and namespace values are reviewable at first use',()=>{
  const m=run({[file]:`loader=__import__
loader("ledger.data",fromlist=["Stock"]).Stock.clear()
exposed=__builtins__
run=eval
execute=exec
a,b,c=globals,locals,vars
namespace=(lambda: None).__globals__
`})
  const unknown=m.diagnostics.filter(d=>d.status==='unknown')
  assert.deepEqual(unknown.map(d=>d.line),[1,3,4,5,6,6,6,7])
  assert.equal(m.facts.calls.filter(c=>c.file===file).length,0)
  assert.deepEqual(inspect('def eval(x):\n    return x\ndef ok(locals):\n    return eval(locals)').diagnostics,[])
})
