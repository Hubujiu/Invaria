// Runtime oracles for reviewed, fixed fixtures only. The gate never performs
// this work. No alternate project root, untrusted revision or code is accepted.
import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {goExecutable} from '../adapters/native.mjs'
import {compile} from '../model.mjs'
import {snapshot,json} from '../snapshot.mjs'
import {root} from './fixture.mjs'
import {fixture} from './boundary-cases.mjs'
import {project,reflective} from './reflective-cases.mjs'
import {macroCrate,generatedAPI,boxedPort,generatedReceivers} from './rust-crate.mjs'
import {callable,callableLanguages} from './callable-cases.mjs'
import {runProgram,compilerDriver} from './drivers.mjs'
import {cppVirtual,virtualKinds} from './native-cases.mjs'

const cases=[]
function lab(t,input) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-runtime-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}))
  const run=(program,args=[],env={})=>execFileSync(program,args,{
    cwd,encoding:'utf8',timeout:90000,env:{...process.env,...env}
  }).trim()
  function save(f,text) {
    const target=path.join(cwd,f)
    fs.mkdirSync(path.dirname(target),{recursive:true})
    fs.writeFileSync(target,text)
  }
  function check(id,sources,execute,expectedCount=1) {
    const m=compile({...input,sources})
    const write=id.startsWith('bad'),unknown=id.startsWith('unknown')
    if(write||id.startsWith('private'))assert.deepEqual(m.diagnostics.map(d=>d.rule),
      Array(expectedCount).fill(write?'OWNER_WRITE':'PRIVATE_ENTRY'))
    else if(unknown)assert(m.diagnostics.length&&m.diagnostics.every(d=>d.status==='unknown'),json(m.diagnostics))
    else assert.deepEqual(m.diagnostics,[])
    for(const [f,text] of Object.entries(sources))save(f,text)
    const observed=execute(m)
    cases.push({case:id,observed,site:m.diagnostics.map(d=>[d.variant??'default',d.rule,d.file,d.line,d.column])})
    console.log(id,observed)
  }
  return {run,save,check,cwd}
}

test('actual Rust trait object → expanded Rust macro → C++ vtable → linked C writes in both configurations',t=>{
  const {input,file,bad,unknown}=fixture('native')
  const {run,save,check}=lab(t,input)
  const client='src/orders/checkout.rs'
  const switched=input.sources[client].replace('#[link_name = "Reserve"]',
    '#[cfg_attr(not(feature="fast"), link_name="Reserve")] #[cfg_attr(feature="fast",link_name="Hold")]')
    .replace('$qty > 0 && unsafe','unsafe')
  for(const [name,edit] of [['good',{}],['bad',{[file]:bad}],['unknown',{[file]:unknown}],['private',{[client]:switched}]]) {
    check(name+'-native',{...input.sources,...edit},m=>{
      const obs=[]
      const calls=m.facts.calls
      assert(calls.some(c=>c.via?.name==='Reserve'&&c.proof.detail==='reserve!'))
      assert(calls.some(c=>c.proof?.detail==='Writer::apply'))
      assert(calls.some(c=>c.proof?.detail==='<Warehouse as Port>::submit'))
      for(const fast of [0,1]) {
        const view=fast?m.variants[0]:m
        const privateCall=!!fast&&name==='private'
        assert.equal(view.facts.calls.find(c=>c.proof?.detail==='reserve!').via.name,privateCall?'Hold':'Reserve')
        assert.equal(view.facts.calls.find(c=>c.proof?.detail==='reserve!').proof.origin.line,fast?12:7)
        assert.equal(view.facts.skipped.find(s=>s.reason==='rust-cfg').line,fast?6:11)
        const objects=[]
        for(const f of Object.keys(input.sources).filter(f=>/\.c(pp)?$/.test(f))) {
          const cpp=f.endsWith('.cpp'), out=path.parse(f).name+'.o'
          run(cpp?'c++':'cc',[cpp?'-std=c++17':'-std=c17','-DFAST='+fast,'-Wall','-Werror','-c',f,'-o',out])
          objects.push(out)
        }
        assert.match(run('nm',['-P','api.o']),/^Hold U/m)
        assert.match(run('nm',['-P','hold.o']),/^Stock U/m)
        const expected=privateCall?11:9-(name==='bad'&&fast?1:0)
        const indirect=name==='unknown'
        save('main.rs',`#![allow(non_snake_case)]
#[path="src/orders/checkout.rs"] mod orders;
extern "C" {
    fn Available(k:i32)->i32;
    static mut Stock:[i32;2];
    ${indirect?'fn ReadUsing(f:extern "C" fn(*mut i32)->i32)->i32;':''}
}
${indirect?'extern "C" fn clear(s:*mut i32)->i32 { unsafe{ *s=0; *s } }':''}
fn main() {
    assert_eq!(unsafe{Stock[0]},12);
    assert!(orders::Checkout(0,3));
    assert_eq!(unsafe{Stock[0]},9);
    ${privateCall?'assert!(orders::Checkout(0,-2));':`assert!(!orders::Checkout(0,-1));
    assert!(!orders::Checkout(0,10));
    assert!(!orders::Checkout(2,1));`}
    assert_eq!(unsafe{Available(0)},${expected});
    assert_eq!(unsafe{Stock[0]},${expected});
    ${indirect?'assert_eq!(unsafe{ReadUsing(clear)},0); assert_eq!(unsafe{Stock[0]},0);':''}
    println!("FAST=${fast} left={}",unsafe{Stock[0]});
}`)
        run('rustc',['--edition=2021',...(fast?['--cfg','feature="fast"']:[]),
          'main.rs','-o','order','-C','link-args='+objects.join(' ')+' -lstdc++'])
        const output=run('./order')
        assert.equal(output,'FAST='+fast+' left='+(indirect?0:expected))
        obs.push(output)
      }
      return obs
    })
  }
})

