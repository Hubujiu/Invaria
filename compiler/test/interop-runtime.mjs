// Independent, executable check for the reviewed Rust → C++ → C fixture.
// Never run this on a candidate tree. The actual gate only reads Git blobs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { root } from './fixture.mjs'
import { extract } from '../facts.mjs'
import { snapshot } from '../snapshot.mjs'
import { variations } from './variations.mjs'
import { goExecutable } from '../adapters/native.mjs'

test('actual object-file references match both C ABI edges; linked checkout preserves stock', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),'invaria-abi-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true}))
  const sample = path.join(root,'examples/polyglot/interop')
  const graph = extract(snapshot(sample).sources)
  assert.deepEqual(graph.problems, [])
  fs.cpSync(path.join(sample,'src'),path.join(cwd,'src'),{recursive:true})
  const run = (bin,...args) => execFileSync(bin,args,{cwd,encoding:'utf8',timeout:30000})
  for (const f of ['ledger/data','catalog/available','inventory/hold'])
    run('cc','-std=c17','-Wall','-Werror','-c','src/'+f+'.c','-o',f.split('/')[1]+'.o')
  run('c++','-std=c++17','-Wall','-Werror','-c','src/inventory/api.cpp','-o','api.o')
  run('rustc','--edition=2021','--crate-type=lib','--emit=obj','-A','non_snake_case',
      'src/orders/checkout.rs','-o','checkout.o')
  const symbols = new Map()
  for (const f of ['checkout','api','hold','data']) {
    const names = run('nm','-P', f+'.o').trim().split('\n').map(line=>line.split(' ').slice(0,2))
    symbols.set(f,new Map(names))
  }
  const object = file => symbols.get(path.parse(file).name)
  for (const edge of graph.calls) {
    const src = object(edge.file), dst = object(edge.to.split('#')[0])
    assert.equal(edge.via.signature,'i32(i32,i32)')
    assert.equal(src.get(edge.via.name),'U')
    assert.equal(dst.get(edge.via.name),'T')
    console.log(edge.file, '→', edge.via.name, '→', edge.to, 'nm U/T')
  }
  assert.deepEqual(graph.calls.map(x=>x.via.name),['Hold','Reserve'])
  assert.equal(symbols.get('hold').get('Stock'),'U')
  assert.equal(symbols.get('data').get('Stock'),'D')
  fs.writeFileSync(path.join(cwd,'main.rs'), [
    '#![allow(non_snake_case)]',
    '#[path="src/orders/checkout.rs"] mod orders;',
    'extern "C" {fn Available(sku:i32)->i32;}',
    'fn balance()->i32{ unsafe { Available(0) } }',
    'fn main(){ use orders::Checkout;',
    ' assert_eq!(balance(),12); assert!(Checkout(0,3)); assert_eq!(balance(),9);',
    ' assert!(!Checkout(0,0)); assert!(!Checkout(0,10)); assert!(!Checkout(2,1));',
    ' assert_eq!(balance(),9); println!("12 -> 9; 3 refused; balance 9"); }'
  ].join('\n'))
  run('rustc','--edition=2021','main.rs','-o','checkout','-C','link-args=api.o hold.o available.o data.o')
  const result = run('./checkout').trim()
  console.log(result)
  assert.equal(result,'12 -> 9; 3 refused; balance 9')
  const file = 'src/orders/checkout.rs'
  const change = variations('interop',snapshot(sample).sources[file])
  for (const scenario of ['direct','uncertain']) {
    const body = change[scenario]
    fs.writeFileSync(path.join(cwd,file),body)
    const facts = extract({...snapshot(sample).sources,[file]:body})
    const edge = facts.accesses.find(a=>a.file===file)
    assert.deepEqual(edge.via,{abi:'C',name:'Stock',signature:'[i32;2]'})
    assert.equal(edge.kind,scenario==='direct'?'write':'unknown')
    const driver = [
      '#![allow(non_snake_case)]',
      '#[path="src/orders/checkout.rs"] mod orders;',
      'extern "C" {fn Available(sku:i32)->i32;}',
      'fn main(){unsafe {assert_eq!(Available(0),12);',
      scenario==='direct' ? 'assert!(!orders::Checkout(0,3));assert_eq!(Available(0),0);' :
          'assert!(orders::Checkout(0,3));assert_eq!(Available(0),9);',
      '}}'
    ]
    fs.writeFileSync(path.join(cwd,'main.rs'),driver.join('\n'))
    run('rustc','--edition=2021','main.rs','-o','checkout','-C','link-args=api.o hold.o available.o data.o')
    run('./checkout')
    console.log('verified foreign static',scenario,edge.via,edge.line,edge.column)
  }
})

function nativeLibrary(t,project) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(),'invaria-shared-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true}))
  const sample = path.join(root,'examples/polyglot',project)
  fs.cpSync(path.join(sample,'src'),path.join(cwd,'src'),{recursive:true})
  const run = (bin,...args) => execFileSync(bin,args,{cwd,encoding:'utf8',timeout:30000})
  for (const f of ['ledger/data','catalog/available','inventory/hold'])
    run('cc','-std=c17','-fPIC','-Wall','-Werror','-c','src/'+f+'.c','-o',f.split('/')[1]+'.o')
  run('c++','-std=c++17','-fPIC','-Wall','-Werror','-c','src/inventory/api.cpp','-o','api.o')
  run('rustc','--edition=2021','--crate-type=lib','--emit=obj','-C','panic=abort',
    '-C','relocation-model=pic','src/inventory/mod.rs','-o','entry.o')
  run('c++','-shared','-Wl,-z,defs','entry.o','api.o','hold.o','available.o','data.o','-o','libwarehouse.so')
  const symbols = new Map(run('nm','-D','-P','libwarehouse.so').trim().split('\n').map(line=>line.split(' ').slice(0,2)))
  const sources = snapshot(sample).sources
  return {cwd,run,sources,symbols}
}

