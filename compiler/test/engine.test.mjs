import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createEngine, extract } from '../facts.mjs'
import { draft, project } from '../architecture.mjs'
import { json, snapshot, lineIndex } from '../snapshot.mjs'
import { route } from '../route.mjs'
import { verdict } from '../verdict.mjs'
import { root, sample } from './fixture.mjs'

const db = 'src/db/records.example', api = 'src/owner/interface.example', client = 'src/shop/cart.example'
const sources = { [client]:'submit', [api]:'claim\nmutate', [db]:'quantity' }
const policy = json({ modules:{shop:'src/shop',owner:'src/owner',db:'src/db'},
  entities:{ units:{ binding:'db#quantity',owner:'owner',public:['claim'] } } })
const site = (file,line=1) => ({ file,line,column:1,end:line })
const id = (file,name) => file+'#'+name
const symbol = (file,name,kind='function',line=1) => ({ ...site(file,line),id:id(file,name),name,kind })

// Contract fixture only. No language grammar, repository rules or file access.
function example(files) {
  assert.deepEqual(Object.keys(files), [db,api,client])
  assert(Object.isFrozen(files))
  const symbols = [symbol(client,'submit'),symbol(api,'claim'),symbol(api,'mutate','function',2),
    symbol(db,'quantity','state')]
  const exports = Object.fromEntries(symbols.map(s=>[s.id,s.id]))
  return { engine:'fixture@1', files:Object.keys(files), symbols, exports, imports:[], problems:[],
    calls:[ { ...site(client),from:id(client,'submit'),to:id(api,'claim') },
      { ...site(api),from:id(api,'claim'),to:id(api,'mutate') } ],
    accesses:[{ ...site(api,2),from:id(api,'mutate'),binding:id(db,'quantity'),kind:'write',method:'store' }] }
}
function run(tweak=()=>{},text=policy,input=sources) {
  const engine = createEngine([{id:'example',extensions:['.example'],extract(files) {
    const graph = example(files)
    tweak(graph)
    return graph
  }}])
  return project({ sources:input,policy:text },engine(input))
}

