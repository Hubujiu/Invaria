// Offline test-only oracle. There is no parameter accepting a project, a
// revision or a Go file. Only the reviewed fixture enters the Go compiler.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {goExecutable} from '../adapters/native.mjs'
import {snapshot,hash,json} from '../snapshot.mjs'
import {compile} from '../model.mjs'
import {verdict} from '../verdict.mjs'
import {api,client,goMethodFixture} from './go-method-cases.mjs'

export function goMethodObservations(){
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-go-method-'))
  try{
    const {sources,policy,probes}=goMethodFixture()
    for(const [file,body] of Object.entries({...sources,'invaria.json':policy})){
      const target=path.join(cwd,file)
      fs.mkdirSync(path.dirname(target),{recursive:true})
      fs.writeFileSync(target,body)
    }
    const input=snapshot(cwd)
    assert.deepEqual(input.sources,sources)
    fs.writeFileSync(path.join(cwd,'check.go'),`package main
import ("fmt";"inventory";"ledger";"orders")
type probe func(string,int,orders.Port,bool)bool
func attempt(fn probe,n int,p orders.Port,safe bool)(result string){
  defer func(){if recover()!=nil {result="panic"}}()
  if fn("tea",n,p,safe) {return "accepted"}
  return "rejected"
}
func main(){
  for _,test:=range []struct{name string; fn probe}{
${probes.map(({id})=>'    {"'+id+'",orders.'+id+'},').join('\n')}
  } {
    fmt.Print(test.name)
    for _,safe:=range []bool{true,false} {
      var p orders.Port=inventory.Guard{}
      if !safe {p=&inventory.Writer{}}
      ledger.Stock["tea"]=12
      for _,n:=range []int{3,-2}{
        outcome:=attempt(test.fn,n,p,safe)
        fmt.Print(" ",outcome," ",ledger.Stock["tea"])
      }
    }
    fmt.Println()
  }
}
`)
    const output=execFileSync(goExecutable(),['run','-buildvcs=false','check.go'],{
      cwd,timeout:120000,encoding:'utf8',env:{PATH:process.env.PATH,HOME:process.env.HOME,
        GOPATH:cwd,GOPROXY:'off',GOSUMDB:'off',GO111MODULE:'off',GOTOOLCHAIN:'local',CGO_ENABLED:'0',
        GOMAXPROCS:'1',GOFLAGS:'-p=1',GOENV:'off',GOWORK:'off',GOTELEMETRY:'off'}
    })
    const lines=output.trim().split(/\r?\n/)
    assert.equal(lines.length,probes.length)
    const records=probes.map((probe,i)=>{
      const [id,...actual]=lines[i].split(' ')
      assert.equal(id,probe.id)
      const guard=['accepted','9','rejected','9'],writer=['accepted','9','accepted','11'],panic=['panic','12','panic','12']
      const expected={Guard:[guard,guard],Writer:[writer,writer],mixed:[guard,writer],open:[guard,writer],panic:[panic,panic]}
      assert.deepEqual(actual,expected[probe.expect].flat(),id)
      return {...probe,actual:actual.map(x=>/^\d+$/.test(x)?Number(x):x)}
    })
    return {input,records}
  }finally{fs.rmSync(cwd,{recursive:true,force:true})}
}

// One gate invocation over every case. Partition by physical source ranges,
// retaining the same source digest and both receiver choices for the eval.
export function goMethods(record,gate=verdict){
  const {input,records}=goMethodObservations()
  const model=compile(input)
  assert.equal(gate(model).exit,1)
  assert.equal(model.entities[0].paths.length,2)
  assert(model.entities[0].paths.every(Boolean))
  const lines=input.sources[client].split('\n'),sourceSHA256=hash(json(input.sources))
  const assigned=new Set()
  const at=r=>r.line+':'+r.column
  for(const {id,start,end,expect,actual} of records){
    const here=r=>r.file===client && r.line>=start && r.line<=end
    const calls=model.facts.calls.filter(r=>here(r)&&r.to.startsWith(api+'#'))
    const issues=model.diagnostics.filter(here)
    for(const d of issues){
      assert(!assigned.has(d.id),id+' overlaps another probe')
      assigned.add(d.id)
      assert.equal(d.status,d.rule==='UNRESOLVED'?'unknown':'violation',id)
    }
    const site=calls[0]??issues.find(r=>r.proof)
    const body=lines.slice(start-1,end).join('\n')
    assert.equal(site?.proof?.kind,body.includes('r.ValueOf(')?'reflection':'dispatch',id)
    const {kind,detail,origin,spelling,candidates}=site.proof
    if(origin){
      assert(here(origin)&&origin.line<site.line,id)
      assert.match(lines[origin.line-1].slice(origin.column-1),/^(Port\.Take|r\.ValueOf)\b/,id)
    }
    if(spelling){
      assert(here(spelling)&&spelling.line<site.line,id)
      assert.match(lines[spelling.line-1].slice(spelling.column-1),/^(Port|p)\.Take\b/,id)
    }
    if(expect==='Guard'||expect==='Writer'){
      const target=api+'#'+expect+(id.includes('Batch')?'.Batch':'.Take')
      assert.deepEqual(calls.map(r=>[r.from,r.to,r.line]),[[client+'#'+id,target,end-1]],id)
      assert.deepEqual(issues.map(r=>[r.rule,at(r)]),expect==='Guard'?[]:[['PRIVATE_ENTRY',at(site)]],id)
    }else{
      assert.deepEqual(calls,[],id)
      assert(issues.length && issues.every(r=>r.rule==='UNRESOLVED'),id)
    }
    if(expect==='mixed'){
      assert.deepEqual(candidates?.map(c=>[c.target,c.surface]),[
        [api+'#Guard.Take','entry'],[api+'#Writer.Take','private']
      ],id)
    }else assert(!issues.some(d=>d.proof?.candidates),id)
    record('go-method/'+id,{
      file:client,start,end,sourceSHA256,kind,detail,
      sites:calls.map(c=>c.to+'@'+at(c)),gate:issues.map(r=>r.rule+'@'+at(r)),
      ...(origin&&{lookup:at(origin)}),...(spelling&&{spelling:at(spelling)}),
      ...(candidates&&{candidates:candidates.map(c=>c.target+'@'+at(c)+':'+c.surface)}),
      runtime:actual.slice(0,4),alternate:actual.slice(4)
    })
  }
  assert.equal(assigned.size,model.diagnostics.length,'Unattributed Go method diagnostic')
}

if(import.meta.main){
  const cases={}
  goMethods((id,row)=>{cases[id.slice('go-method/'.length)]=row})
  process.stdout.write(json(cases))
}