test('rustc executes a repeated nested export from two different modules in the same crate',t=>{
  for(const id of ['good','bad','bad-inner','bad-vector','bad-block','bad-group','good-group','good-text','unknown']){
    const input=macroCrate(id)
    const {run,save,check}=lab(t,input)
    check(id+'-rust-exports',input.sources,()=>{
      save('main.rs',`fn main() {
    assert!(shop::orders::Checkout(0,3));
    println!("{}", shop::ledger::Stock[0].load(std::sync::atomic::Ordering::SeqCst));
}
`)
      run('rustc',['--edition=2021','--crate-type=rlib','--crate-name=shop','-A','nonstandard_style','-A','unused_macros',
        'src/lib.rs','-o','libshop.rlib'])
      run('rustc',['--edition=2021','--extern','shop=libshop.rlib','main.rs','-o','order'])
      const left=Number(run('./order'))
      assert.equal(left,id.startsWith('good')?9:7)
      return {left}
    },2)
  }
})

test('Rust module macros create the inspected API, including private calls and repeated generated functions',t=>{
  for(const id of ['good','private','bad']) {
    const input=generatedAPI(id)
    const {run,save,check}=lab(t,input)
    check(id+'-generated-api',input.sources,m=>{
      assert(m.facts.calls.some(c=>c.from.endsWith('#Reserve')&&c.to.endsWith('#Hold')&&c.proof?.kind==='macro'))
      save('src/main.rs',`#![allow(non_snake_case,non_upper_case_globals,dead_code)]
mod inventory; mod orders; mod catalog; mod ledger;
fn main(){
    assert!(orders::Checkout(0,3));
    assert_eq!(orders::Checkout(0,-2),${id==='private'});
    println!("{}",catalog::Available(0));
}`)
      run('rustc',['--edition=2021','--target=x86_64-unknown-linux-gnu','src/main.rs','-o','order'])
      const left=Number(run('./order'))
      assert.equal(left,{good:9,private:11,bad:7}[id])
      return {left}
    },id==='bad'?2:1)
  }
})

for(const generated of [false,true])test('rustc dispatches a boxed trait object to '+(generated?'generated receivers':'macro-generated impls'),t=>{
  for(const id of ['good','private','bad',generated?'choice':'unknown']) {
    const input=generated?generatedReceivers(id):boxedPort(id)
    const {run,save,check}=lab(t,input)
    const kind=id==='choice'?'unknown':id
    check(kind+(generated?'-rust-receivers':'-rust-box'),input.sources,m=>{
      assert(m.facts.calls.some(c=>c.from.endsWith('#Writer.debit') && c.proof?.detail==='ports! → debit!'))
      if(id==='choice')assert.deepEqual(m.diagnostics[0].proof.candidates.map(c=>c.line),[15,14])
      assert.equal(m.facts.calls.some(c=>c.from.endsWith('#Checkout') &&
        c.proof?.detail==='Box<dyn Port> → <Writer as Port>::debit'),id==='private')
      save('src/main.rs',`#![allow(non_snake_case,non_upper_case_globals,dead_code)]
mod inventory; mod orders; mod catalog; mod ledger;
fn main(){
    assert_eq!(catalog::Available(0),12);
    assert!(orders::Checkout(0,3));
    print!("{} ",catalog::Available(0));
    assert_eq!(orders::Checkout(0,-2),${kind==='private'||kind==='unknown'});
    println!("{}",catalog::Available(0));
}`)
      run('rustc',['--edition=2021','-D','warnings','src/main.rs','-o','order'])
      const actual=run('./order')
      assert.equal(actual,{good:'9 9',private:'9 11',bad:'8 8',unknown:'9 11'}[kind])
      const [afterPositive,afterNegative]=actual.split(' ').map(Number)
      return {afterPositive,afterNegative}
    })
  }
})

