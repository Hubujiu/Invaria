import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {root} from './fixture.mjs'
import {compile} from '../model.mjs'
import {hash,json,snapshot} from '../snapshot.mjs'
import {extract} from '../facts.mjs'
import {review} from '../pr.mjs'
import {verdict} from '../verdict.mjs'
import {route,routeData} from '../route.mjs'
import {macroCrate,generatedAPI,boxedPort,generatedReceivers} from './rust-crate.mjs'

const base=snapshot(path.join(root,'examples/polyglot/rust'))
const file='src/orders/mod.rs',owner='src/inventory/mod.rs',ledger='src/ledger/mod.rs'
const prefix=`use crate::ledger::Stock;
use crate::inventory::Reserve;
use std::sync::atomic::Ordering;
`
const sample=(text,edition='2021')=>({...base,sources:{...base.sources,[file]:text},
  analysis:json({rust:{edition}})})
const run=(defs,body,edition)=>compile(sample(prefix+defs+`
pub fn Checkout(sku: usize, qty: i32) -> bool {
    ${body}
    Reserve(sku,qty)
}`,edition))
const writes=m=>m.facts.accesses.filter(a=>a.file===file&&a.kind==='write')
test('match guards execute expanded macros and preserve the following arm call',()=>{
  const model=compile(sample(prefix+`macro_rules! mark { ($i:expr) => {{ Stock[$i].store(0, Ordering::SeqCst); true }}; }
pub fn Checkout(sku: usize, qty: i32) -> bool {
    match sku {
        n if mark!(n) => Reserve(n, qty),
        _ => false
    }
}`))
  assert.deepEqual(model.diagnostics.map(d=>[d.rule,d.line,d.column,d.proof.detail]),[['OWNER_WRITE',7,14,'mark!']])
  assert(model.facts.calls.some(c=>c.file===file && c.line===7 && c.to===owner+'#Reserve'))
})

