import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bus } from '../commands/index.mjs'
import { trace } from '../model/navigation.mjs'
import { writeIndex } from '../model/paths.mjs'

const file = 'src/ledger.js'
const id = name=>file+'#'+name
const source = `export const state = new Map()
export const second = new Map()
function write(){state.clear()}
function bridge(){write()}
export function entry(cb){bridge(); cb()}
export function sibling(cb){bridge(); cb()}
function hop(){entry()}
export function start(cb){hop(); cb()}
export function only(cb){cb()}
`

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'invaria-proof-'))
  t.after(()=>rmSync(root,{force:true,recursive:true}))
  mkdirSync(join(root,'src'))
  writeFileSync(join(root,file),source)
  const run = (name,args={})=>bus.dispatch(name,args,{root})
  await run('policy import',{policy:{modules:{store:'src'},entities:{
    primary:{owner:'store',binding:id('state'),public:['entry']},
    secondary:{owner:'store',binding:id('second'),public:['sibling']}
  }}})
  await run('sync')
  const {facts} = await run('facts')
  const issue = name=>facts.uncertainties.find(u=>u.enclosing===id(name)).id
  const resolve = (from,to)=>run('uncertainty resolve',{id:issue(from),to:id(to),rationale:'Known callback'})
  return {run,issue,resolve}
}

test('a reviewed shortcut keeps the complete static proof and its own assumptions',async t=>{
  const {run,issue,resolve} = await fixture(t)
  const query = {start:'entry',end:'primary'}
  const before = await run('trace',query)
  assert.equal(before.staticTruth,'true')
  assert.equal(before.total,3)
  await resolve('entry','write')
  const after = await run('trace',query)
  assert.equal(after.total,2)
  assert.equal(after.staticTruth,'true')
  assert.deepEqual(after.assumptions,[])
  assert.deepEqual(after.pathAssumptions,[issue('entry')])
  assert.deepEqual(after.staticPath.items,before.items)
  const limited = await run('trace',{...query,depth:2})
  assert.equal(limited.staticTruth,'unknown')
  assert.deepEqual(limited.assumptions,[issue('entry')])
  assert.equal(limited.staticPath,undefined)
  const cut = await run('trace',{...query,depth:1})
  assert.equal(cut.truth,'unknown')
  assert.equal(cut.truncated,true)
  const {model} = await run('model')
  const [proof] = model.entities.find(e=>e.id==='primary').proofs
  assert.equal(proof.staticTruth,'true')
  assert.deepEqual(proof.assumptions,[])
  assert.deepEqual(proof.pathAssumptions,[issue('entry')])
  const effects = await run('effects',{start:'entry',kind:'write'})
  assert.equal(effects.staticTruth,proof.staticTruth)
  assert.equal(effects.items[0].path.length,before.total)
  assert.equal(effects.items[0].shorterPath.length,after.total)
  const page = await run('trace',{...query,offset:2,limit:1})
  assert.deepEqual(page.items,[])
  assert.deepEqual(page.staticPath.items,[before.items[2]])
  assert.equal(page.staticTruth,'true')
})

test('the caller and the owner each need an independent static route',async t=>{
  const {run,issue,resolve} = await fixture(t)
  await resolve('start','entry')
  await resolve('entry','write')
  const route = await run('route',{entity:'primary',caller:'start'})
  assert.equal(route.staticTruth,'true')
  assert.deepEqual(route.assumptions,[])
  assert.deepEqual(new Set(route.pathAssumptions),new Set([issue('start'),issue('entry')]))
  assert.equal(route.incoming.length,1)
  assert.equal(route.total,2)
  assert.equal(route.staticPath.incoming.length,2)
  assert.equal(route.staticPath.total,3)
  for (const edge of [...route.staticPath.incoming,...route.staticPath.items]) {
    assert.equal(edge.provenance,'static')
    assert.ok(edge.source)
  }
  const page = await run('route',{entity:'primary',limit:1,includeSource:false})
  assert.equal(page.staticPath.nextOffset,1)
  assert.equal(page.staticPath.items[0].source,undefined)
  assert.deepEqual(page.pathAssumptions,[issue('entry')])
  await resolve('only','entry')
  const dependent = await run('route',{entity:'primary',caller:'only'})
  assert.equal(dependent.connected,true)
  assert.equal(dependent.staticTruth,'unknown')
  assert.ok(dependent.assumptions.includes(issue('only')))
  assert.equal(dependent.staticPath,undefined)
})

test('entry-scope findings retain their site and ID across a shorter approval and its withdrawal',async t=>{
  const {run,issue,resolve} = await fixture(t)
  const [prior] = (await run('findings',{rule:'ENTRY_SCOPE'})).items
  await resolve('sibling','write')
  const {diagnostic,path,shorterPath} = await run('explain',{id:prior.id})
  assert.equal(diagnostic.staticTruth,'false')
  assert.equal(diagnostic.provenance,'static')
  assert.equal(diagnostic.line,prior.line)
  assert.deepEqual(diagnostic.path,prior.path)
  assert.deepEqual(diagnostic.assumptions,[])
  assert.deepEqual(diagnostic.shorterPathAssumptions,[issue('sibling')])
  assert.equal(path.total,3)
  assert.ok(path.items.every(edge=>edge.provenance==='static'))
  assert.equal(shorterPath.total,2)
  assert.equal(shorterPath.items[0].uncertaintyId,issue('sibling'))
  const effects = await run('effects',{start:'sibling',kind:'write',depth:2})
  assert.equal(effects.items[0].diagnostics[0].id,prior.id)
  assert.equal(effects.staticTruth,'unknown')
  await run('uncertainty reopen',{id:issue('sibling'),rationale:'Withdraw shortcut'})
  const restored = await run('explain',{id:prior.id})
  assert.deepEqual(restored.diagnostic,prior)
  assert.equal(restored.shorterPath,undefined)
})

test('equal-length static witnesses win ties, including cycles and a reviewed terminal write',()=>{
  const edge = (from,to,reviewed=false)=>({file,line:1,column:1,from:id(from),to:id(to),
    ...(reviewed ? {uncertaintyId:'decision',provenance:'human'} : {provenance:'static'})})
  const write = (from,reviewed)=>({...edge(from,'state',reviewed),kind:'write',binding:id('state')})
  const entity = {id:'primary',owner:'store',binding:id('state')}
  const p = {topology:{modules:[{id:'store',files:[file]}]},entities:[entity],references:[],diagnostics:[],
    uncertainties:[],symbols:['entry','a','b','state'].map(name=>({id:id(name),file,name})),
    calls:[edge('entry','a'),edge('entry','b'),edge('a','entry'),edge('b','entry')],
    accesses:[write('a',true),write('b',false)]}
  const paths = ()=>writeIndex(p,new Map([[file,'store']]),new Map(p.symbols.map(s=>[s.id,s]))).paths(entity)
  assert.deepEqual(paths()(id('entry')),{calls:[1],write:1})
  const query = {start:'entry',end:'primary'}
  assert.equal(trace(p,query).items[0].to,id('b'))
  p.accesses.push(write('entry',true))
  const shortcut = paths()(id('entry'))
  assert.deepEqual(shortcut,{calls:[],write:2,staticPath:{calls:[1],write:1}})
  const shorter = trace({...p},query)
  assert.equal(shorter.total,1)
  assert.equal(shorter.staticTruth,'true')
  assert.equal(shorter.staticPath.total,2)
})
