// Trusted fixtures only. Match each build's resolved references to object
// symbols and run the Rust client against the compiled C and C++ objects.
import os from 'node:os'
import {root} from './fixture.mjs'
import {privateReference} from './policy-builds.mjs'
import {fixture} from './boundary-cases.mjs'
import {hash,json} from '../snapshot.mjs'
import {compile} from '../model.mjs'
import {verdict} from '../verdict.mjs'
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'

const [bad,allowed]=privateReference()
const hold='src/inventory/hold.c',table='src/catalog/table.c'
const clean={...bad,sources:{...bad.sources,[table]:bad.sources[table].replace('{Inspect}','{Quote}')}}
const onlyLedger={from:['inventory'],only:['ledger']}
const noCatalog={from:['inventory'],deny:['catalog']}
const limits={dependencies:{onlyLedger,noCatalog},layers:[['orders'],['catalog'],['inventory'],['ledger']],acyclic:true}
const cycle={...allowed,policy:json({...JSON.parse(allowed.policy),...limits}),sources:{...allowed.sources,
 [hold]:allowed.sources[hold].replace('int Inspect(',`int Available(int);
#if FAST
int Inspect(int sku, int qty) { return qty > 0 ? Available(sku) : 0; }
#else
int Inspect(`).replace('int Quote(','#endif\nint Quote(')}}
const f=fixture('native')
const entityRule=JSON.parse(f.input.policy)
entityRule.entities.returns={binding:'ledger#Returns',owner:'inventory',public:['Refund']}
const ledgerH='src/ledger/data.h',ledgerC='src/ledger/data.c'
const scoped={...f.input,policy:json(entityRule),sources:{...f.input.sources,
 [ledgerH]:f.input.sources[ledgerH]+'extern int Returns[2];\n',
 [ledgerC]:f.input.sources[ledgerC]+'int Returns[2] = {0,0};\n',
 [hold]:f.input.sources[hold]+'int Refund(int sku,int qty) { Returns[sku] += qty; return 1; }\n'}}
const wrongScope={...scoped,sources:{...scoped.sources,[hold]:scoped.sources[hold].replace('    return 1;',`#if FAST
    Returns[sku] += qty;
#endif
    return 1;`)}}
const privateWriter={...bad,sources:{...bad.sources,[table]:'int Hold(int,int);\n'+bad.sources[table].replace('{Inspect}','{Hold}')}}
const suite={clean,bad,allowed,privateWriter,cycle,scoped,wrongScope,nonOwner:{...f.input,sources:{...f.input.sources,[f.file]:f.bad}}}