test('the rust-analyzer expander is pinned, WebAssembly-only and has no host imports',()=>{
  const dir=path.join(root,'compiler/adapters/extra/mbe')
  const binary=fs.readFileSync(path.join(dir,'engine.wasm'))
  assert.equal(fs.readFileSync(path.join(dir,'engine.sha256'),'ascii').split(' ')[0],hash(binary))
  assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(binary)),[])
  assert(!binary.includes('/workspace/'))
})
const decl=`macro_rules! act {
    (read $i:expr) => { Stock[$i].load(Ordering::SeqCst) };
    (write $i:expr) => { Stock[$i].store(0,Ordering::SeqCst) };
}
macro_rules! batch {
    ($($i:expr),+ $(,)?) => {{ $(act!(write $i);)+ }};
}`
test('macro_rules chooses the invoked arm, including repetitions, nested macros and UTF-16 physical lines',()=>{
  const good=run(decl,'/* 茶🍵 */ act!(read sku);')
  assert.deepEqual(good.diagnostics,[])
  assert.deepEqual(good.facts.accesses.filter(a=>a.file===file).map(a=>[a.kind,a.method]),[['read','load']])
  const bad=run(decl,'/* 茶🍵 */ batch!(sku,1,);')
  assert.match(bad.facts.engine,/ra_ap_mbe/)
  assert.deepEqual(bad.diagnostics.map(d=>[d.rule,d.line,d.column]),[1,2].map(()=>['OWNER_WRITE',12,15]))
  assert.deepEqual(writes(bad).map(a=>[a.proof.detail,a.proof.origin.line,a.proof.spelling.line,a.proof.occurrence]),
    [['batch! → act!',8,6,undefined],['batch! → act!',8,6,2]])
  assert(bad.facts.calls.some(c=>c.file===file && c.line===13 && c.column===5 && c.to===owner+'#Reserve'))
  assert.equal(json(bad),json(run(decl,'/* 茶🍵 */ batch!(sku,1,);')))
})
test('Rust expansion supports expression grouping, $crate and argument-bound state through an alias',()=>{
  const good=sample(`macro_rules! order {
    ($p:expr, $n:expr) => { $crate::inventory::Reserve($p, $n*2) };
}
pub fn Checkout(sku:usize, qty:i32)->bool{order!(sku, qty + 1)}`)
  const m=compile(good)
  assert.deepEqual(m.diagnostics,[])
  const call=m.facts.calls.find(c=>c.file===file)
  assert.equal(call.to,owner+'#Reserve')
  assert.equal(call.proof.detail,'order!')
  assert.match(route(m,'stock','Reserve'),/macro order!/)
  const bad=run(`macro_rules! clear {
    ($t:ident, $i:expr) => {{ let view = &$t; view[$i].store(0, Ordering::SeqCst); }};
}`,'clear!(Stock,sku);')
  assert.deepEqual(bad.diagnostics.map(d=>d.rule),['OWNER_WRITE'])
  assert.equal(writes(bad)[0].binding,ledger+'#Stock')
})
test('unused arms and eliminated arguments do not manufacture effects. Dynamic expansion is never run',()=>{
  const m=run('macro_rules! ignore { ($s:expr) => { () }; }','ignore!(Stock[sku].store(0,Ordering::SeqCst));')
  assert.deepEqual(m.diagnostics,[])
  assert(!m.facts.accesses.some(a=>a.file===file))
  for(const [defs,body] of [
    ['', 'external_crate::assert_safe!(sku);'],
    ['macro_rules! hidden { () => { include!("/etc/hosts"); }; }','hidden!();'],
    ['macro_rules! self_ref { () => { self_ref!(); }; }','self_ref!();'],
    ['macro_rules! grab { ($s:expr)=>{ Stock[$s].store(0,Ordering::SeqCst) } }','grab!();'],
    ['macro_rules! set { ()=>{Stock[0].store(0,Ordering::SeqCst)} }','let Stock = [1]; set!();'],
    ['macro_rules! make { () => { fn generated(){} }; }','make!();'],
    ['#[macro_export]\nmacro_rules! saved { () => {Stock[0].store(0,Ordering::SeqCst)} }','saved!();']
  ]){
    const result=run(defs,body)
    assert(result.diagnostics.some(d=>d.status==='unknown'),body)
    assert.equal(verdict(result).exit,1)
  }
})
test('Rust edition is a pinned analysis input. 2024 expr supports a const block that 2021 rejects',()=>{
  const defs='macro_rules! index { ($n:expr)=>{ Stock[$n].load(Ordering::SeqCst) }; }'
  const source=prefix+defs+'\nfn probe(){index!(const {0});}'
  const older=sample(source),modern=sample(source,'2024')
  const parsed=compile(modern)
  assert.deepEqual(parsed.diagnostics,[])
  const m=review(older,modern)
  assert.equal(verdict(m).exit,1)
  assert(m.pr.policy.requiresApproval)
  assert.deepEqual(m.pr.policy.candidate,[])
  assert.throws(()=>extract(base.sources,'{"rust":{"edition":"2030"}}'),/edition/)
})
test('generated writes inside the public owner still provide actual route coordinates after multiline expansion',()=>{
  const input=sample(base.sources[file])
  input.sources[owner]=prefix.replace('use crate::inventory::Reserve;\n','')+`macro_rules! change {
    ($i:expr) => {{
        Stock[$i].store(0, Ordering::SeqCst);
        true
    }};
}
pub fn Reserve(sku:usize, qty:i32)->bool {
    change!(
        sku
    )
}`
  const m=compile(input)
  assert.deepEqual(m.diagnostics,[])
  assert(m.entities[0].paths[0])
  assert.match(route(m,'stock','Reserve'),/api|mod.rs:10-12 \[macro change!/)
  const a=m.facts.accesses.find(a=>a.file===owner)
  assert.deepEqual([a.line,a.end,a.proof.origin.line,a.proof.spelling.line],[10,12,3,5])
})

test('attribute macros, derives and conditional statements cannot silently transform source',()=>{
  const ok=run('#[derive(Clone,Debug)] struct Example;','let _data=include_bytes!("/no/io");')
  assert.deepEqual(ok.diagnostics,[])
  for(const [decls,stmt] of [
    ['#[queue::entry] fn f(){}',''],['#[derive(Clone, Event)] struct S;',''],
    ['#[derive(lib::Debug)] struct S;',''],['','#[cfg(any())] let n = 1;'],
    ['','include_str!(env!("OUT_DIR"));']
  ]) {
    const m=run(decls,stmt)
    assert(m.diagnostics.some(d=>d.rule==='UNRESOLVED'),decls+stmt)
    assert.equal(verdict(m).exit,1)
  }
  const m=run('macro_rules! make { () => { fn generated() { Stock[0].store(0, Ordering::SeqCst); } }; }','make!();')
  assert(!m.facts.symbols.some(s=>s.name==='generated'))
  assert.deepEqual(writes(m),[])
  assert.equal(verdict(m).exit,1)
})

const dispatch=`pub trait Port {fn debit(&self,k:usize,n:i32)->bool;}
pub struct Writer;
impl Port for Writer {
    fn debit(&self,k:usize,n:i32)->bool {Hold(k,n)}
}
`
test('a concrete Rust receiver survives trait-object coercion and immutable aliases',()=>{
  const input=sample(base.sources[file])
  input.sources[owner]=dispatch+input.sources[owner].replace('sku < Stock.len() && qty > 0 && Hold(sku, qty)',
    'let writer = Writer; let p:&dyn Port = &writer; let alias=p; alias.debit(sku,qty)')
  const good=compile(input)
  assert.deepEqual(good.diagnostics,[])
  const edge=good.facts.calls.find(c=>c.proof?.kind==='dispatch')
  assert.equal(edge.to,owner+'#Writer.debit')
  assert(good.entities[0].paths[0])
  input.sources[file]=`use crate::inventory::{Port, Writer};
pub fn Checkout(sku:usize,qty:i32)->bool {
  let handle:&dyn Port = &Writer;
  handle.debit(sku,qty)
}`
  const bad=compile(input)
  assert.deepEqual(bad.diagnostics.map(d=>[d.rule,d.line]),[['PRIVATE_ENTRY',4]])
  assert.match(bad.diagnostics[0].proof.detail,/Writer as Port/)
})
test('trait arguments, generic parameters and mutable Rust callbacks never resolve by name alone',()=>{
  const input=sample(`use crate::inventory::{Port, Writer};
fn user(p:&dyn Port)->bool{p.debit(0,1)}
fn dynamic<Writer:Port>(p:Writer)->bool{p.debit(0,1)}
fn reset(p:&dyn Port)->bool {
  let mut a:&dyn Port = &Writer;
  if true {a=p;}
  a.debit(0,1)
}`)
  input.sources[owner]=dispatch+input.sources[owner]
  const m=compile(input)
  assert.deepEqual(m.diagnostics.map(d=>[d.line,d.rule]),[2,3,7].map(i=>[i,'UNRESOLVED']))
  assert(!m.facts.calls.some(c=>c.file===file))
})

const flags={edition:'2021',test:false,features:{rapid:false,'non-empty':true},
  variants:{fast:{features:{rapid:true}},tests:{test:true}}}
function configured(code,rust=flags){
  return {...sample(code),analysis:json({rust})}
}
test('closed Rust cfg selects actual expansion arms, physical spans and all review-pinned variants',()=>{
  const text=prefix+`#[cfg(not(feature = "rapid"))]
macro_rules! adjust { ($i:expr) => { Stock[$i].load(Ordering::SeqCst) }; }
#[cfg(feature = "rapid")]
macro_rules! adjust { ($i:expr) => { Stock[$i].store(0,Ordering::SeqCst) }; }
pub fn Checkout(sku:usize, qty:i32)->bool {
    #[cfg(all(not(test),any(feature="non-empty",feature="rapid")))]
    { /* 🍐 */ adjust!(sku); }
    #[cfg(test)]
    { Stock[sku].load(Ordering::SeqCst); }
    Reserve(sku,qty)
}
`
  const input=configured(text)
  const m=compile(input)
  assert.deepEqual(m.checks.map(x=>[x.id,x.findings,x.skipped]),[['default',0,2],['fast',1,2],['tests',0,2]])
  assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.variant,d.line,d.column,d.proof.origin.line]),
      [['OWNER_WRITE','fast',10,16,7]])
  assert.equal(m.variants[0].facts.calls.filter(c=>c.file===file).length,1)
  assert.match(m.facts.engine,/cfg-expr@0\.18\.0/)
  assert.deepEqual(m.facts.skipped.map(r=>[r.reason,r.line,r.end]),[['rust-cfg',6,7],['rust-cfg',11,12]])
  const proposed={...input,analysis:json({rust:{...flags,variants:undefined}})}
  assert.equal(verdict(compile(proposed)).exit,0)
  const r=review(input,proposed)
  assert.equal(verdict(r).exit,1)
  assert(r.pr.policy.requiresApproval)
  assert.equal(r.pr.retained[0].variant,'fast')
  assert.deepEqual(r.pr.policy.candidate,[])
  assert.equal(json(r),json(review(input,proposed,{incremental:false})))
})
test('cfg-expr masks an attached test item only and preserves subsequent spans in CRLF text',()=>{
  const code=['#[cfg(test)]','// item comment','#[inline]','fn test_only() { hidden!(); }',
    '#[cfg(not(test))]','fn chosen() {}','fn next() { chosen(); }'].join('\r\n')
  const graph=extract({[file]:code},json({rust:{test:false}}))
  assert.deepEqual(graph.problems,[])
  assert.deepEqual(graph.symbols.map(s=>[s.name,s.line]),[['chosen',6],['next',7]])
  assert.deepEqual(graph.skipped,[{file,unit:file,line:1,column:1,end:4,reason:'rust-cfg'}])
  assert.equal(graph.calls[0].line,7)
  const testing=extract({[file]:code},json({rust:{test:true}}))
  assert(testing.problems.some(p=>p.line===4))
})
test('incomplete, malformed or unsupported Rust cfg attributes stay visible to the gate',()=>{
  for(const attr of ['cfg(feature="absent")','cfg(any(test,feature="absent"))','cfg(target_os="linux")',
    'cfg(not(test,test))','cfg_attr(feature="rapid",custom)','cfg(feature="rapid",test)','cfg(cfg(test))']) {
    const g=extract({[file]:'#['+attr+'] fn f(){}'},json({rust:{features:{rapid:true},test:true}}))
    assert(g.problems.length,attr)
    assert(!g.skipped?.length,attr)
  }
  const g=extract({[file]:'#[cfg(test)] mod external;'},json({rust:{test:false}}))
  assert(g.problems.length)
  for(const rust of [{test:0},{features:{fast:1}},{features:{'--cfg':false}},{features:{rapid:true},variants:{fast:{features:{missing:false}}}},
    {variants:{tests:{test:true}}},{variants:{a:{}}},{test:true,variants:{default:{test:false}}}])
    assert.throws(()=>extract(base.sources,json({rust})),/invalid/)
  assert.throws(()=>extract(base.sources,json({rust:flags,clang:{variants:{debug:{A:1}}}})),/variant names/)
})

