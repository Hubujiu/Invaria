import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { snapshot } from '../snapshot.mjs'
import { extract } from '../facts.mjs'
import { project, draft } from '../architecture.mjs'
import { root, repository } from './fixture.mjs'
import fs from 'node:fs'
import os from 'node:os'
import { standalone, variations } from './variations.mjs'
import { cases } from './native-cases.mjs'
import { route } from '../route.mjs'

test('Git batch snapshots match disk for duplicate, empty, UTF-8 and multi-batch blobs',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-blobs-'))
  t.after(()=>fs.rmSync(dir,{recursive:true}))
  const {commit}=repository(dir,path.join(root,'examples/polyglot/bridge'))
  const body='/*'+ '字'.repeat(370000) + '*/\n'
  const changes=Object.fromEntries(Array.from({length:16},(_,i)=>['src/orders/part'+i+'.cpp',body]))
  changes['src/orders/empty.cpp']=''
  changes['src/orders/last.cpp']='// 🥣\n// 1234 blob 56\n// EOF'
  const rev=commit('batch',changes)
  const disk=snapshot(dir)
  const tree=snapshot(dir,rev)
  assert.equal(tree.digest,disk.digest)
  assert.equal(tree.sources['src/orders/last.cpp'],changes['src/orders/last.cpp'])
  assert.equal(tree.sources['src/orders/empty.cpp'],'')
  assert.equal(tree.sources['src/orders/part15.cpp'],body)
})

test('a long line in a multilingual patch includes the actionable write in bounded navigation',()=>{
  const m=fixture('rust',body=>variations('rust',body).direct.replace('cache[sku].store',
    '/*'+'🥣'.repeat(220)+'*/cache[sku].store'))
  assert.deepEqual(rules(m),['OWNER_WRITE'])
  const text=route(m,'stock','Reserve')
  const line=text.split('\n').find(s=>s.includes('cache[sku].store'))
  assert(line && line.startsWith('…') && line.length<=202 && line.isWellFormed())
})

for (const [ext, fixture] of Object.entries(cases)) {
  test(ext+' carries aliases through views and blocks uncertain origins',()=>{
    const file = 'src/orders/cart.'+ext
    const g = extract({[file]:fixture.body})
    assert.deepEqual(g.problems,[])
    const hits = g.accesses.filter(a=>a.from===file+'#update')
    assert.deepEqual(hits.map(a=>[a.line,a.binding.split('#')[1],a.kind]), fixture.accesses)
  })
}

