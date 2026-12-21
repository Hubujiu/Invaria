import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { compile, draft } from '../model.mjs'
import { extract } from '../facts.mjs'
import { snapshot, json } from '../snapshot.mjs'
import { review } from '../pr.mjs'
import { verdict } from '../verdict.mjs'
import { route } from '../route.mjs'
import { render } from '../render.mjs'
import { sample, root, checkout, normal, direct, uncertain, catalog, readWrite, relax, repository } from './fixture.mjs'

const base = snapshot(sample)
const modify = (file, body, input = base) => ({ ...input, sources: { ...input.sources, [file]:body } })
const extend = body => modify('src/orders/probe.ts', body)
const ledger = "import { stock } from '../ledger/index.ts'\n"
const rules = model => model.diagnostics.map(d => d.rule)
const good = compile(base)
const bad = modify(checkout,direct)
const unknown = modify(checkout,uncertain)

test('sample runs, retries, rejects conflicting quantities, releases only once', async () => {
  const { browse, submit, withdraw } = await import('../../examples/market/src/store/index.ts')
  assert.equal(browse('coffee').available,3)
  assert.equal(submit('a','coffee',2).status,'pending')
  assert.equal(submit('a','coffee',2).status,'pending')
  assert.equal(browse('coffee').available,1)
  assert.throws(()=>submit('a','coffee',1),/Conflicting/)
  assert.equal(submit('b','coffee',2).status,'out_of_stock')
  assert(!withdraw('b'))
  assert(withdraw('a'))
  assert(!withdraw('a'))
  assert.equal(browse('coffee').available,3)
})
test('neutral scan and non-authoritative draft work without a policy', () => {
  const facts = extract(base.sources)
  assert.deepEqual(draft(facts,base.sources),JSON.parse(base.policy))
  assert.throws(()=>compile({...base, policy:undefined},facts),/missing policy/)
  const ambiguous = draft(extract(bad.sources),bad.sources)
  assert.equal(ambiguous.entities.stock.owner,null)
})
test('real calls, no internal calls on map, same source evidence survives projection', () => {
  assert.equal(verdict(good).exit,0)
  assert(good.counts.internalCalls > 0)
  assert(good.edges.every(e=>e.from!==e.to))
  const calls = good.edges.flatMap(e=>e.evidence).filter(x=>x.kind==='call')
  assert.equal(calls.length+good.counts.internalCalls,good.facts.calls.length)
  assert(good.facts.calls.some(x=>x.from.endsWith('#reserve')&&x.to.endsWith('#hold')))
  assert(good.modules.every(x=>x.note.state==='current'))
  assert.deepEqual(good,compile(base))
})
test('same import, new mutation is checked independently of module access', () => {
  const m = compile(modify(catalog,readWrite))
  assert.deepEqual(rules(m),['OWNER_WRITE'])
  assert.equal(m.diagnostics[0].line,6)
  assert.equal(m.diagnostics[0].column,3)
})
test('immutable chain, renamed reexport, namespace, bracket and optional call', () => {
  const input = extend(`import { counts as items } from './barrel.ts'
import * as db from '../ledger/index.ts'
const ref = items
const last = (ref as Map<string, number>)!
last['set']?.('x', 1)
db.stock.delete('x')
db['stock'].clear()`)
  const m = compile(modify('src/orders/barrel.ts',"export {stock as counts} from '../ledger/index.ts'",input))
  assert.deepEqual(m.diagnostics.map(x=>[x.rule,x.line]),[5,6,7].map(i=>['OWNER_WRITE',i]))
})
test('comments, shadows, unrelated Maps, reads and local reassignment of copies', () => {
  const m = compile(extend(ledger+`// stock.clear()
const message = 'stock.set("a", 1)'
function test(stock: Map<string, number>) { stock.set('none',0) }
const copy = stock.get('tea')
if (stock.size > 0 && stock.has('tea')) new Map().clear()`))
  assert.deepEqual(m.diagnostics,[])
})
test('dynamic access, mutable aliases, escaped references and unbound methods block', () => {
  const m = compile(extend(ledger+`const key = 'set'
stock[key]('tea', 0)
let ref = stock
const copy = { stock }
const other = stock.get
const value = Reflect.get(stock,'clear')
stock.forEach((_value,_key,map)=>map.clear())`))
  assert.deepEqual(m.diagnostics.map(x=>x.line),[3,4,5,6,7,8])
  assert.equal(m.diagnostics[0].rule,'OWNER_WRITE')
  assert(m.diagnostics.slice(1).every(x=>x.rule==='UNCERTAIN' && x.status==='unknown'))
  assert.equal(verdict(m).exit,1)
})
test('unresolved imports, namespace escape and dynamic import fail closed', () => {
  const m = compile(extend(`import * as data from '../ledger/index.ts'
const ref = data
const a = import('../inventory/index.ts')
import { broken } from './missing.ts'`))
  for (const line of [2,3,4]) assert(m.diagnostics.some(x=>x.line===line && x.rule==='UNRESOLVED'))
})
test('private helper is unavailable to other modules even through a barrel', () => {
  const m = compile(extend("export { hold as reserve } from '../inventory/balance.ts'"))
  assert.deepEqual(rules(m),['PRIVATE_ENTRY'])
  assert.equal(m.diagnostics[0].status,'violation')
})
test('broken policy, duplicate ownership, missing entry and new unowned directories', () => {
  for (const text of ['', '{}', base.policy.replace('src/store','src/catalog'), base.policy.replace('"owner":','"notOwner":')])
    assert.throws(()=>compile({...base,policy:text},good.facts))
  const missing = compile({...base,policy:base.policy.replace('reserve','nothing')},good.facts)
  assert.deepEqual(rules(missing),['ENTRY','PRIVATE_ENTRY'])
  assert.deepEqual(rules(compile(modify('src/new/util.ts','export const x = 1'))),['UNOWNED'])
  assert.deepEqual(rules(compile({...base,policy:base.policy.replace('#stock','#absent')},good.facts)),['BINDING'])
})
test('declared owner module and symbol can be renamed without parser changes', () => {
  const rename = s => s.replaceAll('inventory','warehouse').replaceAll('stock','units')
  const m = compile({ ...bad, policy:rename(bad.policy),sources:JSON.parse(rename(JSON.stringify(bad.sources))) })
  assert.deepEqual(rules(m),['OWNER_WRITE'])
  assert.match(route(m,'units','reserve'),/ONLY via warehouse/)
})
test('policy-only merge cannot hide debt, deletion or broken proposal', () => {
  for (const policy of [relax(base.policy),undefined,'{']) {
    const m = review(bad,{...bad,policy})
    assert.equal(verdict(m).exit,1)
    assert.equal(m.pr.policy.requiresApproval,true)
    assert.equal(m.pr.retained.length,1)
    assert.equal(m.pr.patches.length,0)
    assert.equal(m.pr.retained[0].line,9)
    if (policy?.endsWith('\n')) assert.deepEqual(m.pr.policy.candidate,[])
    else assert(m.pr.policy.error)
  }
})
test('policy review cannot be bypassed with green code', () => {
  const m = review(base,{...base,policy:relax(base.policy)})
  assert.equal(verdict(m).exit,3)
  assert(m.pr.policy.requiresApproval)
  assert.equal(m.pr.retained.length,0)
})
test('PR retains moved finding, shows additions and removals; source diff is real', () => {
  const m = review(base,bad)
  assert.equal(m.pr.added[0].rule,'OWNER_WRITE')
  assert(m.pr.patches[0].hunks[0].lines.some(l=>l.startsWith('+')&&l.includes('stock.set')))
  const moved = review(bad,modify(checkout,'\n'+direct))
  assert.equal(moved.pr.retained[0].line,10)
  const fixed = review(bad,base)
  assert.equal(verdict(fixed).exit,0)
  assert.equal(fixed.pr.fixed.length,1)
})
test('commentary expires on an internal-only edit and cannot be refreshed by the PR', () => {
  const change = modify(checkout,normal+'// review this change\n')
  const next = compile(change)
  assert.equal(next.modules.find(x=>x.id==='orders').note.state,'stale')
  assert.equal(next.modules.filter(x=>x.note.state==='stale').length,1)
  const guide = JSON.parse(base.guide)
  guide.orders.digest=next.modules.find(x=>x.id==='orders').digest
  const updated = {...change,guide:json(guide)}
  assert.equal(compile(updated).modules.find(x=>x.id==='orders').note.state,'current')
  const m = review(base,updated)
  assert.equal(m.modules.find(x=>x.id==='orders').note.state,'stale')
  assert(!JSON.stringify(m).includes(guide.orders.text))
})
test('navigation resolves calls, entry and write; violations are not suppressed', () => {
  assert.match(route(good,'stock','release'),/release → restore src\/inventory\/balance.ts:15/)
  assert.match(route(good,'stock','reserve'),/CALL src\/orders\/checkout.ts:7/)
  assert.match(route(compile(unknown),'stock'),/UNCERTAIN/)
  assert.throws(()=>route(good,'stock','hold'),/Unknown/)
  assert.throws(()=>route(good,'alien'),/Unknown/)
})
test('hostile source remains inert inside standalone HTML', () => {
  const text = '</script><script>throw 7</script>'
  const html = render(compile(modify(checkout,normal+'// '+text)))
  assert(!html.includes(text))
  assert(!html.includes('<script src='))
})
test('git snapshots below root ignore working tree changes and fail on symlinks', () => {
  const out = path.join(root,'output')
  mkdirSync(out,{recursive:true})
  const temp = mkdtempSync(path.join(out,'test-'))
  try {
    const {git,commit} = repository(temp)
    git('add','.')
    const sub = path.join(temp,'examples/market')
    mkdirSync(sub,{recursive:true})
    for (const file of ['src','invaria.json','guide.json']) git('mv',file,'examples/market/'+file)
    const rev=commit('before')
    writeFileSync(path.join(sub,checkout),direct)
    assert.equal(snapshot(sub,rev).digest,base.digest)
    assert.notEqual(snapshot(sub).digest,base.digest)
    symlinkSync('index.ts',path.join(sub,'src/store/link.ts'))
    assert.throws(()=>snapshot(sub),/symbolic/)
    assert.throws(()=>snapshot(sub,commit('link')),/Git entry/)
    assert.throws(()=>snapshot(sub,'missing'))
  } finally { rmSync(temp,{recursive:true}) }
})
test('PR CLI refuses missing base, unknown flags and bad revisions', () => {
  for (const args of [['pr'],['pr','--base','not-found'],['pr','--base','HEAD','--approve'],['pr','--base','']]) {
    const p = spawnSync(process.execPath,['compiler/cli.mjs',...args,'--root',sample],{cwd:root,encoding:'utf8'})
    assert.equal(p.status,2)
    assert.equal(JSON.parse(p.stderr).status,'error')
  }
})
test('namespace re-exports cannot hide dynamic keys or renamed writes', () => {
  const input = extend(`import {data, shelf} from './barrel.ts'
const key = 'stock'
data[key].clear()
shelf['count'].delete('x')`)
  const barrel = "export * as data from '../ledger/index.ts'; export * as shelf from './other.ts'"
  const m = compile(modify('src/orders/other.ts',"export {stock as count} from '../ledger/index.ts'",
    modify('src/orders/barrel.ts',barrel,input)))
  assert.deepEqual(rules(m),['OWNER_WRITE','OWNER_WRITE'])
})
test('resolved namespace entry is legal while the private one is blocked', () => {
  const m = compile(extend(`import * as api from '../inventory/index.ts'
import * as internals from '../inventory/balance.ts'
api.reserve('a','b',1)
internals.hold('b',1)`))
  assert.deepEqual(rules(m),['PRIVATE_ENTRY'])
  assert.equal(m.diagnostics[0].line,2)
})
test('returning the mutable receiver from an owner cannot leak the store', () => {
  const file='src/inventory/balance.ts'
  const change=base.sources[file].replace('  stock.set(sku, available', '  return stock.set(sku, available')
  const m=compile(modify(file,change))
  assert.deepEqual(rules(m),['UNCERTAIN'])
})
test('an unchecked compiler directive cannot suppress evidence', () => {
  const m=compile(extend('// @ts-nocheck\n'+ledger+"stock['missing']()"))
  assert(rules(m).includes('UNRESOLVED'))
  assert.equal(verdict(m).exit,1)
})
test('route caps unexpectedly long implementations, preserving full coordinates', () => {
  const file='src/inventory/index.ts'
  const change=base.sources[file].replace('  const previous', '  // extra\n'.repeat(100)+'  const previous')
  const text=route(compile(modify(file,change)),'stock','reserve')
  assert.match(text,/ENTRY src\/inventory\/index.ts:5-112/)
  assert(text.split('\n').length<24)
  assert.match(text,/WRITE via reserve → hold/)
})
test('explicit working tree comparison rejects stale route artifacts', t => {
  const out = path.join(root,'output')
  mkdirSync(out,{recursive:true})
  const dir = mkdtempSync(path.join(out,'stale-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  const model = path.join(dir,'model.json')
  const run = () => spawnSync(process.execPath,['compiler/cli.mjs','route','stock','reserve','--root',sample,'--model',model],
    {cwd:root,encoding:'utf8'})
  writeFileSync(model,json(good))
  assert.equal(run().status,0)
  writeFileSync(model,json({...good,digest:'stale'}))
  const p = run()
  assert.equal(p.status,2)
  assert.match(p.stderr,/Stale model/)
  assert.equal(p.stdout,'')
})

test('route --model runs from a four-file reader without npm dependencies or adapters', t => {
  const dir=mkdtempSync(path.join(tmpdir(),'invaria-reader-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  for (const file of ['cli.mjs','snapshot.mjs','route.mjs','verdict.mjs'])
    copyFileSync(path.join(root,'compiler',file),path.join(dir,file))
  writeFileSync(path.join(dir,'model.json'),json(good))
  const p=spawnSync(process.execPath,['cli.mjs','route','stock','reserve','--model','model.json'],
    {cwd:dir,env:{ ...process.env, NODE_PATH:'',PATH:'' },encoding:'utf8'})
  assert.equal(p.status,0,p.stderr)
  assert.equal(p.stdout,route(good,'stock','reserve'))
})