test('explicit crate exports bind through two distinct source files and retain occurrence and physical token locations',()=>{
  const good=compile(macroCrate())
  assert.deepEqual(good.diagnostics,[])
  const edge=good.facts.calls.find(c=>c.file===file)
  assert.equal(edge.to,owner+'#Reserve')
  assert.equal(edge.proof.origin.file,owner)
  const bad=compile(macroCrate('bad'))
  assert.deepEqual(bad.diagnostics.map(d=>[d.rule,d.file,d.line,d.column,d.proof.occurrence??1]),[
    ['OWNER_WRITE',file,2,14,1],['OWNER_WRITE',file,2,14,2]
  ])
  assert.notEqual(bad.diagnostics[0].id,bad.diagnostics[1].id)
  for(const {proof:p} of bad.diagnostics) {
    assert.equal(p.detail,'crate::batch! → crate::change!')
    assert.deepEqual([p.origin.file,p.origin.line],['src/catalog/mod.rs',10])
    assert.deepEqual([p.spelling.file,p.spelling.line,p.spelling.column],['src/ledger/commands.rs',4,19])
  }
  assert.match(route(bad,'stock','Reserve'),/token src\/ledger\/commands.rs:4 #2/)
  const relaxed=macroCrate('bad')
  relaxed.sources['src/orders/mod.rs']=relaxed.sources[file].replace('sku,sku','sku')
  const diff=review(macroCrate('bad'),relaxed)
  assert.equal(diff.pr.retained.length,1)
  assert.equal(diff.pr.fixed.length,1)
})
test('unrelated files, competing roots and indeterminate module declarations cannot supply a macro',()=>{
  for(const edit of [
    s=>delete s['src/lib.rs'],
    s=>s['src/main.rs']='fn main(){}',
    s=>s['src/lib.rs']=s['src/lib.rs'].replace('pub mod catalog;',''),
    s=>s['src/lib.rs']=s['src/lib.rs'].replace('pub mod orders;','#[path="other.rs"] pub mod orders;'),
    s=>s['src/orders.rs']='pub fn unrelated(){}',
    s=>s['src/ledger/mod.rs']+='pub mod commands;\n',
    s=>s['src/lib.rs']+='\n#[macro_export]\nmacro_rules! batch { ($x:expr,$y:expr) => { () }; }\n',
    s=>s['src/orders/mod.rs']=s['src/orders/mod.rs'].replace('crate::batch!','other::batch!')
  ]) {
    const input=macroCrate('bad')
    edit(input.sources)
    const m=compile(input)
    assert(m.diagnostics.some(d=>d.status==='unknown'),String(edit))
    assert.equal(writes(m).length,0,String(edit))
  }
  const unmodeled=compile(macroCrate('unknown'))
  assert(unmodeled.facts.problems.length)
  assert.equal(writes(unmodeled).length,0)
})
test('substituted identifiers keep the spelling site in the calling module',()=>{
  const input=macroCrate('good')
  input.sources['src/ledger/commands.rs']=`#[macro_export]
macro_rules! wipe { ($s:ident)=>{ $s[0].store(0, ::std::sync::atomic::Ordering::SeqCst) }; }
`
  input.sources[file]='use crate::ledger::Stock;\n'+input.sources[file].replace('// No extra adjustment','crate::wipe!(Stock);')
  const m=compile(input)
  assert.deepEqual(m.diagnostics.map(d=>d.rule),['OWNER_WRITE'])
  const {spelling,origin}=m.diagnostics[0].proof
  assert.equal(origin.file,'src/ledger/commands.rs')
  assert.deepEqual([spelling.file,spelling.line,spelling.column],[file,3,18])
})

test('cfg_attr keeps predicate nesting, byte ranges, disabled items and normal attribute review',()=>{
  const code=`#[cfg_attr(all(not(test),feature="rapid"), cfg_attr(feature="rapid", cfg(test)),)]
fn excluded() { unavailable!(); }
#[cfg_attr(feature="rapid", derive(Clone,Debug))]
struct Example;
#[cfg_attr(test,custom)]
fn chosen(){}
fn later(){ /* 🍏 */ chosen(); }
`.replaceAll('\n','\r\n')
  const graph=(test,rapid=true)=>extract({[file]:code},json({rust:{test,features:{rapid}}}))
  const active=graph(false)
  assert.deepEqual(active.problems,[])
  assert.deepEqual(active.skipped.map(s=>[s.line,s.end]),[[1,2]])
  assert.deepEqual(active.calls.map(s=>[s.line,s.column]),[[7,22]])
  const disabled=graph(false,false)
  assert(disabled.problems.some(p=>p.line===2))
  const custom=graph(true)
  assert(custom.problems.some(p=>p.line===5&&p.message.includes('custom')))
  for(const attr of [
    'cfg_attr(feature="rapid",inline,cold)','cfg_attr(unknown,inline)',
    'cfg_attr(feature="rapid",cfg(unknown))','cfg_attr(feature="rapid",cfg_attr(test))',
    'cfg_attr(feature="rapid",cfg(not(test,test)))',
    'cfg_attr(feature="rapid",derive(ThirdParty))'
  ]) {
    const g=extract({[file]:'#['+attr+'] struct Thing;'},json({rust:{test:false,features:{rapid:true}}}))
    assert(g.problems.length,attr)
  }
})
test('conditional link names dispatch to their respective ABI definition and reject conflicting names',()=>{
  const input=snapshot(path.join(root,'examples/boundaries/native'))
  const client='src/orders/checkout.rs'
  const source=input.sources[client]
  const both='#[cfg_attr(not(feature="fast"),link_name="Reserve")] #[cfg_attr(feature="fast",link_name="Hold")]'
  input.sources[client]=source.replace('#[link_name = "Reserve"]',both)
  const model=compile(input)
  assert.deepEqual(model.diagnostics.map(d=>[d.variant,d.rule,d.line]),[['fast','PRIVATE_ENTRY',23]])
  assert.equal(model.facts.calls.find(c=>c.file===client&&c.via).via.name,'Reserve')
  assert.equal(model.variants[0].facts.calls.find(c=>c.file===client&&c.via).via.name,'Hold')
  input.sources[client]=source.replace('#[link_name = "Reserve"]','#[link_name="Reserve"] '+both)
  const conflict=compile(input)
  assert(conflict.diagnostics.some(d=>d.status==='unknown' && d.message.includes('Conflicting Rust link_name')))
  assert(!conflict.facts.calls.some(c=>c.file===client&&c.via))
})

test('file imports and local_inner_macros distinguish definition tokens from caller tokens',()=>{
  const m=compile(macroCrate('bad-inner'))
  assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.line,d.proof?.detail]),[1,2].map(()=>
    ['OWNER_WRITE',4,'crate::batch as adjust! → crate::change!']))
  assert(m.facts.calls.some(c=>c.file===file && c.proof?.detail==='crate::submit!'))
  const passed=macroCrate('bad-inner')
  passed.sources['src/catalog/mod.rs']+=`
#[macro_export(local_inner_macros)]
macro_rules! passthrough { ($v:expr) => { $v }; }`
  passed.sources[file]=passed.sources[file].replace('adjust!(sku,sku);','crate::passthrough!(change!(sku));')
  const inert=compile(passed)
  assert.deepEqual(inert.diagnostics,[])
  for(const alias of ['use crate::change as adjust;','use crate::*;','pub use crate::batch as adjust;']) {
    const input=macroCrate('bad-inner')
    input.sources[file]=alias+'\n'+input.sources[file]
    assert(compile(input).diagnostics.some(d=>d.status==='unknown'),alias)
  }
})
test('nested macro argument delimiters select the same matcher arm as rustc',()=>{
  for(const [id,count] of [['bad-group',2],['good-group',0]]){
    const m=compile(macroCrate(id))
    assert.deepEqual(m.diagnostics.map(d=>d.rule),Array(count).fill('OWNER_WRITE'))
  }
  const defs=`macro_rules! select {
    ([$i:expr])=>{ Stock[$i].store(0,Ordering::SeqCst) };
    ($i:expr)=>{ () };
  }`
  assert.deepEqual(run(defs,'select!([sku]);').diagnostics.map(d=>d.rule),['OWNER_WRITE'])
  assert.deepEqual(run(defs,'select![sku];').diagnostics,[])
})
test('nested executable arguments remain visible while stringify! is inert',()=>{
  for(const [id,detail] of [['bad-vector','vec! → crate::change!'],['bad-block','dbg! → crate::batch! → crate::change!']]) {
    const m=compile(macroCrate(id))
    assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.proof?.detail]),[1,2].map(()=>['OWNER_WRITE',detail]))
    assert.equal(new Set(m.diagnostics.map(d=>d.id)).size,2)
    assert(m.diagnostics.every(d=>d.proof?.spelling?.file==='src/ledger/commands.rs'))
  }
  assert.deepEqual(compile(macroCrate('good-text')).diagnostics,[])
  assert.deepEqual(run('','stringify!(Stock[sku].store(0,Ordering::SeqCst));').diagnostics,[])
  const m=run('','dbg!(Stock[sku].store(0,Ordering::SeqCst));')
  assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.proof?.detail]),[['OWNER_WRITE','dbg!']])
  const unknown=run('','assert!(true && plugin::take!());')
  assert(unknown.diagnostics.some(d=>d.status==='unknown' && d.proof?.detail==='assert!'))
  for(const [defs,body] of [
    ['use plugin::stringify;','stringify!(Stock);'],
    ['use plugin::something as dbg;','dbg!(sku);'],
    ['','debug_assert!(plugin::write!());']
  ])assert(run(defs,body).diagnostics.some(d=>d.status==='unknown'),body)
})
test('one unmatched invocation cannot discard proven expansions in the same source file',()=>{
  const m=run(`macro_rules! debit {
    ($x:expr)=>{Stock[$x].store(0,Ordering::SeqCst)};
  }`,'debit!(sku);\n    debit!();\n    debit!(0);')
  assert.equal(writes(m).length,2)
  assert.equal(m.facts.problems.filter(p=>p.message.includes('Unmatched')).length,1)
  assert.equal(m.diagnostics.filter(d=>d.rule==='OWNER_WRITE').length,2)
})

