import {test} from 'node:test'
import assert from 'node:assert/strict'
import {compile} from '../model.mjs'
import {review,verdict} from '../pr.mjs'
import {reviewExtractor} from '../facts.mjs'
import {navigatorFor} from '../query.mjs'
import {fixture} from './boundary-cases.mjs'
import {table} from './jdbc-cases.mjs'
import {cases,file,probes,stable,connection,specimen,sites} from './drizzle-cases.mjs'
import * as audit from './drizzle-audit.mjs'
import {connection as knex} from './knex-cases.mjs'

const input=fixture('sqlalchemy').input
const extract=reviewExtractor()
const change=(text,more={})=>({...input,sources:{...input.sources,[file]:text,...more}})
function run(text,analysis=input.analysis,more){
  const source=change(text,more)
  return compile({...source,analysis},extract(source.sources,analysis,source.sourceRoots))
}
const model=run(probes),native=run(stable)
test('Drizzle · each assimilation runs independently, a shared result promise does not',()=>{
  for(const rows of [audit.cases,audit.separate])audit.verify(run(audit.source(false,rows)),rows)
})
test('Knex and Drizzle · a second SQLite file cannot claim the inventory binding',()=>{
  const second='src/catalog/knex.ts'
  const query=knex+"export async function write(){await db('warehouse_stock').update({quantity:7})}"
  const text=connection+specimen({id:'external',body:'db.delete(stock).run()'})
  const both=run(text,undefined,{[second]:query})
  assert.deepEqual(both.diagnostics.map(d=>d.rule),['OWNER_WRITE','OWNER_WRITE'])
  const dual=run(text,undefined,{[second]:query.replace('warehouse.db','archive.db')})
  assert.deepEqual(dual.diagnostics.filter(d=>d.rule==='OWNER_WRITE').map(d=>d.file),[file])
  assert(dual.diagnostics.some(d=>d.file===second&&d.message.includes('Multiple SQLite')))
  assert(!dual.facts.accesses.some(a=>a.file===second))
})
for(const c of cases)test('Drizzle · '+c.id+' → '+c.expect,()=>{
  const {kind,issues,effects}=sites(model,c.id,file)
  assert.equal(kind,c.expect,JSON.stringify(issues))
  assert.deepEqual(sites(native,c.id,file),{kind,issues,effects})
  if(kind==='review'){
    assert(issues.length&&issues.every(d=>d.rule==='UNRESOLVED'&&d.status==='unknown'))
    assert.deepEqual(effects,[])
    return
  }
  assert.deepEqual(issues.map(d=>d.rule),kind==='write'?['OWNER_WRITE']:[])
  assert.equal(effects.length,kind==='none'?0:1)
  for(const a of effects){
    assert.equal(a.binding,table)
    assert.equal(a.database,'warehouse.db')
    assert.equal(a.method,c.operation)
    assert.equal(a.proof.kind,'framework')
    assert.match(a.proof.detail,/^Drizzle · /)
    assert.equal(a.proof.origin.file,file)
    if(kind==='write'){
      assert.deepEqual(issues[0].proof,a.proof)
      assert.deepEqual([a.file,a.line,a.column],[file,issues[0].line,issues[0].column])
    }
  }
})
const action=id=>specimen(cases.find(c=>c.id===id))
function rejected(source,analysis){
  const m=run(source,analysis)
  assert(m.diagnostics.some(d=>d.status==='unknown'),source+' '+JSON.stringify(m.diagnostics))
  return m
}
function unresolved(body){
  const m=rejected(connection+specimen({id:'opaque',body}))
  assert(!m.facts.accesses.some(a=>a.file===file),body)
}

test('Drizzle · consent stays with the owner across the same-source read, direct write, repair and policy-only PR',()=>{
  const before=change(connection+action('find')),after=change(connection+action('direct'))
  const direct=review(before,after),issue=direct.diagnostics[0]
  assert.equal(verdict(run(before.sources[file])).exit,0)
  assert.equal(verdict(direct).exit,1)
  assert.deepEqual([issue.rule,issue.file,issue.line,issue.column],['OWNER_WRITE',file,11,38])
  const repair=review(after,before)
  assert.equal(verdict(repair).exit,0)
  assert.deepEqual(repair.pr.fixed.map(d=>d.id),[issue.id])
  const dynamic=review(before,change(connection+action('rawDynamic')))
  assert.equal(verdict(dynamic).exit,1)
  assert(dynamic.diagnostics.every(d=>d.status==='unknown'))
  const policy=JSON.parse(input.policy)
  policy.modules.inventory=[policy.modules.inventory,policy.modules.catalog]
  delete policy.modules.catalog
  const edit=review(after,{...after,policy:JSON.stringify(policy)})
  assert.deepEqual(edit.pr.policy.candidate,[])
  assert(edit.pr.policy.requiresApproval)
  assert.equal(verdict(edit).exit,1)
  assert.deepEqual(edit.pr.retained.map(d=>d.id),[issue.id])
  const references=navigatorFor(edit).refs({target:'stock',kind:'write',module:'catalog'})
  assert.equal(references.total,1)
  assert.deepEqual(references.rows[0].findings,[issue.id])
})