test('Go cgo ABI requests match exported symbols, direct mutation and a private path change the actual balance',t=>{
  const {cwd,sources,symbols}=nativeLibrary(t,'cgo')
  const file='src/orders/checkout.go'
  const good=extract(sources)
  assert.deepEqual(good.problems,[])
  assert.deepEqual(good.calls.map(c=>c.via.name),['Hold','Validate','Reserve'])
  for(const c of good.calls) assert.equal(symbols.get(c.via.name),'T')
  assert.equal(symbols.get('Stock'),'D')
  fs.writeFileSync(path.join(cwd,'driver.go'),`package main
// extern int Available(int sku);
import "C"
import "./src/orders"
import "fmt"
func main() {
    if C.Available(0)!=12 { panic("invalid initial balance") }
    ok:=orders.Checkout(0,3)
    after:=C.Available(0)
    negative:=orders.Checkout(0,-2)
    fmt.Println(ok,after,negative,C.Available(0))
}
`)
  const env={...process.env,GOTOOLCHAIN:'local',GO111MODULE:'off',CGO_ENABLED:'1',GOENV:'off',
    GOWORK:'off',GOPROXY:'off',GOSUMDB:'off',CGO_LDFLAGS:'-L'+cwd+' -lwarehouse',
    LD_LIBRARY_PATH:cwd+':'+(process.env.LD_LIBRARY_PATH||'')}
  const versions={good:sources[file],...variations('cgo',sources[file])}
  for(const [name,expected] of [['good','true 9 false 9'],['direct','false 0 false 0'],
    ['uncertain','true 9 false 9'],['privateCall','true 9 true 11']]) {
    fs.writeFileSync(path.join(cwd,file),versions[name])
    const result=execFileSync(goExecutable(),['run','driver.go'],{cwd,env,encoding:'utf8',timeout:120000}).trim()
    assert.equal(result,expected)
    console.log('cgo',name,'accepted, stock, negative accepted, final stock:',result)
  }
})

test('Python and C# load the same Rust → C++ → C library and reproduce exact gate findings', t => {
  const {cwd,run,sources,symbols}=nativeLibrary(t,'hybrid')
  const file = 'src/orders/checkout.py'
  const good = extract(sources)
  assert.deepEqual(good.problems,[])
  assert.deepEqual(good.calls.map(c=>c.via.name),['Hold','Validate','Reserve','Reserve'])
  for (const edge of good.calls) {
    assert.equal(symbols.get(edge.via.name),'T')
    console.log(edge.file,'→',edge.via.name,'→',edge.to,'nm -D T')
  }
  assert.equal(symbols.get('Stock'),'D')
  const { direct, uncertain, privateCall } = variations('bridge',sources[file])
  for (const [name, body] of Object.entries({good:sources[file],direct,uncertain,privateCall})) {
    fs.writeFileSync(path.join(cwd,file),body)
    // Isolated interpreter and a fresh loaded library on each invocation.
    const driver = [
      'import ctypes as ct, sys', 'sys.path.insert(0,"src")', 'from orders.checkout import Checkout',
      'lib = ct.CDLL("./libwarehouse.so")', 'stock = (ct.c_int32*2).in_dll(lib,"Stock")',
      'assert list(stock)==[12,0]',
      name === 'direct' ? 'assert not Checkout(0,3) and stock[0]==0' : 'assert Checkout(0,3) and stock[0]==9',
      // The non-public C helper skips quantity validation, unlike the public entry.
      name === 'privateCall' ? 'assert Checkout(0,-2) and stock[0]==11' :
        name === 'direct' ? 'assert stock[0]==0' : 'assert not Checkout(0,0) and not Checkout(0,10) and not Checkout(2,1) and stock[0]==9',
      'print(stock[0])'
    ]
    const result = run(process.env.INVARIA_PYTHON||'python3','-I','-B','-S','-c',driver.join('\n'))
    console.log('real library',name,'12 →',result.trim())
  }
  const terminal = 'src/orders/terminal.cs'
  fs.writeFileSync(path.join(cwd,'Driver.cs'),`using System;
using System.Runtime.InteropServices;
class Driver {
    [DllImport("libwarehouse.so", CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
    private static extern int Available(int sku);
    static int Main(string[] args) {
        bool bypass = args[0] == "private";
        if (Available(0) != 12 || !Terminal.Place(0, 3) || Available(0) != 9) return 1;
        if (Terminal.Place(0, 10) || Terminal.Place(0, -2) != bypass) return 2;
        Console.WriteLine(Available(0));
        return 0;
    }
}`)
  for (const scenario of ['good','private']) {
    const body = scenario==='good' ? sources[terminal] : sources[terminal].replace('"Reserve"','"Hold"')
    fs.writeFileSync(path.join(cwd,terminal),body)
    run('mcs','-warnaserror','-out:terminal.exe',terminal,'Driver.cs')
    const balance = execFileSync('mono',['terminal.exe',scenario],{cwd,encoding:'utf8',timeout:30000,
      env:{...process.env,LD_LIBRARY_PATH:cwd+':'+(process.env.LD_LIBRARY_PATH||'')}}).trim()
    assert.equal(balance,scenario==='good'?'9':'11')
    console.log('P/Invoke',scenario,'12 → 9 →',balance)
  }
})