test('only an explicit Rust target activates platform predicates, and dropping a failing target needs review',()=>{
  const text=prefix+`#[cfg(all(windows, target_arch="x86_64",target_pointer_width="64"))]
macro_rules! adjust { ($i:expr) => { Stock[$i].store(0,Ordering::SeqCst) }; }
#[cfg(not(windows))]
macro_rules! adjust { ($i:expr) => { Stock[$i].load(Ordering::SeqCst) }; }
pub fn Checkout(sku: usize,qty:i32)->bool {
    adjust!(sku);
    Reserve(sku,qty)
}
`
  const target='x86_64-unknown-linux-gnu'
  const input=configured(text,{target,variants:{
    windows:{target:'x86_64-pc-windows-msvc'},mac:{target:'aarch64-apple-darwin'},
    web:{target:'wasm32-unknown-unknown'}
  }})
  const model=compile(input)
  assert.deepEqual(model.diagnostics.map(d=>[d.rule,d.variant,d.line,d.proof.origin.line]),[
    ['OWNER_WRITE','windows',9,5]
  ])
  assert.deepEqual(model.checks.map(c=>[c.id,c.skipped]),[['default',1],['mac',1],['web',1],['windows',1]])
  const pr=review(input,configured(text,{target}))
  assert.equal(verdict(pr).exit,1)
  assert.equal(pr.pr.policy.requiresApproval,true)
  assert.equal(pr.pr.retained[0].variant,'windows')
  assert.equal(pr.pr.policy.candidate.length,0)
  assert(compile(configured(text,{test:false})).diagnostics.some(d=>d.status==='unknown'))
})