test('Drizzle · effect belongs to the actual transaction callback and direct submission line',()=>{
  const tx=model.facts.calls.filter(c=>c.from===file+'#rollback')
  assert.equal(tx.length,1)
  assert.equal(tx[0].proof.detail,'Drizzle · transaction')
  const [a]=sites(model,'rollback',file).effects
  assert.equal(a.from,tx[0].to)
  assert.match(probes.split('\n')[a.line-1].slice(a.column-1),/^run\(/)
  assert.equal(model.diagnostics.filter(d=>d.file!==file).length,0)
})

test('Drizzle · named schema re-export and driver aliases retain the original table location',()=>{
  const schema='src/ledger/schema.ts'
  const text=connection.replace(/const stock=[\s\S]*?\n\}\)/,"import {goods as stock} from '../ledger/schema.ts'")
    .replace('import {drizzle}', 'import {drizzle as open}').replace('const db=drizzle','const drizzle=open\nconst db=drizzle')
  const declaration=connection.slice(connection.indexOf('import {sqliteTable'),connection.indexOf('const db='))
    .replace('const stock=','export const goods=')
  const m=run(text+action('direct'),undefined,{[schema]:declaration})
  assert.deepEqual(m.diagnostics.map(d=>d.rule),['OWNER_WRITE'])
  assert.equal(m.diagnostics[0].proof.origin.file,schema)
})

test('Drizzle · only literal SQLite drivers and connections provide evidence',()=>{
  const client="import {DatabaseSync} from 'node:sqlite'\nconst client=new DatabaseSync('warehouse.db')\n"
  const shorthand=run(client+connection.replace("drizzle('warehouse.db')","drizzle({client})")+action('direct'))
  assert.deepEqual(shorthand.diagnostics.map(d=>d.rule),['OWNER_WRITE'])
  for(const init of ["drizzle({connection:'./warehouse.db'})","drizzle({connection:{path:'warehouse.db'}})",
    "drizzle({client:new DatabaseSync('warehouse.db')})"]){
    const m=run("import {DatabaseSync} from 'node:sqlite'\n"+connection.replace("drizzle('warehouse.db')",init)+action('direct'))
    assert.deepEqual(m.diagnostics.map(d=>d.rule),['OWNER_WRITE'])
  }
  for(const source of [
    connection.replace('warehouse.db','foreign.db'),connection.replace('warehouse_stock','warehouse_stock_old'),
    connection.replace('warehouse.db','../warehouse.db'),connection.replace("drizzle('warehouse.db')","drizzle({client:{} as any})"),
    connection.replace("drizzle('warehouse.db')","drizzle({connection:'warehouse.db',logger:true})"),
    connection.replace('const db','export const db'),connection+'\nexport {db}',
    connection.replace('const db','let db'),connection.replace('drizzle-orm/node-sqlite','drizzle-orm/mysql2')
  ])rejected(source+action('direct'))
  rejected(connection+action('direct'),JSON.stringify({ecmascript:{paths:{'drizzle-orm/*':['src/fake/*']}}}))
})

test('Drizzle · imported types, assertions and shadowed receivers alone cannot prove a write',()=>{
  for(const body of [
    "const db:any={};db.update(stock).set({quantity:9}).run()",
    "db.update({} as typeof stock).set({quantity:9}).run()",
    "db.run(command as 'SELECT 1')",
    "const select=(s:string)=>s;db.run(select(command))",
    "const fake:any={};Reflect.apply(db.update,fake,[stock]).set({quantity:9}).run()",
    "const Reflect:any={};Reflect.apply(db.delete,db,[stock]).run()",
    "const Promise={resolve(_:unknown){}};Promise.resolve(db.delete(stock))",
    "const q=db.delete(stock);(q as any).run=()=>{};q.run()",
    "const local=(tx:any)=>tx.delete(stock).run();db.transaction(local)",
    "db.transaction(tx=>{tx={} as any;tx.delete(stock).run()})",
    "db.transaction(async tx=>tx.delete(stock).run())",
    "await (db as any)[group as 'update'](stock).set({quantity:9})"
  ])unresolved(body)
  rejected(`import type {NodeSQLiteDatabase} from 'drizzle-orm/node-sqlite'
  declare function obtain():NodeSQLiteDatabase
  export function injected(){obtain().run("UPDATE warehouse_stock SET quantity=0")}`)
})

test('Drizzle · nested committed writes and multiple executions survive unresolved outer expressions',()=>{
  for(const id of ['computed','rawDynamic','unsafeFragment'])
    assert.equal(sites(model,id,file).issues.length,1,id)
  const nested=run(connection+specimen({id:'nested',body:`(db as any)[group](stock).set({quantity:db.delete(stock).run()}).run()`}))
  assert.deepEqual(nested.diagnostics.map(d=>d.rule),['UNRESOLVED','OWNER_WRITE'])
  const text=connection+specimen({id:'extra',body:`const stmt=db.update(stock).set({quantity:3}).prepare()
  stmt.run()
  stmt.run()
  db.run((db.delete(stock).run(),command))`})
  const m=run(text)
  assert(m.diagnostics.some(d=>d.status==='unknown'))
  assert.deepEqual(m.facts.accesses.filter(a=>a.file===file).map(a=>a.method),['UPDATE','UPDATE','DELETE'])
  assert.equal(m.diagnostics.filter(d=>d.rule==='OWNER_WRITE').length,3)
})
