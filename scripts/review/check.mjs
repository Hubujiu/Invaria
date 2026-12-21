import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { configureReview, waitForReader, waitForMaps } from './navigation.mjs'

const [file,...extra]=process.argv.slice(2)
assert(file && !extra.length,'Use node scripts/review/check.mjs OUTPUT.html')
const html=fs.readFileSync(file),out=path.join(path.dirname(file),'checks')
const read=f=>fs.readFileSync(new URL('../../'+f,import.meta.url))
const data=f=>JSON.parse(read(f))
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const run=data('docs/gate/evidence/run.json'),evaluation=data('output/eval/result.json')
const checks=[],errors=[],downloads={}
const pass=name=>{checks.push(name);console.log('PASS',name)}
fs.mkdirSync(out,{recursive:true})
const browser=await chromium.launch({executablePath:process.env.CHROMIUM||'/usr/bin/chromium'})
try{
  // Fulfil the top-level document locally, including a real reload at a fragment.
  const url='https://invaria.invalid/review'
  const page=await browser.newPage({viewport:{width:1360,height:980},locale:'zh-CN',offline:true})
  configureReview(page)
  function monitor(tab,mainURL){
    tab.on('pageerror',e=>errors.push(e.message))
    tab.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,200))})
    tab.on('request',r=>{
      if(!r.url().startsWith('blob:') && !(r.url()===mainURL && r.frame()===tab.mainFrame() && r.isNavigationRequest()))
        errors.push(r.url().slice(0,150))
    })
  }
  monitor(page,url)
  await page.route(url,r=>r.fulfill({contentType:'text/html; charset=utf-8',body:html}))
  let view
  const shot=name=>page.screenshot({path:path.join(out,'review-'+name+'.png')})
  const click=async id=>{
    const a=page.locator((id.includes('/')?'#steps':'nav')+' a[href="#'+id+'"]')
    await a.click()
    await a.and(page.locator('[aria-current="page"]')).waitFor()
  }
  const fits=async (frame=page)=>{
    assert(await frame.locator('html').evaluate(root=>root.scrollWidth<=root.clientWidth),
      'Horizontal overflow at '+page.viewportSize().width+'px, '+page.url())
  }
  const download=async (id,source)=>{
    const [saved]=await Promise.all([page.waitForEvent('download'),page.locator('#save').click()])
    const bytes=fs.readFileSync(await saved.path())
    const name=id==='maps'?'16':id==='eval'?'eval':'market-'+id
    assert.equal(saved.suggestedFilename(),'Invaria-'+name+'.html')
    assert(bytes.equals(read('output/'+source)),id+' downloaded different bytes')
    downloads[id]={name:saved.suggestedFilename(),bytes:bytes.length,sha256:sha(bytes)}
  }
  const scenario=async id=>{
    const dir='accept/'+id+'/',v=data('output/'+dir+'verdict.json')
    await page.locator('#steps a[href="#cases/'+id+'"][aria-current="page"]').waitFor()
    view=await waitForReader(page,'cases/'+id)
    await view.locator('.status.'+v.status).waitFor()
    assert.equal(await view.locator('#data').evaluate(n=>JSON.parse(n.textContent).model.revision),v.revision)
    const result=await page.locator('#conclusion').innerText()
    const label={good:'通过',pr:'已拦截',fixed:'通过',unknown:'需复核',relaxed:'已拦截',review:'待审批'}[id]
    assert.equal(await page.locator('#state').innerText(),label+' · 退出 '+v.exit)
    const [d]=v.diagnostics
    assert.equal(await page.locator('#point').textContent(),d?[d.file,d.line,d.column].join(':'):'')
    assert.match(result,/[\p{Script=Han}]{4}/u)
    await fits();await fits(view)
  }
  await page.goto(url)
  assert.equal(await page.locator('#steps a').count(),6)
  await scenario('good')
  assert.match(await view.locator('.inspector').innerText(),/重试不会重复扣减/)
  for(const id of ['pr','fixed','unknown','relaxed','review','good']){
    await click('cases/'+id)
    await scenario(id)
    await download(id,'accept/'+id+'/index.html')
    if(id==='pr'){
      assert.match(await view.locator('.loc').innerText(),/checkout.ts:9:17/)
      assert.match(await view.locator('.hitline').innerText(),/stock\.set/)
      assert.match(await view.locator('.del').last().innerText(),/reserve\(/)
      await shot('pr')
      await view.locator('.loc').click()
      assert.match(await view.locator('.target').innerText(),/stock\.set/)
      await page.keyboard.press('Escape')
    }
    if(id==='fixed'){
      await page.goBack()
      await scenario('pr')
      await page.reload()
      await scenario('pr')
      await click('cases/fixed')
      await scenario('fixed')
    }
    if(id==='unknown')assert.match(await view.locator('.chosen').innerText(),/待核实/)
    if(id==='relaxed')assert.match(await view.locator('.delta-note').innerText(),/1 条基线诊断/)
  }
  pass('Six cases, verdicts, revisions, PR diff and source, history and reload')
  await click('maps')
  const {map,view:picker}=await waitForMaps(page)
  assert.equal(await picker.locator('#project option').count(),run.repositories)
  await download('maps','Invaria-16.html')
  await picker.locator('#project').selectOption('bridge')
  await picker.locator('#download[download="Invaria-bridge-good.html"]').waitFor()
  await picker.locator('#route').click()
  assert.match(await picker.locator('#snippet').innerText(),/src\/inventory\/api\.cpp:6/)
  await picker.locator('#close').click()
  await picker.locator('#state').selectOption('pr')
  await map.locator('.loc').filter({hasText:'checkout.py:12:5'}).click()
  assert.match(await map.locator('.target').innerText(),/cache\[sku\] = 0/)
  pass('Project picker, Agent route and source in a nested map')
  await click('eval')
  const count=async n=>{
    view=await waitForReader(page,'eval')
    await view.locator('output').filter({hasText:n+' / '+evaluation.rows.length}).waitFor()
    assert.equal(await view.locator('output').innerText(),n+' / '+evaluation.rows.length)
    assert.equal(await view.locator('details[data-section]:visible').count(),n)
  }
  await count(evaluation.rows.length)
  await download('eval','eval/index.html')
  await view.locator('select').selectOption('probe-typescript')
  await count(evaluation.summary.categories['probe-typescript'])
  await view.locator('input').fill('paramChoice')
  await count(1)
  const detail=view.locator('details[data-section]:visible')
  await detail.locator('summary').first().click()
  assert.match(await detail.innerText(),/需复核.*UNRESOLVED@108:21/s)
  await detail.locator('a[href="#case/probe-javascript/paramChoice"]').click()
  await view.locator('details[open][id="case/probe-javascript/paramChoice"]').waitFor()
  await count(1)
  assert.match(await detail.innerText(),/需复核.*UNRESOLVED@108:58/s)
  await view.locator('button').click()
  await count(evaluation.rows.length)
  pass('Live evaluation counts and TypeScript to JavaScript evidence')
  await click('stats')
  const comparison=page.locator('#comparison')
  await comparison.waitFor()
  assert(!await page.locator('#reader').isVisible())
  assert(!await page.locator('#save').isVisible())
  const {pass:passed,blocked,review}=run.statuses
  assert.deepEqual(await comparison.locator('#metrics b').allTextContents(),[run.renderedViews,passed,blocked,review].map(String))
  const market=data('docs/gate/evidence/market-comparison.json')
  assert.deepEqual(await comparison.locator('#changes td:not(:first-child)').allTextContents(),
    market.records.flatMap(row=>[row.ael,row.invaria].map(exit=>exit?'拦截':'通过')))
  assert((await comparison.locator('#search').innerText()).includes(market.versions.codebaseMemory))
  assert.deepEqual(await comparison.locator('#cost strong').allTextContents(),['warehouse','mixed','market'].map(key=>{
    const c=evaluation.summary.cost[key]
    return ((1-c.routeTokens/c.fullTokens)*100).toFixed(1)+'%'
  }))
  assert.match(await comparison.locator('#terminal').innerText(),/两条命令.*328 Token.*87\.7%.*13 个入口.*314.*4,065.*超过全读一次/)
  assert.match(await comparison.locator('#database').innerText(),/618 例.*488 例尝试写库存，含回滚.*316 例.*172 例.*130 例.*3 例仍被拦下复核/)
  pass('Terminal totals include both commands. Writes include rollback attempts')
  await fits()
  await shot('stats')
  for(const width of [390,320]){
    await page.setViewportSize({width,height:844})
    await fits()
    await click('cases')
    await scenario('good')
    if(width===390)await shot('mobile')
    await click('cases/pr')
    await scenario('pr')
    await click('maps')
    const mobile=await waitForMaps(page)
    await fits();await fits(mobile.view);await fits(mobile.map)
    await click('eval')
    await count(evaluation.rows.length)
    await fits();await fits(view)
    await click('stats')
    await comparison.waitFor()
    await fits()
  }
  pass('Comparison, 390px and 320px without horizontal overflow')
  await page.close()
  // An offline reader opened without a web origin must keep both the case
  // navigation and nested fragments local, including after a filter reset.
  const local=await browser.newPage({offline:true,locale:'zh-CN'})
  configureReview(local)
  monitor(local)
  await local.setContent(html.toString('utf8'))
  assert.equal(await local.evaluate(()=>location.origin),'null')
  await local.locator('nav a[href="#eval"]').click()
  const dashboard=await waitForReader(local,'eval')
  await dashboard.locator('nav a[href="#case/probe-typescript/reflectSetter"]').click()
  const ts=dashboard.locator('details[open][id="case/probe-typescript/reflectSetter"]')
  await ts.locator('a[href="#case/probe-javascript/reflectSetter"]').click()
  await dashboard.locator('details[open][id="case/probe-javascript/reflectSetter"]').waitFor()
  await dashboard.locator('button').click()
  assert.equal(await dashboard.locator('output').innerText(),evaluation.rows.length+' / '+evaluation.rows.length)
  assert.equal(local.url(),'about:blank#eval')
  await local.locator('nav a[href="#maps"]').click()
  const {map:localMap,view:localPicker}=await waitForMaps(local)
  await localPicker.locator('#project').selectOption('bridge')
  await localPicker.locator('#download[download="Invaria-bridge-good.html"][href]').waitFor({state:'attached'})
  await localPicker.locator('#state').selectOption('pr')
  await localMap.locator('.loc').filter({hasText:'checkout.py:12:5'}).waitFor()
  assert.equal(local.url(),'about:blank#maps')
  await local.close()
  pass('Opaque origin, nested links, dashboard reset and bridge PR')
  assert.equal(Object.keys(downloads).length,8)
  assert.deepEqual(errors,[])
  pass('Eight byte-identical downloads, no network or page errors')
  fs.writeFileSync(path.join(out,'review.json'),JSON.stringify({
    browser:browser.version(),offline:true,origins:['in-memory HTTPS','opaque'],sha256:sha(html),checks,downloads,errors
  },null,2)+'\n')
}finally{
  if(errors.length)console.error(errors.slice(0,5))
  await browser.close()
}