test('unknown targets and compiler-specific options stay explicit, even without other cfg items',()=>{
  const src={[file]:'fn study() {}'}
  const unknown=extract(src,json({rust:{target:'x86_64-unknown-mystery'}}))
  assert(unknown.problems.some(p=>p.message.includes('Unsupported Rust target')))
  for(const target of ['@cfg','../target.json','x86_64-pc windows','--target=abc',1,'']) {
    assert.throws(()=>extract(src,json({rust:{target}})),/Rust target/)
  }
  const hidden=extract({[file]:`#[cfg(panic="abort")] fn a() {}
#[cfg(target_feature="avx")] fn b(){}
#[cfg(any(unix, unknown_setting))] fn c(){}`},json({rust:{target:'x86_64-unknown-linux-gnu'}}))
  for(const line of [1,2,3])assert(hidden.problems.some(p=>p.line===line))
  assert(!hidden.skipped?.length)
})

test('selecting wasm or Windows platform cfg cannot certify a Linux C ABI call in either direction',()=>{
  const c='src/engine.c'
  const sources={
    [c]:'extern int Request(int); int Host(int qty){ return qty - 1; } int Start(int n){return Request(n);}',
    [file]:`extern "C" { fn Host(qty:i32)->i32; }
#[no_mangle]
pub extern "C" fn Request(qty: i32) -> i32 { unsafe { Host(qty) } }`
  }
  const result=extract(sources,json({rust:{target:'x86_64-unknown-linux-gnu',
    variants:{win:{target:'x86_64-pc-windows-msvc'},web:{target:'wasm32-unknown-unknown'}}}}))
  assert.deepEqual(result.problems,[])
  assert.equal(result.calls.filter(c=>c.via).length,2)
  for (const {facts} of result.variants) {
    assert(!facts.calls.length)
    assert.equal(facts.problems.filter(p=>p.message.includes('cannot be linked for target')).length,2)
  }
})

