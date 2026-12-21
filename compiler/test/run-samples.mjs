// These tests execute only the checked-in, trusted examples. The gate and its
// adapters never import or execute files from a repository being checked.
import test from 'node:test'
import { goExecutable } from '../adapters/native.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { root } from './fixture.mjs'

function setup(t,lang) {
  const sample = path.join(root,'examples/polyglot',lang,'src')
  const cwd = fs.mkdtempSync(path.join(tmpdir(),'invaria-samples-'))
  t.after(()=>fs.rmSync(cwd,{recursive:true}))
  fs.cpSync(sample,path.join(cwd,'src'),{recursive:true})
  const save = (file,body) => fs.writeFileSync(path.join(cwd,file),body.join('\n')+'\n')
  function run(bin,args,env={}) {
    const p=spawnSync(bin,args,{cwd,encoding:'utf8',timeout:120000,env:{ ...process.env,...env }})
    if (p.error) throw p.error
    assert.equal(p.status,0,p.stdout+p.stderr)
  }
  return { run,save,cwd }
}

for(const [lang,ext] of [['typescript','ts'],['javascript','js']]) {
  test(lang+' sample accepts a valid order, refuses invalid quantities, keeps the remaining balance', async ()=>{
    const dir='../../examples/polyglot/'+lang+'/src/'
    const { Checkout }=await import(dir+'orders/checkout.'+ext)
    const { Available }=await import(dir+'catalog/availability.'+ext)
    assert.equal(Available('tea'),12)
    assert(Checkout('tea',3))
    assert(!Checkout('tea',0))
    assert(!Checkout('tea',10))
    assert.equal(Available('tea'),9)
  })
}
test('Python sample accepts a valid order, refuses invalid quantities, keeps the remaining balance', t=>{
  const { run }=setup(t,'python')
  run(process.env.INVARIA_PYTHON||'python3',['-I','-S','-B','-X','utf8','-c',[
    'import sys','sys.path.insert(0,"src")','from catalog.availability import Available','from orders.checkout import Checkout',
    'assert Available("tea")==12','assert Checkout("tea",3)','assert not Checkout("tea",0)',
    'assert not Checkout("tea",10)','assert Available("tea")==9'
  ].join('\n')])
})
test('Java sample accepts a valid order, refuses invalid quantities, keeps the remaining balance', t=>{
  const { run,save }=setup(t,'java')
  const java=process.env.INVARIA_JAVA||'java'
  save('Compile.java',[
    'class Compile { public static void main(String[] args) {',
    '  System.exit(javax.tools.ToolProvider.getSystemJavaCompiler().run(null,null,null,args));',
    '} }'
  ])
  save('Check.java',[
    'import static catalog.Availability.Available;', 'import static orders.Checkout.submit;',
    'class Check { public static void main(String[] args) {', '  assert Available("tea") == 12;',
    '  assert submit("tea", 3);', '  assert !submit("tea", 0);', '  assert !submit("tea", 10);',
    '  assert Available("tea") == 9;', '} }'
  ])
  run(java,['Compile.java','-proc:none','-encoding','UTF-8','-d','.','-sourcepath','src','Check.java'])
  run(java,['-ea','-cp','.','Check'])
})
test('Go sample accepts a valid order, refuses invalid quantities, keeps the remaining balance', t=>{
  const { run,save,cwd }=setup(t,'go')
  save('src/orders/checkout_test.go',[
    'package orders','import ("testing"; "catalog")','func TestSample(t *testing.T) {',
    ' if catalog.Available("tea") != 12 || !Checkout("tea",3) || Checkout("tea",0) ||',
    ' Checkout("tea",10) || catalog.Available("tea") != 9 { t.Fatal("incorrect stock") }','}'
  ])
  run(goExecutable(),['test','-count=1','orders'],{GOPATH:cwd,GOPROXY:'off',GO111MODULE:'off',
    GOWORK:'off',GOTOOLCHAIN:'local',GOENV:'off',CGO_ENABLED:'0'})
})
