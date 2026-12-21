import assert from 'node:assert/strict'
import test from 'node:test'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {tsDispatch} from '../eval/ts-dispatch.mjs'
import {compile} from '../model.mjs'
import {review,verdict} from '../pr.mjs'
import {dispatchFixture} from './ts-dispatch-cases.mjs'

const {input,file,api}=dispatchFixture('ts')
function subject(...body){
  const header=input.sources[file].split('\n').slice(0,2)
  const text=[...header,'export function probe(n:number){',...body,'}',''].join('\n')
  return {...input,sources:{...input.sources,[file]:text}}
}

test('reviewed TypeScript and checked JavaScript modules reproduce the measured stock for every probe',()=>{
  const frozen=JSON.parse(readFileSync(new URL('../eval/ts-dispatch-runtime.json',import.meta.url)))
  const runner=fileURLToPath(new URL('./ts-dispatch-runtime.mjs',import.meta.url))
  const actual=JSON.parse(execFileSync(process.execPath,[runner],{timeout:90000}))
  assert.equal(actual.typescript,frozen.typescript)
  for(const ext of ['ts','js','tsPatterns','jsPatterns'])assert.deepEqual(actual[ext],frozen[ext])
})

test('the offline eval pins each call, including bound closure origins and both sides of a compound assignment',()=>{
  const rows=new Map()
  tsDispatch((key,row)=>{
    assert(!rows.has(key))
    rows.set(key,row)
  })
  assert.equal(rows.size,164)
  for(const [ext,group] of [['ts','probe-typescript/'],['js','probe-javascript/']]){
    const {file,api}=dispatchFixture(ext)
    const bound=rows.get(group+'bindClosure')
    assert.deepEqual(bound.gate,['PRIVATE_ENTRY@70:17'])
    assert.deepEqual(bound.sites,[[file+'#run@70.13',api+'#take@11.28','70:17','reflection',
      'Function.bind · Writer.take',file+':69:14']])
    assert.deepEqual(rows.get(group+'readModifyWrite').sites.map(s=>s[1]),[api+'#units@7.3',api+'#units@8.3'])
    assert.deepEqual(rows.get(group+'entryWrapped').runtime,[9,9])
    assert.deepEqual(rows.get(group+'repeatBound').runtime,[6,10])
    assert.equal(rows.get(group+'repeatBound').sites.length,0)
    const assigned=rows.get(group+'assignmentNamed')
    assert.deepEqual(assigned.runtime,[11,10])
    assert.deepEqual(assigned.gate,['PRIVATE_ENTRY@10:5'])
    assert.deepEqual(assigned.sites[0].slice(1),[api+'#charged@9.3','10:5','dispatch','get charged',api+':9:3'])
    assert.deepEqual(rows.get(group+'nestedAssignment').gate,['PRIVATE_ENTRY@45:13'])
    assert.deepEqual(rows.get(group+'restExcluded').sites.map(s=>s.slice(2,5)),[
      ['79:10','dispatch','get charged'],['79:22','dispatch','get units']
    ])
    for(const key of ['restClass','restClassAssignment','plainAssignment','ordinaryLiteral','ordinaryDefault']){
      const item=rows.get(group+key)
      assert.deepEqual(item.runtime,[12,12])
      assert.deepEqual(item.gate,[])
    }
  }
})

test('replacing a method or descriptor invalidates the target even with destructured intrinsics',()=>{
  const model=compile(subject(
    'const p=Open()',
    'const {defineProperty}=Object',
    'defineProperty(p,"units",{value:2,writable:true})',
    'p.units=n',
    'Object.assign(p,{take:()=>{}})',
    'const f=p.take.bind(p)',
    'f(n)'
  ))
  assert.deepEqual(model.diagnostics.map(d=>[d.rule,d.line]),[['UNRESOLVED',7],['UNRESOLVED',10]])
  assert.deepEqual(model.facts.calls.filter(c=>c.file===file).map(c=>c.to),[api+'#Open'])
})

test('ordinary fields and a local Reflect lookalike do not invoke project accessors',()=>{
  const model=compile(subject(
    'const plain={units:0,charged:0}',
    'const Reflect={get(_p:unknown,_key:string){return 42}}',
    'plain.units=n',
    'Object.assign(plain,{units:n})',
    'const v=Reflect.get(Open(),"charged")',
    'return v+plain.charged'
  ))
  assert.deepEqual(model.diagnostics,[])
  assert.deepEqual(model.facts.calls.filter(c=>c.file===file&&c.to.startsWith(api+'#')).map(c=>c.to),[api+'#Open'])
})

test('erasure does not hide project methods behind optional calls or repeated destructured handles',()=>{
  const model=compile(subject(
    'const p:any=n?Panel():{}',
    'p.withdraw?.(n)',
    'const {withdraw}=Panel() as any',
    'withdraw(n)',
    'withdraw(n)'
  ))
  assert.deepEqual(model.diagnostics.map(d=>[d.rule,d.line]),[['UNRESOLVED',5],['UNRESOLVED',6]])
  assert.deepEqual(model.facts.calls.filter(c=>c.file===file).map(c=>c.to),[api+'#Panel',api+'#Panel'])
})

test('returning the mutable Map from a bound setter retains the escape warning and the write',()=>{
  const model=compile(subject('return Stock.set.bind(Stock)("tea",n)'))
  assert.deepEqual(model.diagnostics.map(d=>d.rule).sort(),['OWNER_WRITE','UNCERTAIN'])
  assert.deepEqual(model.facts.accesses.filter(a=>a.file===file).map(a=>[a.kind,a.method,a.line]),
    [['unknown','set result',4],['write','set',4]])
})

test('PRs surface the implicit setter at the assignment, and replacing it with the entry fixes the same issue',()=>{
  const safe=subject('Reserve(n)')
  const bypass=subject('const p=Open()','p.units=n')
  const changed=review(safe,bypass)
  assert.equal(verdict(changed).exit,1)
  assert.deepEqual(changed.pr.added.map(d=>[d.file,d.line,d.rule]),[[file,5,'PRIVATE_ENTRY']])
  assert(changed.pr.patches[0].hunks[0].lines.includes('+p.units=n'))
  const fixed=review(bypass,safe)
  assert.equal(verdict(fixed).exit,0)
  assert.equal(fixed.pr.fixed.length,1)
})

test('a changed receiver makes an unchanged destructuring assignment a new PR violation',()=>{
  const checkout=receiver=>subject('let fee=0','const receipt='+receiver+';','({charged:fee}=receipt)')
  const plain=checkout('{charged:n}'),implicit=checkout('Open()')
  const changed=review(plain,implicit)
  assert.deepEqual(changed.pr.added.map(d=>[d.file,d.line,d.column,d.rule]),[[file,6,3,'PRIVATE_ENTRY']])
  assert.equal(verdict(changed).exit,1)
  assert.equal(verdict(review(implicit,plain)).exit,0)
})

test('nested defaults respect a shadowed undefined and never turn an ordinary literal into a pattern',()=>{
  const model=compile(subject('let fee=0;',
    '({writer:{charged:fee}=Open()}={writer:undefined})',
    'const receipt={charged:Open()}',
    'const note={writer:receipt}',
    '{const undefined={charged:n};({writer:{charged:fee}=Open()}={writer:undefined})}',
    'void note'))
  assert.deepEqual(model.diagnostics.map(d=>[d.line,d.rule]),[[5,'PRIVATE_ENTRY']])
})
