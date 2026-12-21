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
    ['find','--offset','1000001'],['search','Reserve','--offset','67108865'],['findings','typo']]){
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
  for(const args of [['find'],['impact','stock'],['findings','stock'],['read',py,'12'],['route','stock','Reserve']]) {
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
