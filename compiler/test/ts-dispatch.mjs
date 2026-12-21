import assert from 'node:assert/strict'
import test from 'node:test'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {tsDispatch} from '../eval/ts-dispatch.mjs'
import {compile} from '../model.mjs'
import {review,verdict} from '../pr.mjs'
import {dispatchFixture,dispatchGroups} from './ts-dispatch-cases.mjs'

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
  for(const group of dispatchGroups)for(const ext of ['ts','js'])assert.deepEqual(actual[ext+group],frozen[ext+group])
})

test('the offline eval pins each call, including bound closure origins and both sides of a compound assignment',()=>{
  const rows=new Map()
  tsDispatch((key,row)=>{
    assert(!rows.has(key))
    rows.set(key,row)
  })
  assert.equal(rows.size,224)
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
    const direct=rows.get(group+'paramDirect')
    const column=ext==='ts'?21:58
    assert.deepEqual(direct.runtime,[11,10])
    assert.deepEqual(direct.gate,['PRIVATE_ENTRY@4:'+column])
    assert.deepEqual(direct.sites,[[file+'#collect@4.'+(ext==='ts'?3:40),api+'#charged@9.3','4:'+column,
      'dispatch','get charged',api+':9:3']])
    for(const key of ['paramBound','paramForward','paramLater','paramAlias','paramNestedDefault']){
      assert.equal(rows.get(group+key).sites[0][1],api+'#charged@9.3')
    }
    assert.equal(rows.get(group+'paramApply').sites[0][1],api+'#charged@18.3')
    const repeat=rows.get(group+'paramRepeat')
    assert.deepEqual(repeat.runtime,[10,8])
    assert.equal(repeat.sites.length,1)
    for(const key of ['paramDifferent','paramMixed','paramChoice','paramNestedChoice','paramMaybeDefault']){
      const item=rows.get(group+key)
      assert.deepEqual(item.sites,[])
      assert.equal(item.gate.length,1)
      assert.match(item.gate[0],/^UNRESOLVED@/)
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

const collect='function collect({charged:fee}:{charged:number}){return fee}'
const getters=m=>m.facts.calls.filter(c=>c.file===file&&c.to.startsWith(api+'#charged@'))

test('a parameter read belongs to its function, including an alias imported by another file',()=>{
  const helper='src/orders/fees.ts'
  const example=subject('const send=tax','send(Open())')
  example.sources[helper]='export '+collect
  example.sources[file]="import {collect as tax} from './fees.js'\n"+example.sources[file]
  const model=compile(example)
  assert.deepEqual(model.diagnostics.map(d=>[d.rule,d.file,d.line]),[['PRIVATE_ENTRY',helper,1]])
  const caller=model.facts.calls.find(c=>c.to===helper+'#collect')
  const read=model.facts.calls.find(c=>c.from===helper+'#collect')
  assert.equal(caller.file,file)
  assert.equal(read.to,api+'#charged@9.3')
})

test('changed argument sources add a PR violation at an unchanged parameter declaration',()=>{
  const checkout=receiver=>subject(collect,'collect('+receiver+')')
  const plain=checkout('{charged:n}'),implicit=checkout('Open()')
  const changed=review(plain,implicit)
  assert.deepEqual(changed.pr.added.map(d=>[d.file,d.line,d.column,d.rule]),[[file,4,19,'PRIVATE_ENTRY']])
  assert.equal(verdict(changed).exit,1)
  assert.equal(verdict(review(implicit,plain)).exit,0)
})

test('mutable slots, recursive forwarding and opaque argument lists do not invent accessor targets',()=>{
  for(const body of [
    ['function route(row:{charged:number}){if(n<0)row={charged:n};return collect(row)}','route(Open())'],
    ['function route(row:{charged:number}){let p=row;if(n<0)p={charged:n};return collect(p)}','route(Open())'],
    ['let row={charged:n};if(n>0)row=Open();collect(row)'],
    ['function route(row:{charged:number},i:number):number{return i?route(row,i-1):collect(row)}','route(Open(),1)'],
    ['const args=[Open()] as const','Reflect.apply(collect,null,args)']
  ]){
    const m=compile(subject(collect,...body))
    assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.line]),[['UNRESOLVED',4]],body[0])
    assert.deepEqual(getters(m),[])
  }
})

test('nested forwarded arguments, class methods, tuple spreads and erased this parameters follow actual slots',()=>{
  for(const body of [
    ['function collect({writer:{charged:fee}}:{writer:{charged:number}}){return fee}',
      'function route(row:{charged:number}){return collect({writer:row})}','route(Open())'],
    ['class View{collect({charged:fee}:{charged:number}){return fee}}','const view=new View()','view.collect(Open())'],
    [collect,'collect(...[Open()])'],
    ['function collect(this:void,{charged:fee}:{charged:number}){return fee}','collect(Open())']
  ]){
    const m=compile(subject(...body))
    assert.deepEqual(m.diagnostics.map(d=>[d.rule,d.line]),[['PRIVATE_ENTRY',4]],body[0])
    assert.deepEqual(getters(m).map(c=>c.to),[api+'#charged@9.3'])
  }
})

test('plain data, a misleading assertion or a skipped default cannot imply a getter',()=>{
  for(const body of [
    [collect,'const data={charged:1} as ReturnType<typeof Open>;collect(data)'],
    [collect,'let data={charged:1};data={charged:n};collect(data)'],
    [collect,'void Open()'],
    ['function collect({charged:fee}=Open()){return fee}','collect({charged:n} as any)']
  ]){
    const m=compile(subject(...body))
    assert.deepEqual(m.diagnostics,[],body[0])
    assert.deepEqual(getters(m),[])
  }
})
