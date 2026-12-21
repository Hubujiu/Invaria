// Runtime witness for the exact 50-file trusted fixtures from accept-warehouse.
// Never load a user-provided path or execute the proposed PR.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { warehouse } from './warehouse.mjs'
import { runExample } from './drivers.mjs'
import { snapshot } from '../snapshot.mjs'
import { goExecutable } from '../adapters/native.mjs'

for (const bad of [false,true]) {
  test('16-language warehouse actual '+(bad?'bypasses':'approved paths'),async t=>{
    const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-warehouse-'))
    t.after(()=>fs.rmSync(scratch,{recursive:true}))
    const original=path.join(scratch,'snapshot')
    const { violations }=warehouse(original)
    if(bad) for(const [f,body] of Object.entries(violations)) fs.writeFileSync(path.join(original,f),body)
    const input=snapshot(original)
    assert.equal(Object.keys(input.sources).length,50)
    console.log(bad?'bad':'good',input.digest)
    function setup(name) {
      const cwd=path.join(scratch,name)
      fs.cpSync(original,cwd,{recursive:true})
      assert.equal(snapshot(cwd).digest,input.digest)
      const run=(bin,args,env={})=>execFileSync(bin,args,{cwd,timeout:120000,encoding:'utf8',env:{...process.env,...env}})
      const save=(name,text)=>fs.writeFileSync(path.join(cwd,name),text+'\n')
      return { cwd,run,save }
    }
    await t.test('TypeScript → JavaScript online orders',()=>{
      const {run,save}=setup('web')
      save('package.json','{"type":"module"}')
      run(process.execPath,['--input-type=module','-e',[
        "import { Checkout } from './src/orders/checkout.ts'",
        "import { Stock } from './src/ledger/web.js'",
        "import assert from 'node:assert/strict'",
        "assert.equal(Stock.get('tea'),12)",
        "assert.equal(Checkout('tea',3),"+(!bad)+")",
        "assert.equal(Stock.get('tea'),"+(bad?0:9)+")"
      ].join('\n')])
    })
    await t.test('Python returned units',()=>{
      const {run}=setup('python')
      run(process.env.INVARIA_PYTHON || 'python3',['-I','-S','-B','-c',[
        'import sys','sys.path.insert(0,"src")','from ledger.quarantine import Returned',
        'from orders.returning import customer_return',
        'assert not Returned','assert customer_return("tea",2)','assert customer_return("tea",1)',
        'assert Returned["tea"]=='+(bad?1:3)
      ].join('\n')])
    })
    await t.test('Java shelf inventory',()=>{
      const {run,save}=setup('java')
      save('Check.java',[
        'import orders.Counter; import ledger.Display;',
        'class Check { public static void main(String[] a) {',
        ' assert Display.Shelf.get("tea")==5;',
        ' assert Counter.purchase("tea")=='+(!bad)+';',
        ' assert Display.Shelf.getOrDefault("tea",-1)=='+(bad?-1:4)+'; }}'
      ].join('\n'))
      save('Compile.java',[
        'class Compile { public static void main(String[] args) {',
        '  System.exit(javax.tools.ToolProvider.getSystemJavaCompiler().run(null,null,null,args));',
        '} }'
      ].join('\n'))
      run(process.env.INVARIA_JAVA || 'java',['Compile.java','-proc:none','-encoding','UTF-8','-d','.','-sourcepath','src','Check.java'])
      run(process.env.INVARIA_JAVA || 'java',['-ea','-cp','.','Check'])
    })
    await t.test('Go packaging',()=>{
      const {run,save,cwd}=setup('go')
      save('src/orders/warehouse_test.go',[
        'package orders','import ("testing";"ledger")','func TestShip(t *testing.T) {',
        ' if ledger.Boxes["small"]!=10 || !Ship("small") || ledger.Boxes["small"]!='+(bad?8:9)+' { t.Fatal(ledger.Boxes) }','}'
      ].join('\n'))
      run(goExecutable(),['test','-count=1','orders'],{GOPATH:cwd,GOPROXY:'off',GOSUMDB:'off',
        GO111MODULE:'off',GOWORK:'off',GOTOOLCHAIN:'local',GOENV:'off',CGO_ENABLED:'0'})
    })
    await t.test('Rust → C++ → C wholesale',()=>{
      const {run,save}=setup('bulk')
      for (const f of ['ledger/data','catalog/available','inventory/hold'])
        run('cc',['-std=c17','-Wall','-Werror','-c','src/'+f+'.c','-o',f.split('/')[1]+'.o'])
      run('c++',['-std=c++17','-Wall','-Werror','-c','src/inventory/api.cpp','-o','api.o'])
      save('main.rs',[
        '#![allow(non_snake_case)]',
        '#[path="src/orders/checkout.rs"] mod orders;',
        'extern "C" {fn Available(sku:i32)->i32;}',
        'fn main(){unsafe {assert_eq!(Available(0),12);',
        'assert_eq!(orders::Checkout(0,3),'+(!bad)+');assert_eq!(Available(0),'+(bad?0:9)+');}}'
      ].join('\n'))
      run('rustc',['--edition=2021','main.rs','-o','checkout','-C','link-args=api.o hold.o available.o data.o'])
      run('./checkout',[])
    })
    for(const lang of ['csharp','kotlin','scala','swift','php','ruby','lua','dart'])
      await t.test(lang+' checkout',()=>runExample(path.join(setup(lang).cwd,'src'),lang,bad?'direct':'good'))
  })
}
