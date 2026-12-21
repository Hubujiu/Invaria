// Three focused PRs beyond the 29-project showcase. Their small bundles can be
// replayed with just the CLI and the appropriate analyzers.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {snapshot,json,hash} from '../snapshot.mjs'
import {compile} from '../model.mjs'
import {repository,root} from './fixture.mjs'
import {cppVirtual} from './native-cases.mjs'
import {cases} from './builder-cases.mjs'
import {replay} from './replay.mjs'
import {pathToFileURL} from 'node:url'
import {observe} from './knex-fixture.mjs'
import {offlineBrowser} from './browser-fixture.mjs'

const out=path.join(root,'output/focused')
const client='src/catalog/tools.ts'
function injected(id){
  const body=cases.find(c=>c.id===id).body.replace('.where(', '\n    .where(').replace('.delete()', '\n    .delete()')
  return {[client]:'export async function refresh(db:any) {\n  '+body+'\n}\n'}
}
function reflected(dynamic){
  const body=cases.find(c=>c.id==='dynamicHandle').body
  const select=body.split('\n')[0]+"\n  await q.select('quantity')"
  return {[client]:'export async function refresh(db:any,ops:any) {\n  '+(dynamic?body:select)+'\n}\n'}
}
// Never execute inspected snapshots. Only the reviewed fixture generator
// supplies the bytes, and the compiled PR must have analyzed those bytes.
async function compareInjections(temp,model){
  const trusted=reflected(true)[client]
  assert.equal(model.sources[client],trusted)
  const script=path.join(temp,'refresh.mts')
  fs.writeFileSync(script,trusted)
  const {refresh}=await import(pathToFileURL(script).href)
  const runs=[]
  for(const c of [{id:'select',operation:'',qty:12},{id:'del',operation:'DELETE',qty:null}]){
    const dir=path.join(temp,c.id)
    fs.mkdirSync(dir)
    runs.push(await observe(dir,c,refresh,c.id))
  }
  assert.match(runs[0].sql[0][0],/^select /i)
  assert.match(runs[1].sql[0][0],/^delete /i)
  const row={source:client,sourceSHA256:hash(trusted),issue:model.diagnostics[0].id,initial:12,runs}
  fs.writeFileSync(path.join(out,'reflect-runtime.json'),json(row))
  console.log('PASS identical reflected function, select preserves 12, del deletes the row')
}
const rows={}
for(const [id,dir,before,change,actor] of [
  ['cpp','polyglot/cpp',cppVirtual('shared'),cppVirtual('pointers'),'orders'],
  ['knex','boundaries/sqlalchemy',injected('read'),injected('clearWhere'),'catalog'],
  ['reflect','boundaries/sqlalchemy',reflected(false),reflected(true),'catalog']
]){
  const project=path.join(root,'examples',dir)
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'invaria-focused-'))
  try{
    const dest=path.join(out,id),repo=path.join(temp,'repo')
    const {git,commit}=repository(repo,project)
    const input=snapshot(project)
    const normal=compile({...input,sources:{...input.sources,...before}})
    assert.deepEqual(normal.diagnostics,[])
    // Fixture only. Keep reviewed wording for the new good commit, never
    // auto-update a digest in the candidate or in the user's worktree.
    const guide=JSON.parse(input.guide)
    if(id==='cpp')guide.orders.text='订单有两种处理方式。两者都通过同一个库存入口预留，数量必须大于零。'
    else guide.catalog.text='刷新商品页时只查询剩余库存，不能更改账本。'
    for(const m of normal.modules)guide[m.id].digest=m.digest
    const good=commit('good',{...before,'guide.json':json(guide)})
    const bad=commit('bad',change)
    const fixed=commit('fixed',before)
    const {check,invoke,load,results,isolated}=replay(dest,temp,repo)
    const bundle=id+'.bundle'
    git('bundle','create',path.join(temp,bundle),'--all')
    fs.copyFileSync(path.join(temp,bundle),path.join(dest,bundle))
    check('good',0,'check','--head',good)
    assert(load('good').modules.every(m=>m.note.state==='current'))
    const pr=check('pr',1,'pr','--base',good,'--head',bad)
    const model=load('pr')
    assert.equal(model.modules.find(m=>m.id===actor).note.state,'stale')
    assert.deepEqual(pr.diagnostics.map(d=>d.rule),['UNRESOLVED'])
    const d=pr.diagnostics[0]
    assert.deepEqual(pr.pr.added,[d.id])
    assert.equal(d.status,'unknown')
    const detail=invoke('explain',1,['explain',d.id,'--model',path.join(dest,'pr/model.json')])
    assert.deepEqual(JSON.parse(detail).rows[0].proof,d.proof)
    fs.writeFileSync(path.join(dest,'explain.json'),detail)
    if(id==='cpp'){
      assert.deepEqual(d.proof.candidates.map(c=>c.name),['Port::debit','Guard::debit'])
      assert(!model.facts.calls.some(c=>c.from.endsWith('#Checkout')))
    }else{
      assert.equal(d.proof.origin.file,'src/ledger/models.py')
      assert.equal(d.proof.spelling.line,2)
      assert(!model.facts.accesses.some(a=>a.file===client))
      if(id==='reflect'){
        assert.equal(d.proof.detail,'Unbound builder.dynamic · warehouse_stock')
        assert.equal(d.line,3)
        await compareInjections(temp,model)
      }
    }
    const fix=check('fixed',0,'pr','--base',bad,'--head',fixed)
    assert.deepEqual(fix.pr.fixed,[d])
    assert(load('fixed').modules.every(m=>m.note.state==='current'))
    rows[id]={good,bad,fixed,isolated,bundle:hash(fs.readFileSync(path.join(dest,bundle))),results}
  }finally{
    fs.rmSync(temp,{recursive:true,force:true})
  }
}
fs.writeFileSync(path.join(out,'replay.json'),json(rows))
const {open,shot,mark,browser,finish}=await offlineBrowser(out)
try{
  for(const id of Object.keys(rows)){
    const page=await open(id+'/pr',1550,1060)
    const detail=page.locator('.why')
    const cpp=id==='cpp'
    const hit=cpp?/CHECK\(p/:id==='reflect'?/Reflect\.get\(q,ops\.verb\)/:/delete\(/
    assert.match(await page.locator('.diagnostic').innerText(),cpp?/调用目标待确认/:/数据访问待核实/)
    assert.match(await detail.innerText(),cpp?/2 个候选未计入调用图/:/外部客户端.*warehouse_stock/)
    assert.match(await page.locator('.line.hitline').innerText(),hit)
    await shot(page,id+'-review')
    const links=cpp?[
      ['宏定义',/#define CHECK/],['调用声明',/virtual bool debit/],
      ['Port::debit',/inventory::Hold/],['Guard::debit',/inventory::Reserve/]
    ]:[['数据表声明',/class Stock\(Base\)/],['参数来源',/db\('warehouse_stock'\)/]]
    for(const [label,expected] of links) {
      await detail.locator('.proof-link').filter({hasText:label}).click()
      assert.match(await page.locator('.target').innerText(),expected)
      if(label==='数据表声明')assert.match(await page.locator('dialog').innerText(),/__tablename__ = "warehouse_stock"/)
      await page.keyboard.press('Escape')
    }
    if(!cpp){
      const confirmed=page.locator('.edge.read text')
      assert.equal(await confirmed.textContent(),'已知读取')
      await confirmed.click()
      assert.doesNotMatch(await page.locator('dialog').innerText(),/tools\.ts/)
      await page.locator('dialog .row').filter({hasText:'Kysely'}).first().click()
      assert.match(await page.locator('.target').innerText(),/executeTakeFirst/)
      await page.keyboard.press('Escape')
    }
    await page.setViewportSize({width:390,height:844})
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
      [...document.querySelectorAll('.why,.audit')].every(e=>e.scrollWidth<=e.clientWidth+1)))
    await page.locator('.loc').click()
    assert.match(await page.locator('.target').innerText(),hit)
    await page.close()
    mark(id+' PR and source links on desktop and mobile')
  }
  finish()
}finally{await browser.close()}