test('new adapter conveys only source facts to the unchanged architecture and navigation layers', () => {
  const model = run()
  assert.deepEqual(model.diagnostics,[])
  assert.deepEqual(model.counts,{files:3,calls:2,internalCalls:1,edges:2})
  assert.match(route(model,'units','claim'),/WRITE via claim → mutate src\/owner\/interface.example:2/)
  const reversed = Object.fromEntries(Object.entries(sources).reverse())
  const another = run(g=>{g.symbols.reverse();g.calls.reverse()},policy,reversed)
  assert.deepEqual(another,model)
  for (const [kind,rule] of [['read',null],['write','OWNER_WRITE'],['unknown','UNCERTAIN']]) {
    const result = run(g=>g.accesses.push({...site(client),from:client+'#<module>',binding:id(db,'quantity'),kind,method:'op'}))
    assert.equal(verdict(result).exit,rule?1:0)
    assert.deepEqual(result.diagnostics.map(x=>x.rule),rule?[rule]:[])
  }
})
test('fully qualified private call is rejected without inventing an import edge', () => {
  const m = run(g=>{g.calls[0].to = id(api,'mutate')})
  assert.deepEqual(m.diagnostics.map(x=>x.rule),['PRIVATE_ENTRY'])
  const edge = m.edges.find(e=>e.from==='shop')
  assert.equal(edge.evidence.length,1)
  assert.equal(edge.evidence[0].kind,'call')
  assert(edge.evidence[0].breach)
})
test('source facts and excerpts agree on UTF-16 columns through mixed newlines and sparse block transitions',()=>{
  const text=Array.from({length:520},(_,i)=>'💡'+i+['\r','\n','\r\n'][i%3]).join('')
  const rows=text.split(/\r\n?|\n/)
  const {count,span}=lineIndex(text)
  assert.equal(count,rows.length)
  for(let i=rows.length;i>=1;i--) {
    const {begin,stop}=span(i)
    assert.equal(text.slice(begin,stop),rows[i-1])
  }
  for(const line of [0,1.5,count+1,NaN])assert.throws(()=>span(line),/out of range/)
  const source={...sources,[client]:text}
  const at=(line,column)=>run(g=>Object.assign(g.calls[0],{line,column,end:line}),policy,source)
  for(const i of [128,129,256,257,count]){
    const end=rows[i-1].length+1
    assert.equal(verdict(at(i,end)).exit,0)
    assert.throws(()=>at(i,end+1),/invalid calls position/)
    assert.throws(()=>at(i,0),/invalid calls position/)
  }
  assert.throws(()=>at(count+1,1),/invalid calls position/)
})
test('two different spellings cannot assign the same storage to different entities', () => {
  const p = JSON.parse(policy)
  p.entities.another = {...p.entities.units,binding:'db#amount'}
  assert.throws(()=>run(g=>{g.exports[id(db,'amount')]=id(db,'quantity')},json(p)),/duplicate entity/)
})
test('ambiguous logical names block, equivalent re-exports collapse, file anchors remain compatible', () => {
  const m = snapshot(sample), graph = extract(m.sources)
  const old = JSON.parse(m.policy)
  old.entities.stock.binding = 'src/ledger/index.ts#stock'
  old.entities.stock.public = ['index.ts#reserve','index.ts#release']
  assert.deepEqual(project({...m,policy:json(old)},graph).diagnostics,[])
  const alias = 'src/inventory/balance.ts#reserve'
  graph.exports[alias] = graph.exports['src/inventory/index.ts#reserve']
  assert.deepEqual(project(m,graph).diagnostics,[])
  graph.exports[alias] = 'src/inventory/balance.ts#hold'
  assert(project(m,graph).diagnostics.some(d=>d.rule==='ENTRY'))
  assert.deepEqual(project({...m,policy:json(old)},graph).diagnostics,[])
})
test('invalid graph facts, missing coverage, out of bounds offsets and dangling references fail closed', () => {
  for (const corrupt of [
    g=>g.files.pop(), g=>g.files.push(db), g=>{delete g.symbols},
    g=>g.symbols.push(g.symbols[0]),g=>{g.symbols[0].kind='dictionary'},
    g=>{g.symbols[0].end=99},g=>{g.calls[0].column=1000},
    g=>{g.accesses[0].kind='maybe'},g=>{g.accesses[0].binding=id(api,'claim')},
    g=>{g.calls[0].from=id(api,'claim')},g=>{g.calls[1].to='missing'},
    g=>{g.exports[id(db,'phantom')]='missing'},g=>{g.exports['other#name']=id(db,'quantity')},
    g=>g.imports.push({...site(client),target:'outside',names:['x']}),
    g=>g.problems.push({...site(client),message:''})
  ]) assert.throws(()=>run(corrupt),/invalid source facts/)
})
test('binding evidence, skipped ranges and database identities must belong to the analyzed input',()=>{
  const proof={kind:'macro',detail:'RESERVE',origin:site(api)}
  const withProof=p=>run(g=>{g.calls[0].proof=p})
  for(const invalid of [{kind:'MACRO'},{detail:'x'.repeat(4097)},{effect:'write'},{occurrence:0},
    {origin:site('elsewhere')},{spelling:site(api,3)},{contract:site(db)},{contract:{...site(client,4),name:'f'}}])
    assert.throws(()=>withProof({...proof,...invalid}),/invalid source facts/)
  for(const invalid of [{unit:'elsewhere'}, {end:undefined}, {end:3}])
    assert.throws(()=>run(g=>{g.skipped=[{...site(api),unit:client,...invalid}]}),/invalid source facts/)
  for(const database of ['../stock.db','stock',0,{}])assert.throws(()=>run(g=>{
    g.tables=[{...site(api),from:id(api,'mutate'),table:'units',method:'update',kind:'write',database}]
  }),/invalid database name/)
  assert.deepEqual(withProof(proof).facts.calls.find(c=>c.file===client).proof,proof)
  const option={...site(api),name:'claim'}
  for(const candidates of [[],[option],[option,option],[option,{...option,line:-5}],
      [option,{...site(db),name:''}],[option,{...site('external'),name:'x'}]]) {
    assert.throws(()=>run(g=>g.problems.push({...site(client),message:'ambiguous',
      proof:{kind:'dispatch',detail:'input',candidates}})),/invalid source facts/)
  }
  assert.throws(()=>withProof({...proof,candidates:[option,{...site(db),name:'x'}]}),/invalid source facts/)
})
test('duplicate handlers, unknown files and project-controlled adapter flags cannot be ignored', () => {
  const one={id:'one',extensions:['.one'],extract:example}
  assert.throws(()=>createEngine([one,one]),/Duplicate/)
  assert.throws(()=>createEngine([one,{...one,id:'two'}]),/Ambiguous/)
  assert.throws(()=>createEngine([{...one,extensions:[]}]),/Invalid/)
  assert.throws(()=>extract({ 'src/db/x.unseen':'x' }),/No trusted source adapter/)
  const p = JSON.parse(policy)
  p.adapters = ['./untrusted']
  assert.throws(()=>run(undefined,json(p)),/expected modules/)
})
test('missing native tool is an explicit error, never an empty successful scan', () => {
  for(const [lang,config] of [['go','INVARIA_GO'],['java','INVARIA_JAVA'],['python','INVARIA_PYTHON']]) {
    const r = spawnSync(process.execPath,['compiler/cli.mjs','check','--root','examples/polyglot/'+lang],
      { cwd:root,env:{ ...process.env,[config]:'/no-such-runtime' },encoding:'utf8' })
    assert.equal(r.status,2)
    assert.equal(r.stdout,'')
    assert(JSON.parse(r.stderr).message.includes(config))
  }
})

