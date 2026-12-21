import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { encode } from 'gpt-tokenizer/encoding/o200k_base'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { root } from './fixture.mjs'
import { snapshot,hash,json } from '../snapshot.mjs'
import { compile } from '../model.mjs'
import { review } from '../pr.mjs'
import { navigatorFor } from '../query.mjs'
import { variations } from './variations.mjs'
const sample=path.join(root,'examples/polyglot/hybrid')
const input=snapshot(sample)
const model=compile(input)
const terminal='src/orders/terminal.cs',py='src/orders/checkout.py'
function reader(t,m=model){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-reader-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  for(const f of ['cli','query','search','text-index','graph','dependencies','contracts','snapshot','verdict','route'])fs.copyFileSync(
    path.join(root,'compiler',f+'.mjs'),path.join(dir,f+'.mjs'))
  const text=json(m)
  fs.writeFileSync(path.join(dir,'model.json'),text)
  function run(...args){
    return spawnSync(process.execPath,['cli.mjs',...args,'--model','model.json','--sha256',hash(text)],
      {cwd:dir,env:{PATH:'',NODE_PATH:''},encoding:'utf8',timeout:10000})
  }
  function ok(...args){
    const result=run(...args)
    assert.equal(result.status,0,result.stderr)
    return result.stdout
  }
  return {run,ok}
}
test('pin-only reader locates two clients, selects one path and returns bounded locations or snippets',t=>{
  const {ok}=reader(t)
  assert.match(ok('--help'),/Invaria reader/)
  assert.doesNotMatch(ok('--help'),/check \[--out/)
  assert.ok(JSON.parse(ok('notes')).every(m=>m.state==='current'))
  assert.equal(JSON.parse(ok('contracts')).entries[0].entry,'src/inventory/mod.rs#Reserve')
  assert.equal(JSON.parse(ok('find')).rows[0].id,'stock')
  assert.equal(JSON.parse(ok('find','库存中心')).rows[0].id,'inventory')
  assert.equal(JSON.parse(ok('find','Reserve','--limit','1')).rows[0].id,'src/inventory/mod.rs#Reserve')
  const affected=JSON.parse(ok('impact','stock','--depth','4'))
  assert.equal(affected.depthLimited,false)
  assert.deepEqual(affected.rows.filter(e=>e.distance===4).map(e=>e.from),[py+'#Checkout',terminal+'#Place'])
  const page=JSON.parse(ok('impact','stock','--depth','1','--limit','1'))
  assert.equal(page.depthLimited,true)
  assert.equal(page.rows[0].kind,'write')
  assert.equal(page.next,1)
  assert.equal(JSON.parse(ok('impact','stock','--depth','1','--offset','1')).rows[0].kind,'read')
  const args=['route','stock','Reserve','--caller',terminal]
  const text=ok(...args,'--root',sample)
  assert(text.includes('Submit(sku')&&!text.includes('checkout.py'))
  const brief=ok(...args,'--locations')
  assert(brief.includes('terminal.cs:12:16') && !brief.includes('Submit('))
  const locations=ok(...args,'--format','json','--locations')
  const data=JSON.parse(locations)
  assert.equal(data.sites[0].resolution,'pinvoke')
  assert.equal(data.externalSites,2)
  assert(data.sites.every(x=>!('source' in x)))
  const write=data.sites.at(-1)
  assert.equal(write.line,6)
  assert.equal(JSON.parse(ok('read',write.file,String(write.line),'--lines','1')).source,'    Stock[sku] -= qty;')
  const full=Object.entries(model.sources).map(([file,body])=>file+'\n'+body).join('\n')
  const tokens=x=>encode(x).length
  const evidence={encoding:'o200k_base',files:Object.keys(model.sources).length,
    selectedFiles:new Set(data.sites.map(x=>x.file)).size,full:tokens(full),route:tokens(text),
    locations:tokens(brief),locationsPretty:tokens(locations),locationsCompact:tokens(JSON.stringify(data))}
  assert(evidence.locations<evidence.route)
  assert(evidence.route<evidence.full)
  assert(evidence.selectedFiles<evidence.files)
  console.log('hybrid selected C#',JSON.stringify(evidence))
})
test('refs pages both clients of a Rust export, keeps ABI evidence and filters on the peer module',t=>{
  const {ok}=reader(t)
  const entry='src/inventory/mod.rs#Reserve'
  const refs=(...args)=>JSON.parse(ok('refs',...args))
  const first=refs(entry,'--limit','1','--module','orders')
  assert.deepEqual([first.total,first.next,first.direction],[2,1,'in'])
  const second=refs(entry,'--offset',String(first.next),'--limit','1')
  assert.equal(second.next,undefined)
  const all=[...first.rows,...second.rows]
  assert.deepEqual(all,refs(entry,'--kind','call').rows)
  assert.deepEqual(all.map(r=>[r.from,r.line,r.column,r.peer]),[
    [py+'#Checkout',11,12,'orders'],[terminal+'#Place',12,16,'orders']])
  for(const row of all){
    assert.equal(row.library,'libwarehouse.so')
    assert.deepEqual(row.via,{abi:'C',name:'Reserve',signature:'i32(i32,i32)'})
    assert(!('source' in row))
    for(const target of [row.file,row.from])
      assert.deepEqual(refs(target,'--direction','out','--module','inventory').rows,[{...row,peer:'inventory'}])
  }
  assert.equal(refs(entry,'--module','inventory').total,0)
  assert.equal(refs(entry,'--offset','2').rows.length,0)
  assert.equal(refs(terminal+'#<module>','--direction','out').total,0)
  const stock=refs('stock')
  assert.deepEqual(stock.rows,refs(stock.binding).rows)
  assert.deepEqual(stock.rows,refs(stock.binding.split('#')[0]).rows)
  assert.deepEqual(refs('stock','--module','inventory').rows,stock.rows.filter(r=>r.peer==='inventory'))
  assert.equal(stock.owner,'inventory')
})
test('reference pages isolate repeated macro occurrences and bound diagnostic IDs at a shared site',()=>{
  const seed=model.facts.accesses.find(s=>s.kind==='write')
  const repeat=occurrence=>({...seed,proof:{kind:'macro',detail:'DEBIT',occurrence}})
  const diagnostics=Array.from({length:100},(_,i)=>({...repeat(1),id:String(i)}))
  const m={...model,diagnostics,facts:{...model.facts,accesses:[repeat(1),repeat(2)]}}
  const page=navigatorFor(m).refs({target:'stock'})
  assert.equal(page.total,2)
  assert.deepEqual(page.rows[0].findings,diagnostics.slice(0,8).map(d=>d.id))
  assert.equal(page.rows[0].findingCount,100)
  assert(!('findings' in page.rows[1]))
})
test('reader refuses incorrect callers, traversal, excessive reads, flags and out of range requests',t=>{
  const {run}=reader(t)
  const deep=run('search','Reserve','--offset','1000001')
  assert.equal(deep.status,0)
  assert.deepEqual(JSON.parse(deep.stdout).rows,[])
  for(const args of [
    ['route','stock','--caller',py],['route','stock','Reserve','--caller','stock'],
    ['find','--caller',py],['impact','stock','--depth','13'],['impact','missing'],['read','/etc/hosts','1'],
    ['read','src/../compiler/cli.mjs','1'],['read',terminal,'0x2'],['read',terminal,'0'],['read',terminal,'4000'],
    ['read',terminal,'1','--lines','13'],['read',terminal,'1','--column','0'],['find','--limit','10000'],
    ['find','--offset','1000001'],['search','Reserve','--offset','67108865'],['findings','typo'],
    ['refs'],['refs','Reserve'],['refs','../x#<module>'],['refs','constructor'],['refs','stock','--limit','31'],
    ['refs','stock','--direction','both'],['refs','stock','--kind','invoke'],['refs','stock','--module','other'],
    ['refs','stock','--index','/tmp/x'],['search','x','--kind','read'],['impact','stock','--direction','out']]){
    const result=run(...args)
    assert.equal(result.status,2,args.join(' '))
    assert.equal(result.stdout,'')
  }
})
test('the reader returns evidence and still exits blocked for violations or approval-required for proposals',t=>{
  const change=variations('hybrid',input.sources[py])
  const diff={...input,sources:{...input.sources,[py]:change.direct}}
  const m=review(input,diff)
  const {run}=reader(t,m)
  for(const args of [['find'],['impact','stock'],['refs','stock'],['findings','stock'],['read',py,'12'],['route','stock','Reserve']]) {
    const result=run(...args)
    assert.equal(result.status,1,result.stderr)
    if(args[0]==='findings') assert.equal(JSON.parse(result.stdout).rows[0].rule,'OWNER_WRITE')
  }
  const pending=reader(t,review(input,{...input,policy:input.policy+'\n'})).run('findings')
  assert.equal(pending.status,3)
  assert.equal(JSON.parse(pending.stdout).requiresApproval,true)
})
test('explain pages a trusted witness and identifies invalid policy diagnostics by ID',t=>{
  const base=snapshot(path.join(root,'examples/polyglot/python'))
  const file='src/inventory/api.py'
  const extra='\n\ndef indirect():\n    return [Hold]\n'
  const m=review(base,{...base,policy:'{',sources:{...base.sources,[file]:base.sources[file]+extra}})
  const {run}=reader(t,m)
  const result=run('findings')
  const [ref,invalid]=JSON.parse(result.stdout).rows
  assert.equal(ref.rule,'UNCERTAIN')
  assert.equal(invalid.rule,'POLICY_INVALID')
  assert.equal(result.status,1)
  const first=JSON.parse(run('explain',ref.id,'--limit','1').stdout)
  assert.equal(first.next,1)
  assert.equal(first.rows[0].kind,'reference')
  assert.equal(first.rows[0].to,file+'#Hold')
  assert.equal(first.trustedOwner,'inventory')
  assert(!Object.hasOwn(first.rows[0],'source'))
  const last=JSON.parse(run('explain',ref.id,'--offset','1').stdout)
  assert(last.rows[0].binding.endsWith('#Stock'))
  assert.equal(JSON.parse(run('explain',invalid.id).stdout).origin,'proposal')
  assert.equal(run('explain','wrong').status,2)
})

test('sparse excerpt offsets match exact CR, LF and CRLF ranges around block boundaries',async()=>{
  const {excerpt}=await import('../route.mjs')
  const source=Array.from({length:22500},(_,i)=>'💡'+(i+1)+['\r','\n','\r\n'][i%3]).join('')
  const model={sources:{'src/big.js':source}},lines=source.split(/\r\n?|\n/)
  for(const n of [1,117,127,128,129,130,255,256,257,10000,22498,22500,22501,2]) {
    const text=excerpt(model,'src/big.js',n,n+18)
    assert.equal(text,lines.slice(n-1,n-1+12).join('\n'))
  }
  assert.throws(()=>excerpt(model,'src/big.js',22502),/out of range/)
})

test('optional callback grouping is reversible and never merges PR states or violations',t=>{
  const base=snapshot(path.join(root,'examples/polyglot/c'))
  const f='src/catalog/hooks.c'
  const hooks=count=>`struct Ops {int (*read)(int);};
#define RUN(x,n) (*((x)->read))(n)
int repeat(struct Ops *ops){
${Array.from({length:count},(_,i)=>'    RUN(ops,'+i+');').join('\n')}
    return 0;
}
`
  const baseline={...base,sources:{...base.sources,[f]:hooks(3)}}
  const head={...base,sources:{...base.sources,[f]:hooks(7)}}
  const m=review(baseline,head)
  assert.equal(m.diagnostics.length,7)
  const {run}=reader(t,m)
  function query(...args){
    const r=run('findings','stock',...args)
    assert.equal(r.status,1,r.stderr)
    return JSON.parse(r.stdout)
  }
  const flat=query()
  const short=query('--group-callbacks','--limit','1')
  assert.deepEqual([short.sites,short.total,short.next],[7,2,1])
  const groups=[...short.rows,...query('--group-callbacks','--offset','1').rows]
  assert.deepEqual(groups.map(g=>[g.state,g.count,g.contract.file,g.contract.line,g.contract.name]),
    [['retained',3,f,1,'read'],['added',4,f,1,'read']])
  const expanded=groups.flatMap(g=>query('--related',g.id).rows)
  assert.deepEqual(expanded,flat.rows)
  assert.deepEqual(query('--related',expanded[5].id,'--offset','2').rows,flat.rows.slice(5))
  assert.equal(run('findings','--related','x').status,2)
  assert.equal(run('impact','stock','--group-callbacks').status,2)
  assert.equal(run('findings','--related',expanded[0].id,'--group-callbacks').status,2)
  assert.deepEqual(query().rows,flat.rows)
})

test('trace preserves the database and ABI identity supplied by the cross-language linker',t=>{
  const {ok}=reader(t)
  const start=terminal+'#Place'
  const pathToLedger=JSON.parse(ok('trace',start,'stock'))
  assert.deepEqual(pathToLedger.rows.map(s=>s.kind),['call','call','call','write'])
  assert.deepEqual(pathToLedger.rows.slice(0,3).map(s=>s.via.abi),['C','C','C'])
  assert.equal(pathToLedger.rows[0].resolution,'pinvoke')
  assert.equal(pathToLedger.rows[0].library,'libwarehouse.so')
  assert.equal(pathToLedger.rows.at(-1).method,'-=')
  const sqlite=compile(snapshot(path.join(root,'examples/polyglot/sqlite')))
  const db=reader(t,sqlite)
  const result=JSON.parse(db.ok('trace','src/inventory/api.py#Reserve','stock'))
  const write=result.rows.at(-1)
  assert.deepEqual([write.to,write.method,write.database,write.resolution],
    ['src/ledger/stock.sql#Stock','UPDATE','warehouse.db','sqlite'])
})

test('the depth bound includes the last potential reflection hop without creating a confirmed edge',async()=>{
  const {fixture}=await import('./boundary-cases.mjs')
  const {input,file,unknown}=fixture('dispatch')
  const nav=navigatorFor(compile({...input,sources:{...input.sources,[file]:unknown}}))
  const targets=['src/inventory/Api.java#Hold','src/inventory/Api.java#Reserve']
  for(const [depth,count] of [[1,0],[2,1],[3,1],[4,2]]){
    const result=nav.impact({target:'stock',depth,possible:true})
    assert.equal(result.exit,1)
    assert.equal(result.total,count?1:0)
    assert.equal(result.depthLimited,depth<4)
    assert.deepEqual(result.rows[0]?.targets??[],targets.slice(0,count))
    assert(nav.impact({target:'stock',depth}).rows.every(s=>!s.from.startsWith(file+'#')))
  }
  for(const target of targets)assert.equal(nav.refs({target,kind:'call',module:'orders'}).total,0)
})

test('a real repeated macro keeps both write IDs and a long invocation cannot hide the operation',async()=>{
  const {generatedAPI}=await import('./rust-crate.mjs')
  const bad=compile(generatedAPI('bad'))
  const nav=navigatorFor(bad)
  const args={target:'stock',kind:'write',module:'orders',limit:1}
  const first=nav.refs(args)
  assert.equal(first.total,2)
  const [a,b]=first.rows.concat(nav.refs({...args,offset:first.next}).rows)
  assert.deepEqual([a.file,a.line,a.column],[b.file,b.line,b.column])
  assert.deepEqual([a.proof.occurrence??1,b.proof.occurrence],[1,2])
  for(const row of [a,b]){
    const issue=bad.diagnostics.find(d=>d.proof.occurrence===row.proof.occurrence)
    assert.deepEqual(row.findings,[issue.id])
  }
  const source=generatedAPI(),file='src/inventory/mod.rs'
  source.sources[file]=source.sources[file].replaceAll('\n',' ').replace('inventory_api!(', ' '.repeat(350)+'inventory_api!(')
  const generated=compile(source)
  assert.deepEqual(generated.diagnostics,[])
  const api=navigatorFor(generated)
  const route=api.route({entity:'stock',entry:'Reserve'})
  const write=route.sites.at(-1)
  assert.equal(write.proof.spelling.line,write.line)
  assert(write.column-write.proof.spelling.column>200)
  assert.match(write.tokenSource,/compare_exchange/)
  const brief=api.route({entity:'stock',entry:'Reserve',includeSource:false})
  assert(brief.sites.every(s=>!('source' in s||'tokenSource' in s)))
})
