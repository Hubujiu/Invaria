// Trusted C++ fixture runner, invoked separately from analysis and CI's
// merge-tree checks. This command never accepts a project path or PR revision.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { root } from './fixture.mjs'
import manifest from '../eval/manifest.json' with {type:'json'}
import { lifetimes, lifetimeSource } from '../eval/lifetimes.mjs'
import { hash, json, snapshot } from '../snapshot.mjs'

const driver=`#include "src/ledger/data.hpp"
#include <cstdio>
#include <initializer_list>
bool Checkout(int,int);
int main() {
    std::printf("%d", ledger::Stock[0]);
    for(int qty: {3, -2}) {
        const bool result=Checkout(0,qty);
        std::printf(" %d %d",result,ledger::Stock[0]);
    }
}
`
const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-cpp-lifetime-'))
const command=(file,args,dir=cwd)=>execFileSync(file,args,{cwd:dir,encoding:'utf8',timeout:30000,
  env:{HOME:dir,PATH:process.env.PATH,LANG:'C.UTF-8'}}).trim()
try {
  const summary={compiler:command('c++',['--version']).split('\n')[0],records:[]}
  const observations=new Map()
  const expected=manifest.languageProbes.native
  const cases=Object.keys(expected)
  lifetimes((id,o)=>observations.set(id,o))
  assert.deepEqual([...observations.keys()],cases.map(id=>'native/'+id))
  for(const id of cases) {
    const {input,flag}=lifetimeSource(id)
    const dir=path.join(cwd,id)
    const data={...input.sources,'invaria.json':input.policy,'driver.cpp':driver}
    if(input.analysis)data['invaria.analysis.json']=input.analysis
    for(const [file,text] of Object.entries(data)){
      const destination=path.join(dir,file)
      fs.mkdirSync(path.dirname(destination),{recursive:true})
      fs.writeFileSync(destination,text)
    }
    const copy=snapshot(dir)
    assert.deepEqual(copy.sources,input.sources)
    assert.equal(copy.policy,input.policy)
    assert.equal(copy.analysis,input.analysis)
    const args=['-std=c++17','-O2','-Wall','-Werror',...(flag===undefined?[]:['-DBYPASS='+flag]),
      ...Object.keys(input.sources).filter(file=>file.endsWith('.cpp')),'driver.cpp','-o','run']
    command('c++',args,dir)
    const measured=command('./run',[],dir).split(' ').map(Number)
    const {runtime,...observation}=observations.get('native/'+id)
    assert.deepEqual(measured,runtime,id+' balance or return value drift')
    assert.deepEqual({...observation,runtime:measured},expected[id],id+' static or runtime drift')
    const {exit,fail,unknown,trace,proof}=observation
    assert.equal(exit,fail.length||unknown.length?1:0,id)
    assert.deepEqual(fail.map(v=>v.split('@')[0]),fail.length?['PRIVATE_ENTRY']:[],id)
    assert.deepEqual(unknown.map(v=>v.split('@')[0]),unknown.length?['UNRESOLVED']:[],id)
    if(unknown.length||id==='contextOff')assert.deepEqual(trace,[],id)
    else assert.equal(trace.at(-1)[0],'write',id)
    if(!exit)assert.deepEqual(measured,id==='contextOff'?[12,0,12,0,12]:[12,1,9,0,9],id)
    else assert(measured[4]===11||measured[4]===16,id+' fixture did not bypass validation')
    summary.records.push({id,sourceSHA256:hash(json(input.sources)),...(flag!==undefined&&{flag}),
      measured,exit,fail,unknown,trace,proof})
    console.log(id,measured.join(' '),[...fail,...unknown].join(' ')||'clear')
  }
  const out=path.join(root,'output','native-lifetime')
  fs.mkdirSync(out,{recursive:true})
  fs.writeFileSync(path.join(out,'runtime.json'),json(summary))
  console.log('PASS',cases.length,'C++ lifecycle programs and static witnesses')
} finally { fs.rmSync(cwd,{recursive:true,force:true}) }