test('draft follows exposed names and limits proposed entries to paths reaching each write', () => {
  const sources = {
    'src/db/state.js':[
      'const left = new Map([["tea", 1]])', 'const right = new Map([["tea", 1]])',
      'export { left as First, right as Second }'
    ].join('\n'),
    'src/api/owner.js':[
      "import { First, Second } from '../db/state.js'",
      "function set() { First.clear() }", "function place() { set() }",
      "function change() { Second.delete('tea') }", "export { place as Hold, change as Remove }"
    ].join('\n'),
    'src/caller/main.js':"import { Hold, Remove } from '../api/owner.js'\nHold()\nRemove()"
  }
  const graph = extract(sources)
  const proposal = draft(graph,sources)
  assert.deepEqual(proposal.entities,{
    First:{binding:'db#First',owner:'api',public:['Hold']},
    Second:{binding:'db#Second',owner:'api',public:['Remove']}
  })
  assert.deepEqual(project({sources,policy:json(proposal)},graph).diagnostics,[])
})

test('draft keeps all same-named stores and owner entries, selecting explicit anchors only when necessary',()=>{
  const sources={}
  for(const id of ['a','b','c']){
    sources['src/ledger/'+id+'.ts']='export const Stock=new Map<string,number>()'
    sources['src/inventory/'+id+'.ts']="import {Stock} from '../ledger/"+id+".ts'\nexport function Reserve(){Stock.set('tea',0)}"
    sources['src/orders/'+id+'.ts']="import {Reserve} from '../inventory/"+id+".ts'\nReserve()"
  }
  const graph=extract(sources)
  const proposal=draft(graph,sources)
  const rules=Object.values(proposal.entities)
  assert.equal(rules.length,3)
  assert.deepEqual(rules.map(e=>e.binding),['a','b','c'].map(id=>'src/ledger/'+id+'.ts#Stock'))
  assert.deepEqual(rules.map(e=>e.public),['a','b','c'].map(id=>[id+'.ts#Reserve']))
  const m=project({sources,policy:json(proposal)},graph)
  assert.deepEqual(m.diagnostics,[])
  for(const [key,rule] of Object.entries(proposal.entities))
    assert(route(m,key,'Reserve').includes('WRITE via Reserve src/inventory/'+rule.public[0].split('#')[0]))
  const merged={...proposal,modules:{...proposal.modules,inventory:['src/inventory','src/reservations']}}
  sources['src/reservations/details.ts']='export const enabled=true'
  merged.modules.inventory.reverse()
  for(const rule of rules) rule.public=['src/inventory/'+rule.public[0]]
  assert.deepEqual(project({sources,policy:json(merged)},extract(sources)).diagnostics,[])
})
test('Unicode modules and entity keys survive onboarding, actual validation and source navigation',()=>{
  const sources={
    'src/台账/余额.ts':'export const 库存=new Map<string,number>()',
    'src/库存中心/预留.ts':"import {库存} from '../台账/余额.ts'\nexport function 预留(){库存.clear()}",
    'src/订单/提交.ts':"import {预留} from '../库存中心/预留.ts'\n预留()"
  }
  const facts=extract(sources)
  const proposal=draft(facts,sources)
  assert.deepEqual(proposal.entities.库存,{binding:'台账#库存',owner:'库存中心',public:['预留']})
  const m=project({sources,policy:json(proposal)},facts)
  assert.deepEqual(m.diagnostics,[])
  assert.match(route(m,'库存','预留'),/WRITE via 预留 src\/库存中心\/预留\.ts:2/)
})
