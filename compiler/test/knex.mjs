import {test} from 'node:test'
import assert from 'node:assert/strict'
import {compile} from '../model.mjs'
import {reviewExtractor} from '../facts.mjs'
import {fixture} from './boundary-cases.mjs'
import {table} from './jdbc-cases.mjs'
import {cases,file,probes,sites,connection,specimen} from './knex-cases.mjs'

const input=fixture('sqlalchemy').input
const extract=reviewExtractor()
function run(text,overrides={}) {
  const sources={...input.sources,[file]:text}
  return compile({...input,sources,...overrides},extract(sources,overrides.analysis??input.analysis,input.sourceRoots))
}
const model=run(probes)
for(const c of cases)test('Knex '+c.id+' → '+c.expect,()=>{
  const {kind,issues,effects}=sites(model,c.id,file)
  assert.equal(kind,c.expect,JSON.stringify(issues))
  if(kind==='review'){
    assert(issues.length)
    assert(issues.every(d=>d.rule==='UNRESOLVED'&&d.status==='unknown'))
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
    assert.match(a.proof.detail,/^Knex · /)
    assert.equal(a.proof.origin.file,file)
    if(kind==='write'){
      assert.deepEqual(issues[0].proof,a.proof)
      assert.deepEqual([a.file,a.line,a.column],[file,issues[0].line,issues[0].column])
    }
  }
})
const action=specimen(cases.find(c=>c.id==='direct'))
function review(source,options){
  const m=run(source,options)
  assert(m.diagnostics.some(d=>d.status==='unknown'),source+' '+JSON.stringify(m.diagnostics))
  return m
}
test('driver, database, constructor and physical table are separate evidence',()=>{
  for(const text of [
    connection.replace('better-sqlite3','pg'),connection.replace('warehouse.db','audit.db'),
    connection.replace("filename:'warehouse.db'","filename:('warehouse.db' as string).trim()"),
    connection.replace('client:',"wrapIdentifier:()=>'',client:"),
    connection.replace('client:',"...{},client:"),
    connection.replace('const db','export const db'),connection+'\nexport {db}',
    connection.replace("import create","import {knex as create}"),
    connection.replace("import create","import * as create"),
    connection.replace("const db=create","const init=()=>create\nconst db=init()")
  ])review(text+action)
  review(connection+action.replace('warehouse_stock','warehouse_stock_old'))
  review(connection+action,{analysis:JSON.stringify({ecmascript:{paths:{knex:['src/custom.ts']}}})})
})
test('a default alias and a literal filename preserve identity',()=>{
  const text=connection.replace('import create','import {default as init}')
    .replace('const db=create','const create=init\nconst db=create').replace('warehouse.db','./warehouse.db')
  const m=run(text+action)
  assert.deepEqual(m.diagnostics.map(d=>d.rule),['OWNER_WRITE'])
})
test('an annotation, computed assertion or injected shadow cannot prove a Knex client',()=>{
  const m=review(`import type {Knex} from 'knex'
export async function invoke(db:Knex){ await db('warehouse_stock').del() }`)
  assert(!m.facts.accesses.some(a=>a.file===file))
  for(const body of [
    "const db:any=external;await db('warehouse_stock').del()",
    "await db(group as 'warehouse_stock').delete()",
    "await db.raw(sqlText as 'DELETE FROM warehouse_stock')",
    "await db('warehouse_stock')[group as 'delete']()",
    "const q=db('warehouse_stock');(q as any).then=()=>{};await q"
  ]){
    const m=review(connection+'declare const external:any\n'+specimen({id:'shadow',body}))
    assert(!m.facts.accesses.some(a=>a.file===file),body)
  }
})
test('reflective forwarding and promise assimilation require concrete receivers',()=>{
  for(const body of [
    "const other={} as any;await Reflect.apply(db.raw,other,['DELETE FROM warehouse_stock'])",
    "const send=db.raw;const saved=send;await send.call(db,'DELETE FROM warehouse_stock')",
    "const Reflect:any={apply(){}};await Reflect.apply(db.raw,db,['DELETE FROM warehouse_stock'])",
    "const Promise={resolve(_:unknown){}};Promise.resolve(db('warehouse_stock').del())",
    "const tx=async (trx:any)=>trx(group).update({quantity:1});await db.transaction(tx)",
    "await db.transaction(async trx=>{trx={} as any;await trx('warehouse_stock').del()})",
    "await db.transaction(async trx=>{(globalThis as any).saved=trx})",
    "const q=db('warehouse_stock').del();const f=()=>q;await f()"
  ]){
    const m=review(connection+specimen({id:'changed',body}))
    assert(!m.facts.accesses.some(a=>a.file===file),body)
  }
})
test('a transaction write belongs to the callback and carries an actual call edge',()=>{
  const tx=model.facts.calls.filter(c=>c.from===file+'#transactionReturn')
  assert.equal(tx.length,1)
  assert.equal(tx[0].proof.detail,'Knex · transaction')
  const [a]=sites(model,'transactionReturn',file).effects
  assert.equal(a.from,tx[0].to)
  assert.match(probes.split('\n')[a.line-1].slice(a.column-1),/^decrement/)
  assert.equal(model.diagnostics.filter(d=>d.file!==file).length,0)
})

test('one dynamic chain yields one review and cannot mask a second receiver or nested write',()=>{
  const m=run(connection+specimen({id:'two',body:`await db(group).where('sku','tea').delete()
  await db(group).update('quantity',9)
  await db('warehouse_stock').where('sku','tea').decrement('quantity',1)`}))
  assert.deepEqual(m.diagnostics.map(d=>d.rule),['UNRESOLVED','UNRESOLVED','OWNER_WRITE'])
  const extra=run(connection+specimen({id:'other',body:`await db(group).where('sku','tea').update({quantity:Number(await db(group).select('quantity'))})`}))
  assert.deepEqual(extra.diagnostics.map(d=>d.rule),['UNRESOLVED','UNRESOLVED'])
})
