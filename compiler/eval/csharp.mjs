// Static replay only. Neither Mono nor a C# project is loaded in the gate.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {compile} from '../model.mjs'
import {json,strictJSON} from '../snapshot.mjs'
import {verdict} from '../verdict.mjs'
import {api,client,csharpFixture,verifyExecution} from '../test/csharp-cases.mjs'

export function csharp(record,gate=verdict){
  const name='./csharp-runtime.json'
  const data=strictJSON(readFileSync(new URL(name,import.meta.url),'utf8'),name)
  verifyExecution(data)
  const {sources,policy,probes}=csharpFixture()
  const model=compile({sources,policy})
  assert.equal(gate(model).exit,1)
  assert.equal(model.entities[0].paths.filter(Boolean).length,1)
  const at=r=>r.line+':'+r.column
  const assigned=new Set()
  for(const [i,{id,start,end,expect}] of probes.entries()){
    const here=r=>r.file===client && r.line>=start && r.line<=end
    const calls=model.facts.calls.filter(here)
    const issues=model.diagnostics.filter(here)
    for(const d of issues){
      assert(!assigned.has(d.id),id+' overlaps another probe')
      assigned.add(d.id)
      assert.equal(d.status,d.rule==='UNRESOLVED'?'unknown':'violation',id)
    }
    const terminal=calls[0]??issues.find(d=>d.line===end-1 && d.proof)
    assert.equal(terminal?.line,end-1,id)
    const {kind,detail,origin,candidates}=terminal.proof
    assert(['reflection','dispatch'].includes(kind),id)
    if(origin)assert(here(origin) && origin.line<=terminal.line,id)
    if(expect==='guard' || expect==='writer'){
      const target=api+(expect==='guard'?'#Reserve':'#Hold')
      assert.deepEqual(calls.map(c=>[c.from,c.to]),[[client+'#'+id,target]],id)
      assert.deepEqual(issues.map(d=>[d.rule,at(d)]),expect==='guard'?[]:[['PRIVATE_ENTRY',at(terminal)]],id)
    }else{
      assert.deepEqual(calls,[],id)
      assert(issues.length && issues.every(d=>d.rule==='UNRESOLVED'),id)
    }
    if(expect==='mixed'){
      assert.deepEqual(candidates.map(c=>[c.target,c.surface]),[[api+'#Reserve','entry'],[api+'#Hold','private']],id)
    }else assert(!issues.some(d=>d.proof?.candidates),id)
    const {runtime,alternate}=data.records[i]
    record('probe-csharp/'+id,{
      file:client,start,end,sourceSHA256:data.sourceSHA256,kind,detail,
      sites:calls.map(c=>c.to+'@'+at(c)),gate:issues.map(d=>d.rule+'@'+at(d)),
      ...(origin&&{lookup:at(origin)}),
      ...(candidates&&{candidates:candidates.map(c=>c.target+'@'+at(c)+':'+c.surface)}),
      runtime,alternate
    })
  }
  assert.equal(assigned.size,model.diagnostics.length,'Unattributed C# diagnostic')
}

if(import.meta.main){
  const cases={}
  csharp((key,result)=>{cases[key.slice('probe-csharp/'.length)]=result})
  process.stdout.write(json(cases))
}
