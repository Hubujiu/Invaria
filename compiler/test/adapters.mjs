import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { extract } from '../facts.mjs'
import { compile } from '../model.mjs'
import { route } from '../route.mjs'
import { snapshot } from '../snapshot.mjs'
import { root } from './fixture.mjs'

function sample(lang) { return snapshot(path.join(root,'examples/polyglot',lang)) }
function add(lang,files) {
  const base = sample(lang)
  return compile({ ...base, sources:{...base.sources,...files} })
}
const rules = m => m.diagnostics.map(d=>d.rule)
const extra = (lang, name, body) => add(lang,{ ['src/orders/'+name]: body })
const column = (line, ref) => line.indexOf(ref)+1

test('JS, MJS and TS share symbols, including a JSDoc state, re-export and renamed call', () => {
  const m=add('javascript',{
    'src/orders/api.mjs':"export { Stock as available } from '../ledger/data.js'",
    'src/orders/probe.ts':"import { available as x } from './api.mjs'\nconst y=x\nconst msg='茶🌱'; y.delete('tea')"
  })
  assert.deepEqual(rules(m),['OWNER_WRITE'])
  assert.equal(m.diagnostics[0].column,column("const msg='茶🌱'; y.delete('tea')",'y.delete'))
  assert.equal(m.facts.adapters.length,1)
})
test('strict TS and JS suppression cannot be masked by the presence of untyped JS parameters', () => {
  const m=add('javascript',{
    'src/orders/untyped.ts':'export function f(x) { return x }',
    'src/orders/suppressed.js':'// @ts-nocheck\nexport const x = something()'
  })
  assert(m.diagnostics.some(d=>d.message.includes('TS7006')))
  assert(m.diagnostics.some(d=>d.message.includes('suppression')))
  assert.equal(m.diagnostics.length,2)
})
test('no state binding by spelling when the built-in Map is shadowed', () => {
  const m=add('javascript',{'src/ledger/data.js':"class Map {get() {return 0} set(a,b) {}}\nexport const Stock=new Map()"})
  assert(rules(m).includes('BINDING'))
})
test('two empty JavaScript maps in one declaration retain distinct identity. Mutable values never become reads',()=>{
  const ledger='src/ledger/data.js',order='src/orders/probe.js'
  const sources={[ledger]:'export const Stock=new Map(), Other=new Map()',
    [order]:"import {Stock,Other} from '../ledger/data.js'\nStock.get('tea')\nOther.clear()\nStock.set('tea',1)"}
  const g=extract(sources)
  assert.deepEqual(g.problems,[])
  assert.deepEqual(g.accesses.map(a=>[a.binding,a.kind]),[
    [ledger+'#Stock','read'],[ledger+'#Other','write'],[ledger+'#Stock','write']])
  const m=extract({...sources,[order]:sources[order].replace("Stock.get('tea')","Stock.get('tea').qty=0")
    .replace("Stock.set('tea',1)","Stock.set('tea',{qty:3})")})
  assert.deepEqual(m.accesses.filter(a=>a.binding.endsWith('#Stock')&&a.kind==='unknown')
    .map(a=>a.method),['get mutable value','mutable value'])
})
test('Python resolves facade and immutable redirect chains in later files, without shadow false positives', () => {
  const m=add('python',{
    'src/orders/a.py':[
      'from orders import supply as ref',
      'from orders import request',
      'def demo(ref): ref.clear()',
      'def buy(): return request("tea", 1)',
      '说明 = "🚀"; ref.update(tea=2)',
      'del ref["tea"]',
      'ref["tea"] += 1'
    ].join('\n'),
    'src/orders/__init__.py':'from .z import cache as supply\nfrom inventory.api import Reserve as request',
    'src/orders/z.py':'import ledger.data as db\nalias = db.Stock\ncache = alias'
  })
  assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.line,d.column]),[
    ['OWNER_WRITE',5,12],['OWNER_WRITE',6,5],['OWNER_WRITE',7,1]
  ])
  assert(m.facts.calls.some(c=>c.from.endsWith('a.py#buy')&&c.to.endsWith('api.py#Reserve')))
})
test('Python rejects unknown members, namespace escapes, global writes, ambiguous imports and dynamically passed state', () => {
  const m=extra('python','probe.py',[
    'import ledger.data as db','from ledger.data import Stock',
    'getattr(db, "Stock").clear()','db.Missing.clear()','def mutate():',
    '    global Stock','    Stock |= {"tea": 0}','def pass_on(): return Stock','from missing import action'
  ].join('\n'))
  assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.line]),[
    ['OWNER_WRITE',3],['UNRESOLVED',4],['UNRESOLVED',6],['UNCERTAIN',8],['UNRESOLVED',9]
  ])
})
test('Python checks annotations and nested operations, rejects invalid top-level statements, executes nothing', () => {
  const m=add('python',{
    'src/orders/type.py':'from ledger.data import Stock\ndef trick(x: Stock.clear()): pass\nStock["tea"][1] = 0',
    'src/orders/syntax.py':'return 3',
    'src/orders/side.py':'raise RuntimeError("this file must never execute")'
  })
  assert.deepEqual(rules(m),['UNRESOLVED','OWNER_WRITE','UNCERTAIN'])
})
test('Java indexes explicit static imports, shadowing, parenthesized aliases, unknown views, references and reflection', () => {
  const body=[
    'package orders;', 'import static ledger.Data.Stock;', 'import static inventory.Api.Hold;',
    'class Probes {', ' static { if (true) throw new Error(); }',
    ' static void shadow(java.util.Map<String,Integer> Stock) { Stock.clear(); }',
    ' static void run(){', '  var alias = (Stock);',
    '  String s = "茶🌱"; alias.compute("tea", (key,n) -> 0);',
    '  Stock.values();','  Runnable r = Stock::clear;', '  Probes.class.getFields();',' }','}'
  ]
  const m=extra('java','Probes.java',body.join('\n'))
  assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.line]),[
    ['PRIVATE_ENTRY',3],['OWNER_WRITE',9],['UNCERTAIN',10],['UNCERTAIN',11],['UNRESOLVED',12]
  ])
  assert.equal(m.diagnostics[1].column,column(body[8],'alias'))
})
test('Java parse errors, unresolved symbols and overloaded names remain actionable at source', () => {
  const m=add('java',{
    'src/orders/A.java':'class A { static int f(){return 1} }',
    'src/orders/B.java':'class B { static int f(){return missing;} }',
    'src/orders/C.java':'class C { static int f(){return 0;} static int f(int x){return x;} }'
  })
  assert.deepEqual(m.diagnostics.map(d=>[d.rule,path.basename(d.file)]),[
    ['UNRESOLVED','A.java'],['UNRESOLVED','B.java'],['UNRESOLVED','C.java']
  ])
})
test('Go ignores line remapping, resolves SDK imports, local declarations and mutations without running init', () => {
  const body=['package orders','import ("fmt"; "ledger")','//line untrusted:800',
    'func init(){ panic("must not run") }', 'func init(){ fmt.Println("test") }',
    'func use(){', ' var a = ledger.Stock', ' s := "茶🌱"; a[s]--', ' delete(a, "x")', ' clear(a)',
    ' for range a {}', ' _ = len(a)', '}', 'func shadow(){ Stock := map[string]int{}; Stock["tea"]++ }']
  const m=extra('go','probe.go',body.join('\n'))
  assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.file,d.line]),[8,9,10].map(n=>['OWNER_WRITE','src/orders/probe.go',n]))
  assert.equal(m.diagnostics[0].column,column(body[7],'a[s]'))
  assert.deepEqual(m.facts.accesses.filter(a=>a.file.endsWith('probe.go')).map(a=>a.method),['--','delete','clear','range','len'])
})
test('Go empty files, syntax errors, blank owner imports, package resolution, type errors and build directives fail closed', () => {
  const m=add('go',{
    'src/orders/a.go':'','src/orders/b.go':'invalid syntax',
    'src/orders/c.go':'package orders\nimport _ "inventory"',
    'src/orders/d.go':'package orders\nimport _ "example.invalid/dependency"',
    'src/orders/e.go':'package orders\nconst X int="no"',
    'src/orders/f.go':'//go:build ignore\npackage orders'
  })
  assert.deepEqual(m.diagnostics.map(d=>[d.rule,path.basename(d.file),d.line]),[
    ['UNRESOLVED','a.go',1],['UNRESOLVED','b.go',1],['UNCERTAIN','c.go',2],
    ['UNRESOLVED','d.go',2],['UNRESOLVED','e.go',2],['UNRESOLVED','f.go',1]
  ])
})
test('identical symbol spellings across adapters do not produce fabricated links or arbitrary ownership', () => {
  const ts=sample('typescript'), py=sample('python')
  const sources={...ts.sources,...py.sources}
  const m=compile({...ts,sources})
  assert(rules(m).includes('BINDING'))
  assert(rules(m).includes('ENTRY'))
  assert.equal(m.facts.calls.length,4)
  for (const c of m.facts.calls) assert.equal(path.extname(c.file),path.extname(c.to.split('#')[0]))
  assert.throws(()=>route(m,'stock','Reserve'),/Broken entry/)
  assert.deepEqual(extract(Object.fromEntries(Object.entries(sources).reverse())),m.facts)
})