function fixture(lang, change) {
  const input = snapshot(path.join(root,'examples/polyglot',lang))
  const file = Object.keys(input.sources).find(f=>f.startsWith('src/orders/'))
  const sources = {...input.sources,[file]:change(input.sources[file])}
  return project({...input,sources},extract(sources))
}
function insert(lang,statement) {
  return fixture(lang,body=>body.replace(/^( +)(return |Inventory\.Reserve|Reserve\(|unsafe \{)/m,
    (_,indent,next)=>indent+statement+'\n'+indent+next))
}
const rules = m=>m.diagnostics.map(x=>x.rule)
const changed = lang=>body=>variations(lang,body).direct

for(const lang of standalone) {
  test(lang+' rejects malformed files; neither comments nor literal spellings create calls',()=>{
    const ok = fixture(lang,body=>{
      const comment = ({lua:'--',ruby:'#'})[lang] || '//'
      return body+'\n'+comment+' Stock.set(x,0) Ledger.Stock[sku] = 0; Hold(sku,qty)\n'
    })
    assert.deepEqual(ok.diagnostics,[])
    assert.equal(ok.counts.calls,2)
    const syntax = fixture(lang,body=>body+'\n)}]]\n')
    assert(syntax.diagnostics.some(d=>d.rule==='UNRESOLVED' && d.file.startsWith('src/orders/')))
  })
  test(lang+' positions agree after non-BMP text and CRLF input',()=>{
    const m = fixture(lang,body=>{
      const change=variations(lang,body)
      const lines=change.direct.split('\n')
      if(!['lua','ruby'].includes(lang))
        lines[change.line-1]=lines[change.line-1].replace(/^(\s*)/,'$1/* 🍵 茶 */ ')
      else lines.unshift(lang==='lua'?'-- 🍵 茶':'# 🍵 茶')
      return lines.join('\r\n')
    })
    assert.deepEqual(rules(m),['OWNER_WRITE'])
    const d=m.diagnostics[0]
    const line=m.sources[d.file].split('\r\n')[d.line-1]
    const name=({php:'$cache',swift:'Ledger'})[lang] || 'cache'
    assert(line.slice(d.column-1).startsWith(name),lang+' '+JSON.stringify(d)+' '+line)
  })
}

test('typed alias and label changes follow the declaration, not an inventory keyword',()=>{
  for(const lang of standalone) {
    const input = snapshot(path.join(root,'examples/polyglot',lang))
    const sources = {}
    for(const [f,body] of Object.entries(input.sources)) {
      const text=f.startsWith('src/orders/')?changed(lang)(body):body
      sources[f]=text.replaceAll('Stock','Seats').replaceAll('Reserve','Allocate').replaceAll('Hold','Assign')
    }
    const policy = input.policy.replace('Stock','Seats').replace('Reserve','Allocate')
    const m = project({...input,sources,policy},extract(sources))
    assert.deepEqual(rules(m),['OWNER_WRITE'],lang)
    assert(m.entities[0].binding.endsWith('#Seats'))
    assert(m.facts.calls.some(c=>c.to.endsWith('#Allocate')))
  }
})

test('native aliases, macro expansion and physical lines survive preprocessing',()=>{
  const src = [
    '#include <stdint.h>','int32_t Stock[8];',
    '#define ZERO(x) (Stock[x]=0)', '#line 450 "misleading.c"',
    'void writeEntry(void){ ZERO(1); }',
    'void local(void) { int Stock[2]; Stock[0]=1; }',
    'void adjust(void) { int *view=Stock; view[1]++; }',
    'void escape(void){ int *leak=&Stock[0]; (void)leak; }'
  ]
  const g=extract({'src/ledger/real.c':src.join('\n')})
  assert.deepEqual(g.problems,[])
  assert.deepEqual(g.accesses.map(a=>[a.line,a.kind,a.method]),[[5,'write','='],[7,'write','++'],[8,'unknown','&']])
})

test('Clang cannot read host includes or accept nondeterministic preprocessing',()=>{
  for(const header of ['/etc/hosts','/sysroot/include/../../../etc/passwd','/project/src/../../../etc/hosts']) {
    const g=extract({'src/ledger/a.c':'#include "'+header+'"\n'})
    assert(g.problems.some(p=>p.message.includes('file not found')))
  }
  const g=extract({'src/ledger/a.c':'char *now=__TIME__;'})
  assert(g.problems.some(p=>p.message.includes('reproducible')))
})

test('standard-library AST identifies container operations without exporting system symbols',()=>{
  const g=extract({'src/ledger/a.cpp':[
    '#include <map>', '#include <atomic>', '#include <array>', '#include <vector>',
    'std::map<int,int> Stock; std::atomic<int> number(0);',
    'std::array<int,2> a; std::vector<int> b;',
    'int test(int i){ auto &cache=Stock; int zero=cache[3]; cache.erase(2);',
    'number.store(1); a[i]=2; b.push_back(i); return Stock.at(i); }'
  ].join('\n')})
  assert.deepEqual(g.problems,[])
  assert.equal(g.symbols.length,5)
  assert.deepEqual(g.accesses.map(a=>[a.kind,a.method]),[
    ['write','operator[]'],['write','erase'],['write','store'],['write','='],['write','push_back'],['read','value']
  ])
})

test('native references, overloads and indirect dispatch never invent a public target',()=>{
  assert.deepEqual(rules(fixture('cpp',body=>'#include "../ledger/data.hpp"\n'+
    body.replace('return ', 'auto& ref = ledger::Stock[sku]; ++ref; return '))),['OWNER_WRITE'])
  assert(rules(fixture('c',body=>body.replace('return Reserve','int (*ptr)(int,int)=Reserve; return ptr')))
    .includes('UNRESOLVED'))
  const m=insert('cpp','int Stock[2]; Stock[0] = 1;')
  assert.deepEqual(m.diagnostics,[])
  const g=extract({'src/a/ops.cpp':'int f(int a){return a;} float f(float a){return a;} int use(){return f(1);}'})
  assert.deepEqual(g.problems,[])
  assert.equal(g.calls.length,1)
  assert(!Object.hasOwn(g.exports,'src/a/ops.cpp#f'))
})

test('Rust use trees, lexical shadowing, unknown escapes and dynamic dispatch',()=>{
  const grouped = fixture('rust',body=>'use crate::{ledger::{Stock as cache}};\n'+
    body.replace('    Reserve(', '    cache[sku].fetch_sub(1, std::sync::atomic::Ordering::SeqCst);\n    Reserve('))
  assert.deepEqual(rules(grouped),['OWNER_WRITE'])
  assert.deepEqual(rules(insert('rust','let mut Stock = [1;2]; Stock[0] = 0;')),[])
  assert.deepEqual(rules(insert('rust','let cache = &crate::ledger::Stock; std::hint::black_box(cache);')),['UNCERTAIN'])
  assert(rules(insert('rust','let f = Reserve;')).includes('UNRESOLVED'))
  assert(rules(insert('rust','let x = include!("other.rs");')).includes('UNRESOLVED'))
})

test('CST grouped assignments and interpolation are evaluated, strings and parameter shadows are not',()=>{
  for (const [lang,statement,expected] of [
    ['csharp','(Ledger.Stock[sku]) = 0;','OWNER_WRITE'],
    ['csharp','var x = (Ledger.Stock); x[sku] = 0;','OWNER_WRITE'],
    ['csharp','var a = typeof(Ledger).GetField("Stock");','UNRESOLVED'],
    ['csharp','string s = "Ledger.Stock[sku] = 0;";',null],
    ['ruby','"#{Ledger::Stock[sku] = 0}"','OWNER_WRITE'],
    ['ruby',"'#{Ledger::Stock[sku] = 0}'",null],
    ['php','Ledger::${"Stock"}[$sku]=0;','UNRESOLVED'],
    ['php','$copy = Ledger::$Stock; $copy[$sku] = 0;',null],
    ['kotlin','val Stock = intArrayOf(1); Stock[0]=0',null],
    ['kotlin','ledger.Stock[sku] = 0','OWNER_WRITE'],
    ['dart','final cache = [1]; cache[0] = 0;',null],
    ['lua','local other = {}; other.Stock = {1}', null]
  ]) assert.deepEqual(rules(insert(lang,statement)),expected?[expected]:[],lang+' '+statement)
})

test('TSX/JSX source variants use actual compiler symbols and JSX syntax',()=>{
  const g=extract({
    'src/a/client.tsx':"import {Reserve} from '../b/owner.jsx'; export function Form() {return <Reserve />}",
    'src/b/owner.jsx':'export function Reserve() {return null}'
  })
  assert.deepEqual(g.problems,[])
  assert(g.symbols.some(s=>s.name==='Reserve'))
  assert(g.imports.some(i=>i.names.includes('Reserve')))
})

test('root files and Rust re-exports work without language-specific policy; nested additions remain unowned',()=>{
  const src = snapshot(path.join(root,'examples/polyglot/rust')).sources
  src['src/ledger/data.rs']=src['src/ledger/mod.rs']
  src['src/ledger/mod.rs']='mod data; pub use self::data::Stock;'
  src['src/lib.rs']='pub mod inventory; mod orders; mod ledger; mod catalog; pub fn demo()->bool {orders::Checkout(0,3)}'
  const facts = extract(src)
  const policy=draft(facts,src)
  assert.equal(policy.modules.root,'src/*')
  assert.deepEqual(policy.entities.Stock,{binding:'ledger#Stock',owner:'inventory',public:['Reserve']})
  const model=project({sources:src,policy:JSON.stringify(policy)},facts)
  assert.deepEqual(model.diagnostics,[])
  assert.equal(model.entities[0].binding,'src/ledger/data.rs#Stock')
  const sources = {...src,'src/not_checked/bypass.rs':'pub fn another(){}'}
  const broken=project({sources,policy:JSON.stringify(policy)},extract(sources))
  assert.deepEqual(rules(broken),['UNOWNED'])
})

test('PHP resolves absolute, aliased and case-insensitive classes, respecting property case',()=>{
  for(const [statement,rule] of [
    ['\\Shop\\ledger::$Stock[$sku]=0;','OWNER_WRITE'], ['l::$Stock[$sku]=0;','OWNER_WRITE'],
    ['ledger::$stock[$sku]=0;','UNRESOLVED'], ['inventory::hold($sku,$qty);','PRIVATE_ENTRY']
  ]) {
    const m=fixture('php',body=>body.replace('function Checkout','use Shop\\Ledger as L;\nfunction Checkout')
      .replace('return ',statement+'\n    return '))
    assert.deepEqual(rules(m),[rule])
  }
})