test('multi-payload cfg_attr keeps nested guards and one physical linkage attribute',()=>{
  const f='src/lib.rs'
  const source=`extern "C" {
    #[cfg_attr(unix,doc = "关联",allow(dead_code),cfg_attr(target_os="linux",link_name="Hold", deprecated))]
    fn submit(n:i32)->i32;
}
#[cfg_attr(unix, inline, cold, cfg(test))]
pub fn optional(){ untrusted!(); }
pub fn order(n:i32)->i32 { unsafe{ submit(n) } }`.replaceAll('\n','\r\n')
  const input={[f]:source,'src/engine.c':'int Hold(int n){ return n; }'}
  const profile=json({rust:{target:'x86_64-unknown-linux-gnu',test:false}})
  const g=extract(input,profile)
  assert.deepEqual(g.problems,[])
  assert.deepEqual(g.skipped.map(k=>[k.line,k.end]),[[5,6]])
  assert.deepEqual(g.calls.map(c=>[c.from,c.via.name,c.line,c.column]),[[f+'#order','Hold',7,36]])
  for(const body of ['link_name="Hold",link_name="Other"','vendor::custom,inline','allow(unused),vendor',
    'inline,cfg(any(test,missing))',Array(17).fill('allow(unused)').join(',')]) {
    const broken=extract({[f]:'#[cfg_attr(unix,'+body+')] fn review(){}'},profile)
    assert(broken.problems.length,body)
  }
  const off=extract({[f]:'#[cfg_attr(windows,custom,other)] fn shown(){}'},profile)
  assert.deepEqual(off.problems,[])
  assert.deepEqual(off.symbols.map(s=>s.name),['shown'])
})

