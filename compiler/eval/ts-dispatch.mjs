// Static eval only. Balances were measured by the separate, fixture-only
// TypeScript + Node replay. Neither compiler nor gate executes the sources.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import ts from 'typescript'
import {compile} from '../model.mjs'
import {strictJSON} from '../snapshot.mjs'
import {dispatchFixture} from '../test/ts-dispatch-cases.mjs'

const at=s=>s.line+':'+s.column
const address=s=>s.file+':'+at(s)
const functions=['Open','Panel','Nested','Locked']

export function tsDispatch(record){
  const name='ts-dispatch-runtime.json'
  const actual=strictJSON(readFileSync(new URL(name,import.meta.url),'utf8'),name)
  assert.equal(actual.typescript,ts.version)
  assert.match(actual.node,/^v[0-9]+\.[0-9]+\.[0-9]+$/)
  assert.deepEqual(actual.ts.balances,actual.js.balances)
  assert.deepEqual(actual.tsPatterns.balances,actual.jsPatterns.balances)
  for(const patterns of [false,true])for(const [ext,group] of [['ts','probe-typescript'],['js','probe-javascript']]){
    const {input,file,api,ledger,probes,sourceSHA256}=dispatchFixture(ext,patterns)
    const observation=actual[patterns?ext+'Patterns':ext]
    const {balances}=observation
    assert.equal(sourceSHA256,observation.sourceSHA256,group+' runtime sources changed')
    assert.deepEqual(Object.keys(balances).sort(),probes.map(c=>c.name).sort())
    const model=compile(input)
    const symbols=new Map(model.facts.symbols.map(s=>[s.id,s]))
    const declarations=input.sources[api].split('\n')
    function operation(c){
      const target=symbols.get(c.to)
      assert.equal(target.file,api)
      const source=declarations[target.line-1].slice(target.column-1)
      const accessor=/^(get|set)\s+/.exec(source)
      return accessor?accessor[1]+' '+target.name:target.name
    }
    const assigned=new Set()
    for(const {name,expect,start,end} of probes){
      const id=group+'/'+name
      const runtime=balances[name]
      assert(Array.isArray(runtime)&&runtime.length===2&&runtime.every(Number.isSafeInteger),id)
      const here=r=>r.file===file&&r.line>=start&&r.line<=end
      const calls=model.facts.calls.filter(c=>here(c)&&c.to.startsWith(api+'#')&&
        !functions.some(key=>c.to===api+'#'+key))
      const accesses=model.facts.accesses.filter(here)
      const issues=model.diagnostics.filter(here)
      for(const d of issues){
        assert(!assigned.has(d.id),id+' overlapping diagnostics')
        assigned.add(d.id)
      }
      const sites=[...calls,...accesses]
      if(expect==='review'){
        assert(issues.length&&issues.every(d=>d.status==='unknown'),id)
        assert.equal(sites.length,0,id)
      }else if(expect==='plain'){
        assert.deepEqual([...sites,...issues],[],id)
      }else if(expect==='public'){
        assert.deepEqual(calls.map(c=>c.to),[api+'#Reserve'],id)
        assert.deepEqual([...issues,...accesses],[],id)
      }else if(expect==='set'||expect==='get'){
        const write=expect==='set'
        assert.deepEqual(accesses.map(a=>[a.kind,a.method,a.binding]),
          [[write?'write':'read',expect,ledger+'#Stock']],id)
        assert.deepEqual(issues.map(d=>[d.rule,at(d)]),write?[['OWNER_WRITE',at(accesses[0])]]:[],id)
        assert.equal(calls.length,0,id)
      }else{
        const ops=expect==='compound'?['get units','set units']:expect==='rest'?['get charged','get units']:[expect]
        assert.equal(accesses.length,0,id)
        assert.deepEqual(calls.map(operation),ops,id)
        assert.deepEqual(issues.map(d=>[d.rule,at(d)]),calls.map(c=>['PRIVATE_ENTRY',at(c)]),id)
      }
      record(id,{file,start,end,sourceSHA256,
        sites:sites.map(s=>[s.from,s.to??s.kind+'.'+s.method,at(s),s.proof?.kind??'direct',
          s.proof?.detail??null,s.proof?.origin?address(s.proof.origin):null]),
        gate:issues.map(d=>d.rule+'@'+at(d)),runtime})
    }
    assert.equal(assigned.size,model.diagnostics.length,group+' unattributed diagnostics')
  }
}
