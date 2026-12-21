// Keep the original probes immutable. Repeated submissions need an oracle
// counting each SQL step and each committed trigger, not just a final balance.
import assert from 'node:assert/strict'
import {connection,file,specimen} from './drizzle-cases.mjs'

const stmt='db.update(stock).set({quantity:9})'
const step=(id,body,count=1,review=false)=>({id,body,count,review})
const twice=(id,submit)=>step(id,`const q=${stmt}
  ${submit}`,2)
export const cases=[
  twice('twiceAwait','await q; await q'),
  twice('parallel','await Promise.all([q,q])'),
  twice('thenAgain','await q.then(()=>{}); await q'),
  twice('recovery','await q.catch(()=>{}); await q.finally(()=>{})'),
  step('oncePromise',`const p=${stmt}.execute(); await p; await p`),
  step('twicePrepared',`const q=${stmt}.prepare(); q.run(); q.run()`,2),
  step('twicePending',`const q=${stmt}.prepare().execute(); q.sync(); await q`,2),
  step('reusedClosure',`const q=${stmt}; const write=async()=>q; await write(); await q`,2),
  step('rolledBack',`try{db.transaction(tx=>{tx.update(stock).set({quantity:9}).run();tx.rollback()})}catch{}`),
  step('reassigned',`let client=history; client=db; client.update(stock).set({quantity:9}).run()`,1,true),
  step('parameter',`const run=(client:typeof db)=>client.update(stock).set({quantity:9}).run()
  const alias=db; run(alias)`,1,true),
  step('differentThis',`Reflect.apply(history.update,db,[stock]).set({quantity:9}).run()`,1,true)
]
export const separate=[
  step('retained',stmt+'.run()'),
  step('elsewhere',"history.update(stock).set({quantity:6}).run()",1,true),
  step('elsewhereRaw',"history.run('UPDATE warehouse_stock SET quantity=4')",1,true)
]
export function source(native,rows){
  const prefix=connection+`const history=drizzle('archive.db')
export function closeHistory(){history.$client.close()}
`
  return (native?prefix.replace('drizzle-orm/node-sqlite','drizzle-orm/better-sqlite3'):prefix)+rows.map(specimen).join('')
}
export function verify(model,rows){
  return rows.map(({id,count,review})=>{
    const fn=model.facts.symbols.find(s=>s.id===file+'#'+id)
    const here=s=>s.file===file&&s.line>=fn.line&&s.line<=fn.end
    const issues=model.diagnostics.filter(here)
    const writes=model.facts.accesses.filter(here)
    assert.equal(writes.length,review?0:count,id)
    assert(writes.every(a=>a.kind==='write'&&a.method==='UPDATE'&&a.database==='warehouse.db'),id)
    const errors=issues.filter(d=>d.rule==='OWNER_WRITE')
    const pos=d=>[d.line,d.column]
    assert.deepEqual(errors.map(pos),writes.map(pos),id)
    assert.equal(new Set(errors.map(d=>d.id)).size,errors.length,id)
    if(review||id==='retained')assert(issues.some(d=>d.status==='unknown'),id)
    else assert.equal(issues.length,count,id)
    return {id,sites:writes.map(a=>[a.kind,a.method,...pos(a)]),gate:issues.map(d=>[d.rule,...pos(d)])}
  })
}

export function verifyExecution(row,native){
  const {id,sql,rows,remaining,archive}=row
  const expected=[...cases,...separate].find(c=>c.id===id)
  const steps=Array(expected.count).fill('UPDATE')
  const verbs=sql.map(s=>s.trim().split(/\s+/)[0].toUpperCase())
  const rollback=id==='rolledBack',other=id.startsWith('elsewhere')
  assert.deepEqual(verbs,rollback&&!native?['BEGIN',...steps,'ROLLBACK']:steps,id)
  assert.deepEqual(rows,other||rollback?[]:steps,id)
  assert.equal(remaining,other||rollback?12:9,id)
  assert.equal(archive,id==='elsewhereRaw'?4:other?6:12,id)
}