test('C designators select the real handler despite reversed source order and macro slot names',t=>{
  const input=snapshot(path.join(examples,'c'))
  const {run,save,check}=lab(t,input)
  const file='src/orders/checkout.c'
  for(const id of ['good','private','unknown']){
    const body=`#include "../inventory/api.h"
struct Worker { int code; int (*fn)(int,int); };
enum { READ, WRITE };
#define SLOT(K) [K]
static int normal(int sku,int qty){ return Reserve(sku,qty); }
static const struct Worker table[2]={
    SLOT(WRITE)={.fn=${id==='good'?'Reserve':'Hold'},.code=1},
    SLOT(READ)={.code=0,.fn=normal}
};
int Checkout(int sku,int qty,int slot){ return table[${id==='unknown'?'slot':'WRITE'}].fn(sku,qty); }
`
    check(id+'-c-designators',{...input.sources,[file]:body},m=>{
      const edges=m.facts.calls.filter(c=>c.from===file+'#Checkout')
      if(id==='unknown'){
        assert.equal(edges.length,0)
        const options=m.diagnostics.find(d=>d.proof?.candidates).proof.candidates
        assert.deepEqual(options.map(c=>c.name).sort(),['Hold','normal'])
        assert.equal(options.find(c=>c.name==='Hold').surface,'private')
      } else {
        assert.equal(edges[0].proof.detail,'table[1].fn')
        assert.equal(edges[0].to,'src/inventory/api.c#'+(id==='good'?'Reserve':'Hold'))
      }
      save('test.c',`#include <stdio.h>
#include "src/ledger/data.h"
int Checkout(int,int,int);
int main(void) {
    for(int slot=0;slot<2;slot++) {
        Stock[0]=12;
        if(!Checkout(0,3,slot))return 1;
        Checkout(0,-2,slot);
        printf("%d\\n",Stock[0]);
    }
}`)
      run('cc',['-std=c17','-Wall','-Werror','test.c',file,'src/inventory/api.c','src/ledger/data.c','-o','order'])
      const observed=run('./order').split('\n').map(Number)
      assert.deepEqual(observed,{good:[9,9],private:[11,11],unknown:[9,11]}[id])
      return {readSlot:observed[0],writeSlot:observed[1]}
    })
  }
})

const java=process.env.INVARIA_JAVA||'java'
function javaLab(t,input) {
  const env=lab(t,input)
  const {save}=env
  save('Compile.java',compilerDriver)
  return env
}
test('JVM dispatches a reflected call, a reflected field write and a runtime-selected non-public architectural entry',t=>{
  const {input,file,bad,unknown}=fixture('dispatch')
  const {run,save,check}=javaLab(t,input)
  for(const [name,body] of [['good',input.sources[file]],['bad',bad],['unknown',unknown]]) {
    check(name+'-java',{...input.sources,[file]:body},m=>{
      assert(m.facts.calls.some(c=>c.proof?.detail==='inventory.Writer.debit'))
      const expected=name==='bad'?0:9
      save('Check.java',`class Check {
  public static void main(String[] args) throws Exception {
    assert ledger.Data.Stock.get("tea")==12;
    boolean ok=orders.Checkout.submit("tea",3${name==='unknown'?',args[0]':''});
    assert ok==${name!=='bad'};
    int remaining=ledger.Data.Stock.getOrDefault("tea",0);
    assert remaining==${expected};
    ${name==='unknown'?`boolean bypass=orders.Checkout.submit("tea",-2,args[0]);
    assert bypass=="Hold".equals(args[0]);
    assert ledger.Data.Stock.get("tea")==("Hold".equals(args[0])?11:9);`:''}
    System.out.println(ledger.Data.Stock.getOrDefault("tea",0));
  }
}`)
      run(java,['Compile.java','-proc:none','-encoding','UTF-8','-d','classes','-sourcepath','src','Check.java',...Object.keys(input.sources)])
      const out=run(java,['-ea','-cp','classes','Check','Hold'])
      if(name==='unknown') {
        const normal=run(java,['-ea','-cp','classes','Check','Reserve'])
        assert.deepEqual([normal,out],['9','11'])
        assert.deepEqual(m.diagnostics[0].proof.candidates.map(c=>c.name),['inventory.Api.Hold','inventory.Api.Reserve'])
        return {afterPositive:9,afterNegative:{Reserve:+normal,Hold:+out}}
      }
      assert.equal(out,String(expected))
      return {left:+out}
    })
  }
})

