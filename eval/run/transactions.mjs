// Supplemental M1 state checks. Same action distribution as the historical suite.
// Policy, role and decision changes operate on actual signed claims in both databases.
import assert from 'node:assert/strict'
import { generateKeyPairSync, createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const base=new URL('.',pathToFileURL(process.env.CANDIDATE))
const {catalog,execute}=await import(new URL('commands.mjs',base))
const fc=createRequire(join(process.env.MAIN,'package.json'))('fast-check')
const actions=['body','signature','rename','remove','restore','client','trivia','syntax','plugin','plugin',
  'decision','decision','undo','variant','rule','fault','fault','alias']
const distribution=fc.array(fc.record({action:fc.constantFrom(...actions),value:fc.integer({min:0,max:9})}),
  {minLength:2,maxLength:12})
const floor=mkdtempSync(join(tmpdir(),'invaria-m1-events-'))
const access=new URL('index/store.mjs',base).href
const keys={}
const principals={}
for (const role of ['analyst','reviewer']) {
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  principals[role]={role,publicKey:publicKey.export({format:'der',type:'spki'}).toString('base64')}
  keys[role]=join(floor,role+'.pem')
  writeFileSync(keys[role],privateKey.export({format:'pem',type:'pkcs8'}),{mode:0o600,flag:'wx'})
}
const digest=s=>createHash('sha256').update(s).digest('hex')
const client='src/orders/run.ts'
const target='src/ledger/map.ts'
const source=(value=0,parameter='x:string')=>"import {stock} from '../ledger/map.ts'\n"+
  'export function run('+parameter+'){stock.set(x,'+value+')}'
const stock='export const stock=new Map()'
const tables=['files','symbols','links','changes','claims','dependencies','events','head']
const previous=JSON.parse(readFileSync(process.argv[2],'utf8'))

function db(state,fn,readOnly=true) {
  const sql=new DatabaseSync(join(state,'index.sqlite'),{readOnly})
  try { return fn(sql) } finally { sql.close() }
}
function snapshot(state) {
  return db(state,s=>{
    assert.equal(s.prepare('PRAGMA foreign_key_check').get(),undefined)
    return digest(JSON.stringify(tables.map(name=>s.prepare('SELECT * FROM '+name+' ORDER BY 1,2').all())))
  })
}

async function sequence(steps,stats,stress) {
  const temp=mkdtempSync(join(floor,'case-'))
  const root=join(temp,'tree'), policy=join(temp,'trusted.json')
  const states=['inc','full'].map(name=>join(temp,name))
  for (const dir of ['orders','ledger','stock']) mkdirSync(join(root,'src',dir),{recursive:true})
  const put=(file,text)=>text===null ? rmSync(join(root,file),{force:true}) : writeFileSync(join(root,file),text)
  const rules={schema:4,domain:'src/**',modules:{orders:'src/orders',ledger:'src/ledger',owner:'src/stock'},
    entities:{stock:{binding:target+'#stock',owner:'owner'}},principals,
    rules:[{id:'write',kind:'ownerWrite',entity:'stock'}]}
  let code=source(), view, serial=0
  put(client,code)
  put(target,stock)
  put('src/stock/api.ts','export const count=0')
  function invoke(i,cmd,args={}) {
    return execute(catalog.find(t=>t.name===cmd),{...args,state:states[i]},root)
  }
  async function both(cmd,args={}) {
    const a=await invoke(0,cmd,args)
    const b=await invoke(1,cmd,args)
    assert.deepEqual(a,b)
    return a
  }
  function compare() {
    assert.equal(snapshot(states[0]),snapshot(states[1]))
    stats.comparisons++
  }
  async function checkpoint() {
    writeFileSync(policy,JSON.stringify(rules),{mode:0o600})
    const {parsed,...a}=await invoke(0,'sync',{policy})
    const {parsed:all,...b}=await invoke(1,'sync',{policy,full:true})
    assert.deepEqual(a,b)
    assert(parsed<=all)
    if (a.view===view) assert.equal(parsed,0)
    view=a.view
    compare()
    await both('queue',{view})
    const {check,graph}=await both('export',{view})
    assert.equal(check.truth,graph.edges.some(e=>e.kind==='write')?'FALSE':'UNKNOWN')
  }
  async function fault(table,op,fn) {
    const before=snapshot(states[0])
    const command=sql=>db(states[0],s=>s.exec(sql),false)
    command("CREATE TRIGGER trial_abort AFTER "+op+" ON "+table+" BEGIN SELECT RAISE(ABORT,'trial fault'); END")
    try { await assert.rejects(fn(),/trial fault/) }
    finally { command('DROP TRIGGER trial_abort') }
    assert.equal(snapshot(states[0]),before)
    stats.abort[table]++
  }
  async function event(kind,data,diagnostics=[]) {
    const args={...data,'expect-view':view,key:keys[kind==='submit'?'analyst':'reviewer'],request:'req-'+serial++}
    for (const table of diagnostics) {
      await fault(table,table==='claims' && kind!=='submit'?'UPDATE':'INSERT',()=>invoke(0,'claim '+kind,args))
    }
    const result=await both('claim '+kind,args)
    view=result.view
    stats.events[kind]++
    compare()
    return result.receipt.ids[0]
  }
  async function submit(diagnostics) {
    const {items}=await invoke(0,'queue',{view})
    const task=items.find(t=>t.file===client && t.name==='run' && t.status==='open' && t.site[0]==='call')
    if (!task) return
    const {template}=await invoke(0,'task',{view,id:task.id})
    const claim={...template,condition:'When run receives the key',reason:'Mechanism exercise of a direct Map write'}
    return event('submit',{batch:[claim]},diagnostics)
  }
  try {
    await checkpoint()
    const id=await submit(stress?['claims','dependencies','events','head']:[])
    assert(id)
    await event('approve',{id,reason:'Test-only independent signature'},stress?['claims','events','head']:[])
    if (stress) {
      const before=snapshot(states[0])
      put(client,source(1000))
      const crash=spawnSync(process.execPath,['--input-type=module','-e',
        "import {access} from '"+access+"';await access(process.argv[1],{state:process.argv[2]},'sync',()=>process.exit(73))",
        root,states[0]])
      assert.equal(crash.status,73,String(crash.stderr))
      assert.equal(snapshot(states[0]),before)
      put(client,code)
      stats.processExitRollback++
      await checkpoint()
    }
    for (const {action,value:n} of steps) {
      switch (action) {
        case 'body': code=source(n); break
        case 'signature': code=source(n,'x:string, y?:number'); break
        case 'client': code=source(n+1); break
        case 'trivia': code='// shift '+n+'\n'+code; break
        case 'alias': code=source(n).replace('../ledger/map.ts','@ledger/map'); break
        case 'rename': put('src/stock/other.ts',n%2?stock:null); break
        case 'remove': put(target,null); break
        case 'restore': put(target,stock); code=source(); break
        case 'syntax': code='export function run('; break
        case 'plugin': rules.principals=n%2?{analyst:principals.analyst}:principals; break
        case 'rule': rules.entities.stock.owner=n%2?'owner':'ledger'; break
        case 'variant': rules.requiredVariants=n%2?['default']:['default','other']; break
        case 'decision': {
          if (!rules.principals.reviewer) break
          const id=await submit()
          if (id) await event(n%4?'approve':'reject',{id,reason:'Exercise authorization transitions'})
          break
        }
        case 'undo': {
          const active=(await invoke(0,'claim list',{view,limit:50})).items.find(c=>c.active)
          if (active) await event('revoke',{id:active.id,reason:'Withdraw the accepted witness'})
          break
        }
        case 'fault': {
          put('src/stock/probe.ts',"import 'node:fs'\nexport const probe=42")
          const table=['files','symbols','links','changes','head'][n%5]
          await fault(table,'INSERT',()=>invoke(0,'sync'))
          put('src/stock/probe.ts',null)
          stats.rollbacks++
          break
        }
      }
      put(client,code)
      await checkpoint()
      stats.steps++
    }
  } finally { rmSync(temp,{recursive:true,force:true}) }
}

const rows=[]
try {
  for (const {seed,general} of previous) {
    if (process.argv[3] && Number(process.argv[3])!==seed) continue
    const stats={seed,sequences:0,steps:0,comparisons:0,rollbacks:0,processExitRollback:0,
      abort:Object.fromEntries(tables.map(n=>[n,0])),events:{submit:0,approve:0,reject:0,revoke:0}}
    await fc.assert(fc.asyncProperty(distribution,async steps=>{
      await sequence(steps,stats,stats.sequences===0)
      stats.sequences++
    }),{seed,numRuns:general.sequences,endOnFailure:true})
    assert.equal(stats.steps,general.steps)
    assert.equal(stats.rollbacks,general.rollbacks)
    assert(Object.values(stats.abort).every(n=>n>0))
    rows.push(stats)
    console.error(seed,stats.steps,stats.comparisons)
  }
  assert.equal(rows.length,process.argv[3]?1:11)
  console.log(JSON.stringify(rows,null,2))
} finally { rmSync(floor,{recursive:true,force:true}) }
