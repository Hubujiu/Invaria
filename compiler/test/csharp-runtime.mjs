// This driver accepts no project paths or program input. Only the reviewed
// C# fixtures are ever compiled, and never by the analyzer or the offline eval.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {json,hash} from '../snapshot.mjs'
import {csharpFixture,verifyExecution} from './csharp-cases.mjs'

export function csharpRuntime(){
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-csharp-'))
  try{
    const {sources,probes}=csharpFixture()
    for(const [file,body] of Object.entries(sources)){
      const target=path.join(cwd,file)
      fs.mkdirSync(path.dirname(target),{recursive:true})
      fs.writeFileSync(target,body)
    }
    fs.writeFileSync(path.join(cwd,'Check.cs'),`using System;
using System.Reflection;
using Shop;
class Check {
  delegate bool Probe(int sku,int qty,bool safe,string name,MethodInfo m,Func<int,int,bool> fn);
  static void Test(string id, Probe probe) {
    Console.Write(id);
    foreach(bool safe in new[]{true,false}) {
      Ledger.Stock[0]=12;
      var name=safe?"Reserve":"Hold";
      var info=typeof(Inventory).GetMethod(name);
      Func<int,int,bool> fn=safe?(Func<int,int,bool>)Inventory.Reserve:Inventory.Hold;
      foreach(int qty in new[]{3,-2}) {
        string result;
        try { result=probe(0,qty,safe,name,info,fn)?"accepted":"rejected"; }
        catch(Exception e) { result=e.GetType().Name; }
        Console.Write(" "+result+" "+Ledger.Stock[0]);
      }
    }
    Console.WriteLine();
  }
  public static void Main() {
${probes.map(({id})=>`    Test("${id}",Orders.${id});`).join('\n')}
  }
}
`)
    const {PATH,MONO_CFG_DIR,LD_LIBRARY_PATH}=process.env
    const run=(cmd,args)=>execFileSync(cmd,args,{cwd,encoding:'utf8',timeout:30000,
      env:{HOME:cwd,PATH,MONO_CFG_DIR,LD_LIBRARY_PATH,LANG:'C.UTF-8'}})
    const compiler=run('mcs',['--version']).trim()
    const engine=run('mono',['--version']).split('\n')[0]
    run('mcs',['-out:check.exe','Check.cs',...Object.keys(sources)])
    const rows=run('mono',['check.exe']).trim().split(/\r?\n/)
    assert.equal(rows.length,probes.length)
    const records=rows.map((row,i)=>{
      const [id,...items]=row.split(' ')
      assert.equal(id,probes[i].id)
      assert.equal(items.length,8,id)
      const values=items.map((s,i)=>i%2?Number(s):s)
      return {id,runtime:values.slice(0,4),alternate:values.slice(4)}
    })
    const data={compiler,engine,sourceSHA256:hash(json(sources)),driverSHA256:hash(fs.readFileSync(new URL(import.meta.url))),records}
    verifyExecution(data)
    return data
  }finally{fs.rmSync(cwd,{recursive:true,force:true})}
}
if(import.meta.main){
  const [mode,...rest]=process.argv.slice(2)
  assert(!rest.length && (!mode || mode==='--check'),'Use --check or no arguments')
  const data=csharpRuntime()
  if(mode){
    const previous=JSON.parse(fs.readFileSync(new URL('../eval/csharp-runtime.json',import.meta.url)))
    for(const key of ['sourceSHA256','driverSHA256','records'])assert.deepEqual(data[key],previous[key],key)
    console.log('PASS',data.records.length,'C# probes,',data.records.length*4,'invocations,',data.compiler)
  }else process.stdout.write(json(data))
}