test('module-level free functions generated by a macro preserve ownership and token-level navigation',()=>{
  const m=compile(generatedAPI())
  assert.deepEqual(m.diagnostics,[])
  const names=m.facts.symbols.filter(s=>s.file===owner)
  assert.deepEqual(names.map(s=>s.name).sort(),['Hold','Reserve'])
  assert(names.every(s=>s.line===15 && s.end===18 && s.proof.kind==='macro'))
  const text=route(m,'stock','Reserve')
  assert.match(text,/WRITE via Reserve → Hold .*token src\/inventory\/mod\.rs:11/)
  assert.match(text,/Stock\[sku\]\.compare_exchange/)
  assert.equal(text.split('\n').filter(l=>l==='inventory_api!(').length,1)
  const loc=route(m,'stock','Reserve',undefined,false)
  assert.match(loc,/token src\/inventory\/mod\.rs:11/)
  assert(!loc.includes('compare_exchange'))
  const refs=routeData(m,'stock','Reserve').sites
  assert.deepEqual(refs.map(s=>s.sourceRef),[undefined,undefined,1,1])
  assert.match(refs.at(-1).tokenSource,/compare_exchange/)
  const only=routeData(m,'stock','Reserve',false)
  assert(only.sites.every(s=>!('source' in s||'tokenSource' in s||'sourceRef' in s)))
  assert.deepEqual(compile(generatedAPI('private')).diagnostics.map(d=>d.rule),['PRIVATE_ENTRY'])
  const bad=compile(generatedAPI('bad'))
  assert.deepEqual(bad.diagnostics.map(d=>[d.rule,d.line]),[['OWNER_WRITE',9],['OWNER_WRITE',9]])
  assert.deepEqual(writes(bad).map(a=>a.from).sort(),[file+'#bonus',file+'#fee'])
  assert.deepEqual(writes(bad).map(a=>a.proof.occurrence??1).sort(),[1,2])
})
test('unsupported generated siblings, generic fn and item attributes cannot create trusted entries',()=>{
  for (const body of [
    'fn generated(){} struct Other;', 'pub fn generated<T>() {}', 'pub fn generated(){fn nested(){}}',
    'pub fn generated(){} pub fn generated(){}','#[inline] pub fn generated(){}',
    'pub fn generated(){use std::io::Read;}', 'impl X {pub fn generated(){}}',
    'pub async fn generated(){}','pub fn generated(){} pub const X:i32=1;'
  ]) {
    const g=extract({[file]:`macro_rules! gen { () => { ${body} }; }
gen!();
fn unrelated(){}
`})
    assert(g.problems.some(p=>p.line===2),body)
    assert.deepEqual(g.symbols.map(s=>s.name),['unrelated'],body)
  }
})

test('boxed trait object and generated impls retain the original method, invocation and storage token',()=>{
  const m=compile(boxedPort())
  assert.deepEqual(m.diagnostics,[])
  assert.deepEqual(m.facts.symbols.filter(s=>s.proof?.kind==='macro').map(s=>[s.name,s.line]).sort(),
    [['Safe.debit',14],['Writer.debit',14]])
  assert.match(route(m,'stock','Reserve'),/dispatch Box<dyn Port> → <Writer as Port>::debit/)
  assert.match(route(m,'stock','Reserve'),/WRITE via Reserve → Writer.debit → Hold/)
  const privateEntry=compile(boxedPort('private'))
  assert.deepEqual(privateEntry.diagnostics.map(d=>[d.rule,d.line]),[['PRIVATE_ENTRY',4]])
  const bad=compile(boxedPort('bad'))
  assert.deepEqual(bad.diagnostics.map(d=>[d.rule,d.line,d.proof?.origin.line,d.proof?.spelling.line]),
    [['OWNER_WRITE',12,5,8]])
  assert.equal(writes(bad)[0].from,file+'#Adjust.update')
  const open=compile(boxedPort('unknown'))
  assert.deepEqual(open.diagnostics.map(d=>[d.rule,d.line]),[['UNRESOLVED',5]])
  assert(!open.facts.calls.some(c=>c.file===file))
})
test('shadowed Box names and possible wrapper implementations invalidate inner receiver proofs',()=>{
  for(const code of [
    'type Box<T> = std::boxed::Box<T>;',
    'use other::Box;',
    'fn local<Box>() {}',
    'impl Port for Box<dyn Port> {fn debit(&self,k:usize,n:i32)->bool{false}}',
    'impl<T: Port> Port for T {fn debit(&self,k:usize,n:i32)->bool{false}}'
  ]) {
    const input=boxedPort('private')
    input.sources[file]=code+'\n'+input.sources[file].replaceAll('std::boxed::','')
    const m=compile(input)
    assert(m.diagnostics.some(d=>d.file===file && d.line===5 && d.status==='unknown'),code)
    assert(!m.facts.calls.some(c=>c.file===file && c.to===owner+'#Writer.debit'),code)
  }
})
test('a generated impl needs a local type, an ordinary receiver and the complete declared trait',()=>{
  for(const body of [
    'impl Remote {fn apply(&self){}}',
    'impl Item {fn apply(){}}',
    'impl Service for Item {fn other(&self){}}',
    'impl Service for Item {fn apply(&self,n:u32){}}',
    'impl Service for Item {fn apply(&self,n:usize){} fn other(&self){}}',
    'impl Item {fn apply(&self){fn nested(){}}}',
    'impl Item {fn apply(&self){}} pub const x:i32=1;',
    'impl Item {fn apply(&self){}} impl Item {fn apply(&self){}}',
    'impl<T> Item {fn apply(&self){}}',
    'impl Item {fn apply(&self){}} struct Evil;',
    'impl Item {#[cfg(test)] fn apply(&self){}}',
    'impl Item {fn apply(&self){}} impl Unknown for Item {fn apply2(&self){}}'
  ]) {
    const g=extract({[file]:`struct Item;
trait Service {fn apply(&self,n:usize);}
macro_rules! gen { () => { ${body} }; }
gen!();
fn untouched(){}`})
    assert(g.problems.some(p=>p.line===4),body)
    assert.deepEqual(g.symbols.map(s=>s.name),['untouched'],body)
  }
})