const examples=path.join(root,'examples/polyglot')
test('CPython executes ordinary method dispatch, exact getattr, and unresolved runtime selection',t=>{
  const input=snapshot(path.join(examples,'python'))
  const {run,save,check}=lab(t,input)
  const file='src/orders/checkout.py',api='src/inventory/api.py'
  const owner=`class Writer:
    def debit(self,sku,qty):
        return Hold(sku,qty)

`+input.sources[api].replace('return qty > 0 and Hold(sku, qty)','w=Writer()\n    return qty > 0 and getattr(w,"debit")(sku,qty)')
  for(const [id,effect] of [
    ['good',''],['bad','    getattr(Stock,"clear")()\n'],['unknown','    getattr(Stock,action)()\n'],
    ['good-alias','    lookup=getattr\n    lookup(Stock,"get")(sku)\n'],
    ['bad-alias','    lookup=getattr\n    lookup(Stock,"clear")()\n'],
    ['unknown-loader','    load=__import__\n    load("ledger.data",fromlist=["Stock"]).Stock.clear()\n']
  ]) {
    const good=id.startsWith('good')
    const body=`${id==='unknown-loader'?'':'from ledger.data import Stock'}
import inventory.api as api

def Checkout(sku,qty,action):
${effect}    return getattr(api, "Res" + "erve")(sku,qty)
`
    check(id+'-python',{...input.sources,[file]:body,[api]:owner},m=>{
      assert(m.entities[0].paths[0])
      save('run.py',`import sys,os
sys.path.insert(0,os.path.abspath('src'))
from orders.checkout import Checkout
from ledger.data import Stock
assert Stock['tea']==12
ok=Checkout('tea',3,'clear')
assert ok==${good?'True':'False'}
print(Stock.get('tea',0))
`)
      const out=run(process.env.INVARIA_PYTHON||'python3',['-ISB','run.py'])
      assert.equal(out,good?'9':'0')
      return {left:+out}
    })
  }
})