const run=(cwd,bin,args=[])=>execFileSync(bin,args,{cwd,encoding:'utf-8',timeout:60000,env:{...process.env,LC_ALL:'C'}}).trim()
const rows=[]
const expected={
 clean:[],bad:['PRIVATE_ENTRY'],allowed:[],privateWriter:['PRIVATE_ENTRY','UNCERTAIN'],
 cycle:['CYCLE','DEPENDENCY','DEPENDENCY','LAYER'],scoped:[],wrongScope:['ENTRY_SCOPE'],nonOwner:['OWNER_WRITE']
}
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-ownership-'))
try {
  for(const [id,input] of Object.entries(suite)){
    const {sources}=input
    const m=compile(input)
    const withTable=!!sources[table],withReturns=!!JSON.parse(input.policy).entities.returns
    const controller=`#![allow(non_snake_case)]
#[path="src/orders/checkout.rs"] mod orders;
${withTable?'#[repr(C)] struct Entry { lookup: unsafe extern "C" fn(i32,i32)->i32 }':''}
extern "C" {
    fn Available(sku:i32)->i32;
    static Stock:[i32;2];
    ${withReturns?'static Returns:[i32;2];':''}
    ${withTable?'fn Catalog()->*const Entry;':''}
}
fn main(){
    let before=unsafe{Stock[0]};
    assert_eq!(before,12);
    assert!(orders::Checkout(0,3));
    let left=unsafe{Stock[0]};
    assert_eq!(left,9);
    let available=unsafe{Available(0)};
    let selected=${withTable?'unsafe{((*Catalog()).lookup)(0,2)}':'-1'};
    let returns=${withReturns?'unsafe{Returns[0]}':'-1'};
    println!("{} {} {} {} {} {}",before,left,available,selected,returns,unsafe{Stock[0]});
}`
    for(const [fast,v] of [m,...m.variants].entries()){
      const cwd=path.join(tmp,id+'-'+v.variant)
      fs.mkdirSync(cwd,{recursive:true})
      for(const [file,body] of Object.entries({...sources,'main.rs':controller})){
        fs.mkdirSync(path.dirname(path.join(cwd,file)),{recursive:true})
        fs.writeFileSync(path.join(cwd,file),body)
      }
      const objects=[]
      for(const file of Object.keys(sources).filter(f=>/\.c(pp)?$/.test(f)).sort()){
        const cpp=file.endsWith('.cpp'),obj=path.parse(file).name+'.o'
        run(cwd,cpp?'c++':'cc',[cpp?'-std=c++17':'-std=c17','-Wall','-Werror','-DFAST='+fast,'-c',file,'-o',obj])
        objects.push(obj)
      }
      const callback=withTable?run(cwd,'nm',['-P','-u','table.o']).match(/^(Inspect|Hold|Quote) U/m)?.[1]:null
      const expectedCallback=withTable?(fast&&id!=='clean'?id==='privateWriter'?'Hold':'Inspect':'Quote'):null
      assert.equal(callback,expectedCallback)
      const holdRef=run(cwd,'nm',['-P','-u','hold.o'])
      assert.equal(/^Available U/m.test(holdRef),id==='cycle'&&!!fast)
      assert.match(run(cwd,'nm',['-P','-u','api.o']),/^Hold U/m)
      assert.match(holdRef,/^Stock U/m)
      if(withTable){
          const ref=v.facts.references.find(r=>r.file===table)
          assert.equal(ref.to,'src/inventory/hold.c#'+callback)
          assert.equal(v.facts.calls.filter(c=>c.file===table).length,0)
      }
      run(cwd,'rustc',['--edition=2021',...(fast?['--cfg','feature="fast"']:[]),'main.rs','-o','order','-C','link-args='+objects.join(' ')+' -lstdc++'])
      const observed=run(cwd,'./order').split(' ').map(Number)
      const rem=fast&&id==='nonOwner'?8:9
      assert.deepEqual(observed,[12,9,rem,withTable?callback==='Inspect'?9:1:-1,withReturns?id==='wrongScope'&&fast?3:0:-1,callback==='Hold'?7:rem])
      const diagnostics=m.diagnostics.filter(d=>d.variant===v.variant).map(d=>[d.rule,d.file,d.line,d.column,d.dependency?.rule??''])
      assert.deepEqual(diagnostics.map(d=>d[0]).sort(),fast?expected[id]:[])
      if(id==='cycle'&&fast)assert.deepEqual(diagnostics.map(d=>d[4]).filter(Boolean).sort(),['noCatalog','onlyLedger'])
      const row={id,variant:v.variant,callback,holdRef,observed,diagnostics,sourceSHA256:hash(json(sources)),controllerSHA256:hash(controller)}
      rows.push(row)
      console.log(id,v.variant,observed,diagnostics.map(d=>d[0]))
    }
    assert.equal(verdict(m).exit,expected[id].length?1:0)
  }
} finally { fs.rmSync(tmp,{recursive:true,force:true}) }
const report={samples:rows.length,
 compilers:['rustc','cc','c++'].map(b=>run(process.cwd(),b,['--version']).split('\n')[0]),
 observed:['initial','after checkout','after Available','table lookup','Returns[0]','final Stock[0]'],unused:-1,rows}
fs.mkdirSync(path.join(root,'output'),{recursive:true})
fs.writeFileSync(path.join(root,'output/native-l1-runtime.json'),json(report))
console.log('PASS',rows.length,'compiled binaries')