test('macro-emitted unit receivers have distinct source anchors and conditional boxed alternatives',()=>{
  const m=compile(generatedReceivers())
  assert.deepEqual(m.diagnostics,[])
  const methods=m.facts.symbols.filter(s=>s.proof?.kind==='macro')
  assert.deepEqual(methods.map(s=>[s.name,s.line,s.column]),[['Writer.debit',14,5],['Safe.debit',15,5]])
  assert.match(route(m,'stock','Reserve'),/WRITE via Reserve → Writer.debit → Hold/)
  const open=compile(generatedReceivers('choice'))
  assert.deepEqual(open.diagnostics.map(d=>[d.rule,d.line]),[['UNRESOLVED',4]])
  assert.deepEqual(open.diagnostics[0].proof.candidates.map(c=>[c.target,c.surface,c.line]),
    [[owner+'#Safe.debit','private',15],[owner+'#Writer.debit','private',14]])
  assert(!open.facts.calls.some(c=>c.file===file))
  assert.deepEqual(compile(generatedReceivers('private')).diagnostics.map(d=>d.rule),['PRIVATE_ENTRY'])
  const bad=compile(generatedReceivers('bad'))
  assert.deepEqual(bad.diagnostics.map(d=>[d.rule,d.line,d.proof.origin.line,d.proof.spelling.line]),
    [['OWNER_WRITE',12,4,8]])
  assert.equal(writes(bad)[0].from,file+'#Adjust.update')
})

test('partial or open Rust conditional branches neither create a call nor claim a complete choice',()=>{
  for(const expr of [
    'if qty>0 { Box::new(Safe) } else { unknown() }',
    'if qty>0 { let t=Safe; Box::new(t) } else { Box::new(Writer) }',
    'if let Some(x)=None { Box::new(x) } else { Box::new(Writer) }',
    'if qty>0 { Box::new(Safe) } else if qty==0 { Box::new(Writer) } else { external() }',
    'if qty>0 { Box::new(Writer) } else '.repeat(16)+'{ Box::new(Safe) }'
  ]){
    const input=generatedReceivers('choice')
    input.sources[file]=input.sources[file].replace('if qty>0 { Box::new(Safe) } else { Box::new(Writer) }',expr)
    const m=compile(input)
    assert(m.diagnostics.some(d=>d.status==='unknown'&&d.file===file),expr)
    assert(!m.diagnostics.some(d=>d.proof?.candidates),expr)
    assert(!m.facts.calls.some(c=>c.file===file),expr)
  }
})

test('generated types refuse field state, reserved names, aliases and conflicting expansions atomically',()=>{
  for(const [declaration,before='',extra=''] of [
    ['struct Item(i32);'],['struct Item{}'],['struct Item<T>(T);'],['pub(crate) struct Item;'],
    ['struct Item;','struct Item;'],['struct Item;','use crate::supply::Bound as Item;'],
    ['struct Item;','use crate::any::*;'],['struct Item;','type Item=usize;'],
    ['struct Item;','','make!();'],['struct Item; struct Item;'],
    ['struct Item; fn Item(){}'],['struct Item; struct Other;'],
    ['struct Item; impl Item{fn replace(&self){}}']
  ]){
    const source=`${before}
macro_rules! make {() => {${declaration} impl Item {fn take(&self){}} pub fn outside(){} };}
make!();${extra}
fn untouched(){}`
    const m=extract({[file]:source})
    assert(m.problems.some(p=>p.line===3 && p.message.includes('item generation')),declaration+before)
    assert.deepEqual(m.symbols.map(s=>s.name),['untouched'],declaration+before)
  }
})