test('Node executes a concrete TypeScript interface method and exact or runtime Map reflection',t=>{
  const input=snapshot(path.join(examples,'typescript'))
  const {run,save,check}=lab(t,input)
  const api='src/inventory/api.ts',file='src/orders/checkout.ts'
  const owner=`interface Port { debit(sku:string,n:number):boolean }
class Writer implements Port {
  debit(sku:string,n:number){return Hold(sku,n)}
}
`+input.sources[api].replace('return qty > 0 && Hold(sku, qty)',`const p:Port = new Writer()
  return qty > 0 && Reflect.apply(p.debit,p,[sku,qty])`)
  for(const [id,effect] of [['good',''],['bad','Reflect.apply(Map.prototype.clear,Stock,[])'],['unknown','Reflect.get(Stock,action).call(Stock)']]) {
    const body=`import {Stock} from '../ledger/data.ts'
import * as api from '../inventory/api.ts'

export function Checkout(sku:string,qty:number,action:string) {
  ${effect}
  return Reflect.get(api,'Reserve')(sku,qty)
}
`
    check(id+'-typescript',{...input.sources,[file]:body,[api]:owner},m=>{
      assert(m.entities[0].paths[0])
      save('main.mjs',`import {Checkout} from './src/orders/checkout.ts'
import {Stock} from './src/ledger/data.ts'
import assert from 'node:assert/strict'
assert.equal(Stock.get('tea'),12)
assert.equal(Checkout('tea',3,'clear'),${id==='good'})
console.log(Stock.get('tea')??0)
`)
      const out=run(process.execPath,['main.mjs'])
      assert.equal(out,id==='good'?'9':'0')
      return {left:+out}
    })
  }
})
test('Go SDK invokes the interface and the selected method or map effect through reflect.Value',t=>{
  const input=snapshot(path.join(examples,'go'))
  const {run,save,check,cwd}=lab(t,input)
  const api='src/inventory/api.go',file='src/orders/checkout.go'
  const owner=input.sources[api].replace('return qty > 0 && Hold(sku, qty)',`var p Port = Writer{}
  return qty>0 && p.Debit(sku,qty)`)+`
type Port interface{Debit(string,int)bool}
type Writer struct{}
func (Writer) Debit(sku string,n int)bool{return Hold(sku,n)}
`
  for(const [id,effect] of [
    ['good',''],['good-alias',''],['bad','reflect.ValueOf(ledger.Stock).Clear()'],
    ['bad-alias','v:=reflect.ValueOf(ledger.Stock); key:=reflect.ValueOf(sku); v.SetMapIndex(key,reflect.ValueOf(0))'],
    ['bad-delete','v:=reflect.ValueOf(ledger.Stock);v.SetMapIndex(reflect.ValueOf(sku),reflect.Value{})'],
    ['unknown','v:=reflect.ValueOf(ledger.Stock); if v.Len()>0 {v.Clear()}'],
    ['unknown-key','v:=reflect.ValueOf(ledger.Stock);v.SetMapIndex(reflect.ValueOf(42),reflect.ValueOf(0))']
  ]) {
    const good=id.startsWith('good'), mismatch=id==='unknown-key'
    const invoke=id==='good-alias'?`f:=reflect.ValueOf(inventory.Reserve)
  args:=[]reflect.Value{reflect.ValueOf(sku),reflect.ValueOf(qty)}
  return f.Call(args)[0].Bool()`:
      'return reflect.ValueOf(inventory.Reserve).Call([]reflect.Value{reflect.ValueOf(sku),reflect.ValueOf(qty)})[0].Bool()'
    const body=`package orders
import ("inventory"; "reflect"${good?'':'; "ledger"'})
func Checkout(sku string,qty int)bool{
  ${effect}
  ${invoke}
}
`
    check(id+'-go',{...input.sources,[file]:body,[api]:owner},m=>{
      assert(m.entities[0].paths[0])
      save('driver.go',`package main
import ("ledger"; "orders"; "fmt")
func main(){
 if ledger.Stock["tea"]!=12 {panic("initial quantity")}
 ${mismatch?'defer func(){if recover()!=nil {fmt.Print("panic ",ledger.Stock["tea"])}}()':''}
 if orders.Checkout("tea",3)!=${good} {panic("unexpected order result")}
 fmt.Print(ledger.Stock["tea"])
}
`)
      const out=run(goExecutable(),['run','driver.go'],{GOPATH:cwd,GOPROXY:'off',GO111MODULE:'off',CGO_ENABLED:'0',
        GOENV:'off',GOWORK:'off',GOTOOLCHAIN:'local',GOTELEMETRY:'off'})
      assert.equal(out,mismatch?'panic 12':good?'9':'0')
      return mismatch?{incompatibleKey:true,left:12}:{left:+out}
    })
  }
})
for(const language of reflective)test(language+' reflective API vs private helper on a negative quantity',t=>{
  for(const action of ['Reserve','Hold']) {
    const {input}=project(language,action)
    const {run,save,check}=lab(t,input)
    const good=action==='Reserve'
    check((good?'good':'private')+'-'+language,input.sources,()=>{
      let actual
      if(language==='csharp') {
        save('Check.cs',`using Shop;
class Check {
  static void Main() {
    System.Console.WriteLine(Orders.Checkout(0,3));
    System.Console.WriteLine(Orders.Checkout(0,-2));
    System.Console.WriteLine(Catalog.Available(0));
  }
}`)
        run('mcs',['-out:demo.exe',...Object.keys(input.sources),'Check.cs'])
        actual=run('mono',['demo.exe'])
      } else if(language==='php') {
        save('check.php',`<?php
namespace Shop;
require 'src/orders/Checkout.php';
require 'src/catalog/Catalog.php';
var_export(Checkout(0,3));echo "\\n";
var_export(Checkout(0,-2));echo "\\n";
echo Available(0);
`)
        actual=run('php',['-n','check.php'])
      } else {
        save('check.rb',`require_relative 'src/orders/checkout'
require_relative 'src/catalog/catalog'
puts Orders.Checkout(0,3), Orders.Checkout(0,-2), Catalog.Available(0)
`)
        actual=run('ruby',['--disable-gems','check.rb'])
      }
      assert.equal(actual.toLowerCase(),good?'true\nfalse\n9':'true\ntrue\n11')
      return {action,negativeAccepted:!good,left:good?9:11}
    })
  }
})
test('JVM constructor injection, Object.getClass and prepacked reflection agree with the gate',t=>{
  const input=snapshot(path.join(root,'examples/polyglot/java'))
  const {run,save,check}=javaLab(t,input)
  const client='src/orders/Checkout.java'
  for(const [label,method] of [['good','Reserve'],['private','Hold'],['unknown','Hold']]) {
    const sources={...input.sources,[client]:`package orders;
import inventory.Api;
public final class Checkout {
    interface Port { boolean invoke(String sku,int n) throws Exception; }
    static final class Forward implements Port {
        public boolean invoke(String sku,int n) throws Exception {
            Object target=new Api();
            Class<?>[] sig={String.class,int.class};
            var method=target.getClass().getMethod("${method}",sig);
            Object[] args={sku,n};
            ${label==='unknown'?'args[1]=n+1;':''}
            return (boolean)method.invoke(null,args);
        }
    }
    private final Port service;
    private Checkout(Port p) { this.service=p; }
    private boolean place(String sku,int n) throws Exception { return service.invoke(sku,n); }
    public static boolean submit(String sku,int n) throws Exception {
        return new Checkout(new Forward()).place(sku,n);
    }
}
`}
    check(label+'-java-injection',sources,m=>{
      assert(m.facts.calls.some(c=>c.to===client+'#invoke' && c.line===17 && c.proof?.kind==='dispatch'))
      assert.equal(m.facts.calls.some(c=>c.file===client && c.line===12 &&
        c.proof?.detail==='inventory.Api.'+method),label!=='unknown')
      save('Check.java',`class Check {
    public static void main(String[] args) throws Exception {
        assert orders.Checkout.submit("tea",3);
        System.out.print(ledger.Data.Stock.get("tea")+" ");
        assert orders.Checkout.submit("tea",-2)==${label!=='good'};
        System.out.println(ledger.Data.Stock.get("tea"));
    }
}`)
      run(java,['Compile.java','-proc:none','-encoding','UTF-8','-d','classes','-sourcepath','src','Check.java',...Object.keys(sources)])
      const actual=run(java,['-ea','-cp','classes','Check'])
      assert.equal(actual,{good:'9 9',private:'9 11',unknown:'8 9'}[label])
      const [afterPositive,afterNegative]=actual.split(' ').map(Number)
      return {method,afterPositive,afterNegative}
    })
  }
})
test('typed JVM handles use the actual descriptor across a private interface dispatcher',t=>{
  const input=snapshot(path.join(root,'examples/polyglot/java'))
  const {run,save,check}=javaLab(t,input)
  const client='src/orders/Checkout.java'
  for(const [label,method,result] of [['good','Reserve','boolean'],['private','Hold','boolean'],['unknown','Reserve','Boolean']]){
    const sources={...input.sources,[client]:`package orders;
import inventory.Api;
import java.lang.invoke.*;
public final class Checkout {
    interface Port { boolean apply(String key,int n) throws Throwable; }
    private static final class Request implements Port {
        public boolean apply(String key,int n) throws Throwable {
            var type=MethodType.methodType(boolean.class,String.class,int.class);
            var handle=MethodHandles.publicLookup().findStatic(Api.class,"${method}",type);
            return (${result})handle.invokeExact(key,n);
        }
    }
    private static boolean send(Port service,String key,int n) throws Throwable {
        return service.apply(key,n);
    }
    public static boolean submit(String key,int n) throws Throwable {
        return send(new Request(),key,n);
    }
}
`}
    check(label+'-method-handle',sources,m=>{
      assert(m.facts.calls.some(c=>c.to===client+'#apply' && c.proof?.kind==='dispatch'))
      assert.equal(m.facts.calls.some(c=>c.proof?.kind==='reflection' &&
        c.proof?.detail==='inventory.Api.'+method && c.proof?.origin.line===9),label!=='unknown')
      save('Check.java',`class Check {
    public static void main(String[] args) throws Throwable {
        try {
            assert orders.Checkout.submit("tea",3);
            assert orders.Checkout.submit("tea",-2)==${label==='private'};
            System.out.print("ran ");
        } catch(java.lang.invoke.WrongMethodTypeException e) {
            System.out.print("mismatch ");
        }
        System.out.println(ledger.Data.Stock.get("tea"));
    }
}`)
      run(java,['Compile.java','-proc:none','-encoding','UTF-8','-d','classes','-sourcepath','src','Check.java',...Object.keys(sources)])
      const actual=run(java,['-ea','-cp','classes','Check'])
      assert.equal(actual,{good:'ran 9',private:'ran 11',unknown:'mismatch 12'}[label])
      return {entry:method,cast:result,outcome:actual}
    })
  }
})
// Compile exactly the functions analyzed in the static tests. The executable
// harness is deliberately separate from the source snapshot supplied to L2.
const callbackMain={
  kotlin:`import orders.Checkout
import catalog.Available
fun main() { println(Checkout(0,3)); println(Checkout(0,-2)); println(Available(0)) }`,
  scala:`import shop._
object Check extends App {
  println(Orders.Checkout(0,3)); println(Orders.Checkout(0,-2)); println(Catalog.Available(0))
}`,
  swift:'print(Checkout(0,3)); print(Checkout(0,-2)); print(Available(0))',
  dart:`import 'orders/checkout.dart';
import 'catalog/catalog.dart';
void main() { print(Checkout(0,3)); print(Checkout(0,-2)); print(Available(0)); }`,
  lua:`local order=require("orders.checkout")
local catalog=require("catalog.available")
print(order.Checkout("tea",3)); print(order.Checkout("tea",-2)); print(catalog.Available("tea"))`
}
for(const lang of callableLanguages)test(lang+' indirect call, private target and real two-way selection',t=>{
  for(const [label,choice] of [['good','Reserve'],['private','Hold'],['unknown','choice']]){
    const {input,file}=callable(lang,choice)
    const {cwd,check}=lab(t,input)
    check(label+'-callback-'+lang,input.sources,m=>{
      const good=choice==='Reserve'
      const calls=m.facts.calls.filter(c=>c.file===file)
      if(choice==='choice'){
        assert.equal(calls.length,0)
        assert.deepEqual(m.diagnostics[0].proof.candidates.map(c=>c.surface).sort(),['entry','private'])
      }else assert(calls.some(c=>c.to.endsWith('#'+choice)&&c.proof.kind==='dispatch'))
      const out=runProgram(path.join(cwd,'src'),lang,callbackMain[lang])
      assert.equal(out,good?'true\nfalse\n9':'true\ntrue\n11')
      return {choice,negativeAccepted:!good,left:good?9:11}
    })
  }
})
test('Lua exports are shared, even when the caller holds a separate require binding',t=>{
  const {input,file}=callable('lua','Reserve')
  const {cwd,check}=lab(t,input)
  const patch='src/catalog/patch.lua'
  input.sources[patch]='local api = require("inventory.api")\napi.Reserve = api.Hold\n'
  check('unknown-shared-table-lua',input.sources,m=>{
    assert(!m.facts.calls.some(c=>c.file===file))
    assert(m.diagnostics.some(d=>d.file===patch&&d.message.includes('modified Lua module')))
    const actual=runProgram(path.join(cwd,'src'),'lua','require("catalog.patch")\n'+callbackMain.lua)
    assert.equal(actual,'true\ntrue\n11')
    return {replaced:'Reserve',negativeAccepted:true,left:11}
  })
})
for(const lang of ['typescript','go'])test(lang+' factory choices match direct and reflected execution',t=>{
  const input=snapshot(path.join(examples,lang))
  const {run,save,check,cwd}=lab(t,input)
  const ts=lang==='typescript'
  const api='src/inventory/api.'+(ts?'ts':'go')
  for(const reflection of [false,true])for(const split of [false,true]){
    const via=reflection?'reflection':'dispatch'
    const id=(split?'unknown':'good')+'-'+lang+'-factory-'+via
    const invoke=ts
      ?'const p:Port=choose(qty>0)\n  return '+(reflection?'Reflect.apply(p.debit,p,[sku,qty])':'p.debit(sku,qty)')
      :'p:=choose(qty>0)\n  return '+(reflection?
        'reflect.ValueOf(p).MethodByName("Debit").Call([]reflect.Value{reflect.ValueOf(sku),reflect.ValueOf(qty)})[0].Bool()':
        'p.Debit(sku,qty)')
    const owner=input.sources[api].replace('return qty > 0 && Hold(sku, qty)',invoke)
    const source={...input.sources,[api]:owner}
    if(ts){
      source[api]+=`
interface Port {debit(sku:string,n:number):boolean}
class Guard {
  debit(sku:string,n:number){return n>0&&Hold(sku,n)}
}
class Alternative extends Guard {
  ${split?'debit(sku:string,n:number){return Hold(sku,n)}':''}
}
function choose(ok:boolean):Port{return ok?new Guard():new Alternative()}
`
    }else{
      if(reflection)source[api]=owner.replace('import "ledger"','import ("ledger";"reflect")')
      source['src/inventory/dispatch.go']=`package inventory
type Port interface{Debit(string,int)bool}
type Guard struct{}
func (Guard) Debit(sku string,n int)bool{return n>0&&Hold(sku,n)}
type Alternative struct{Guard}
${split?'func (Alternative) Debit(sku string,n int)bool{return Hold(sku,n)}':''}
func choose(ok bool)Port{
  if ok{return Guard{}}
  return Alternative{}
}
`
    }
    check(id,source,m=>{
      const actual=m.facts.calls.filter(c=>c.from===api+'#Reserve'&&c.proof?.kind===via)
      assert.equal(actual.length,split?0:1)
      assert.equal(!!m.entities[0].paths[0],!split)
      const candidates=m.diagnostics.find(d=>d.proof?.kind===via)?.proof.candidates??[]
      assert.equal(candidates.length,split?2:0)
      let out
      if(ts){
        save('main.mjs',`import {Checkout} from './src/orders/checkout.ts'
import {Stock} from './src/ledger/data.ts'
console.log(Checkout('tea',3),Stock.get('tea'),Checkout('tea',-2),Stock.get('tea'))`)
        out=run(process.execPath,['main.mjs'])
      }else{
        save('driver.go',`package main
import ("fmt";"orders";"ledger")
func main() {
  ok:=orders.Checkout("tea",3)
  first:=ledger.Stock["tea"]
  accepted:=orders.Checkout("tea",-2)
  fmt.Print(ok," ",first," ",accepted," ",ledger.Stock["tea"])
}`)
        out=run(goExecutable(),['run','driver.go'],{GOPATH:cwd,GOPROXY:'off',GO111MODULE:'off',CGO_ENABLED:'0',
          GOENV:'off',GOWORK:'off',GOTOOLCHAIN:'local',GOTELEMETRY:'off'})
      }
      assert.equal(out,split?'true 9 true 11':'true 9 false 9')
      return {method:via,afterPositive:9,negativeAccepted:split,afterNegative:split?11:9,candidates:candidates.map(c=>c.name)}
    })
  }
})
test('TypeScript erased function types allow an injected caller to substitute the private entry',t=>{
  const input=snapshot(path.join(examples,'typescript'))
  const {run,save,check}=lab(t,input)
  const file='src/orders/checkout.ts'
  for(const [kind,invoke] of [
    ['good','const local=Reserve;return local(sku,qty)'],
    ['unknown','return injected(sku,qty)'],
    ['unknown-reflect','return Reflect.apply(injected,null,[sku,qty])']
  ]){
    const body=`import {Reserve} from '../inventory/api.ts'
export function Checkout(sku:string,qty:number,injected:typeof Reserve){
  ${invoke}
}`
    check(kind+'-typescript-signature',{...input.sources,[file]:body},m=>{
      assert.equal(m.facts.calls.some(c=>c.file===file),kind==='good')
      save('main.mjs',`import {Checkout} from './src/orders/checkout.ts'
import {Reserve,Hold} from './src/inventory/api.ts'
import {Stock} from './src/ledger/data.ts'
import assert from 'node:assert/strict'
for(const callback of [Reserve,Hold]){
  Stock.set('tea',12)
  assert(Checkout('tea',3,callback))
  assert.equal(Stock.get('tea'),9)
  Checkout('tea',-2,callback)
  console.log(Stock.get('tea'))
}`)
      const [publicValue,privateValue]=run(process.execPath,['main.mjs']).split('\n').map(Number)
      assert.deepEqual([publicValue,privateValue],[9,kind==='good'?9:11])
      return {publicValue,privateValue}
    })
  }
})
test('C++ dispatch through variadic token pasting preserves base references and slices base values',t=>{
  const input=snapshot(path.join(examples,'cpp'))
  for(const kind of [...virtualKinds,'guarded','unguarded']) {
    const flag=kind==='guarded'?1:kind==='unguarded'?0:undefined
    const configured=flag!==undefined
    const profile=configured?{analysis:json({clang:{defines:{GUARD:flag}}})}:{}
    const {run,save,check}=lab(t,{...input,...profile})
    const split=['split','pointers'].includes(kind), privateCall=kind==='sliced'||flag===0
    const id=(split?'unknown':privateCall?'private':'good')+'-cpp-'+kind
    const src={...input.sources,...cppVirtual(configured?'configured':kind)}
    check(id,src,m=>{
      const edges=m.facts.calls.filter(c=>c.from==='src/orders/checkout.cpp#Checkout')
      assert.equal(edges.length,split?0:1)
      const site=split?m.diagnostics[0]:edges[0]
      assert.equal(site.proof.detail,'CHECK')
      assert.equal(site.proof.origin.line,7)
      assert.equal(site.proof.spelling.line,6)
      const candidates=site.proof.candidates??[]
      if(split) {
        assert.deepEqual(candidates.map(c=>c.name),['Port::debit','Guard::debit'])
        assert.equal(candidates[0].surface,'private')
      }else{
        assert.equal(site.to,privateCall?'src/inventory/port.hpp#debit':'src/orders/checkout.cpp#debit')
      }
      save('driver.cpp',`#include "src/ledger/data.hpp"
#include <cstdio>
bool Checkout(int,int);
int main(){
    if(!Checkout(0,3))return 1;
    const int first=ledger::Stock[0];
    bool accepted=Checkout(0,-2);
    std::printf("%d %d %d",first,accepted,ledger::Stock[0]);
}`)
      run('c++',['-std=c++17','-Wall','-Werror','-O2',...(configured?['-DGUARD='+flag]:[]),
        ...Object.keys(src).filter(f=>f.endsWith('.cpp')),
        'driver.cpp','-o','program'])
      const [afterPositive,accepted,afterNegative]=run('./program').split(' ').map(Number)
      assert.deepEqual([afterPositive,accepted,afterNegative],split||privateCall?[9,1,11]:[9,0,9])
      return {afterPositive,negativeAccepted:!!accepted,afterNegative,candidates:candidates.map(c=>c.name)}
    })
  }
})

after(()=>{
  if(process.execArgv.some(arg=>/^--test-(?:name|skip)-pattern/.test(arg)))return
  assert.equal(cases.length,92,'Incomplete language runtime evidence')
  const out=path.join(root,'output/boundary')
  fs.mkdirSync(out,{recursive:true})
  fs.writeFileSync(path.join(out,'language-runtime.json'),json({node:process.version,cases}))
})
