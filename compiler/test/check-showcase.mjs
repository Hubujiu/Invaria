import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { root } from './fixture.mjs'
import { hash, json } from '../snapshot.mjs'
import { route } from '../route.mjs'
import histories from './histories.json' with { type: 'json' }

const out=path.join(root,'output')
const file=path.resolve(process.argv[2] ?? path.join(out,'Invaria-16.html'))
const browser=await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium'})
const errors=[],checks=[]
const pass=name=>{ checks.push(name);console.log('PASS',name) }
try{
  const page=await browser.newPage({viewport:{width:1600,height:1210},locale:'zh-CN',offline:true})
  page.setDefaultTimeout(6000)
  page.on('pageerror',e=>errors.push(e.message))
  page.on('request',r=>errors.push(r.url()))
  page.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,150))})
  const view=page.frameLocator('#map')
  const shot=name=>page.screenshot({path:path.join(out,name+'.png')})
  await page.setContent(fs.readFileSync(file,'utf8'))
  await view.locator('.node').first().waitFor()
  assert.equal(await view.locator('.node').count(),7)
  assert.equal(await page.locator('#project option').count(),34)
  const inspector=await view.locator('.inspector').innerText()
  for(const label of ['预留批发商品','预留图书','预留样品','预留服装'])
    assert(inspector.includes(label),label)
  await shot('showcase')
  pass('single HTML opens the 16-language warehouse offline')
  await page.locator('#route').click()
  await page.locator('#entity').selectOption({label:'bulk · ReserveBulk'})
  assert.match(await page.locator('#all').innerText(),/2,663 Token/)
  assert.match(await page.locator('#snippet').innerText(),/checkout\.rs:8/)
  assert.match(await page.locator('#snippet').innerText(),/WRITE via ReserveBulk → Hold/)
  await shot('showcase-route')
  await page.keyboard.press('Escape')
  await page.locator('#state').selectOption('pr')
  await view.locator('.issue').nth(12).waitFor()
  assert.equal(await view.locator('.issue').count(),13)
  await shot('showcase-pr')
  await page.locator('#project').selectOption('bridge')
  await view.locator('.loc').filter({hasText:'checkout.py:12:5'}).waitFor()
  await view.locator('.loc').click()
  assert.match(await view.locator('.target').innerText(),/cache\[sku\] = 0/)
  await view.locator('dialog button[aria-label="关闭"]').click()
  pass('PR selection follows project changes and reaches the Python write')
  const download=page.waitForEvent('download')
  await page.locator('#download').click()
  const saved=await download
  assert.equal(saved.suggestedFilename(),'Invaria-bridge-pr.html')
  const recent=path.join(out,'extended/bridge/pr/index.html')
  const original=fs.existsSync(recent)?recent:path.join(root,'reports/bridge/pr/index.html')
  assert.equal(hash(fs.readFileSync(await saved.path())),hash(fs.readFileSync(original)))
  pass('downloaded PR map is byte-identical')
  await page.locator('#state').selectOption('relaxed')
  await view.locator('.warning').filter({hasText:'规则变更待审批'}).waitFor()
  assert.match(await view.locator('.chosen').innerText(),/保留/)
  await page.evaluate(()=>history.back())
  await page.waitForFunction(()=>document.getElementById('state').value==='pr')
  await view.locator('.hitline').waitFor()
  assert.equal(await page.locator('#state').inputValue(),'pr')
  pass('independent policy flag and history navigation')
  await page.setViewportSize({width:390,height:844})
  await page.evaluate(()=>{location.hash='bridge/good'})
  await view.locator('.status.pass').waitFor()
  await page.locator('#route').click()
  assert.match(await page.locator('#some').innerText(),/4 个文件 · 173 Token/)
  assert.match(await page.locator('#snippet').innerText(),/VIA src\/inventory\/api\.cpp:6/)
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  assert(await page.locator('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await shot('showcase-mobile')
  await page.locator('#close').click()
  pass('mobile four-language route and exact token count')
  await page.locator('#project').selectOption('hybrid')
  await page.waitForFunction(()=>document.getElementById('download').download==='Invaria-hybrid-good.html')
  await view.locator('.status.pass').waitFor()
  const hybrid=await view.locator('#data').evaluate(el=>JSON.parse(el.textContent).model)
  await page.locator('#route').click()
  assert.equal(await page.locator('#caller option').count(),2)
  assert.match(await page.locator('#snippet').textContent(),/checkout\.py/)
  const terminal='src/orders/terminal.cs#Place'
  await page.locator('#caller').selectOption(terminal)
  assert.equal(await page.locator('#snippet').textContent(),route(hybrid,'stock','Reserve',terminal))
  assert.match(await page.locator('#some').innerText(),/4 个文件 · 185 Token/)
  assert(await page.locator('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await page.locator('#locations').check()
  assert.equal(await page.locator('#snippet').textContent(),route(hybrid,'stock','Reserve',terminal,false))
  assert.match(await page.locator('#some').innerText(),/4 个文件 · 98 Token/)
  assert.equal(await page.locator('#copy').innerText(),'复制位置')
  assert(await page.locator('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await shot('showcase-locations')
  await page.keyboard.press('Escape')
  pass('mobile caller selection, exact CLI bytes and 98-token locations without source')
  await page.setViewportSize({width:1450,height:980})
  await page.evaluate(()=>{location.hash='native/pr'})
  await page.waitForFunction(()=>document.getElementById('download').download==='Invaria-native-pr.html')
  await view.locator('.builds select').waitFor()
  for(const id of ['fast','default','fast']) {
    await view.locator('.builds select').selectOption(id)
    await page.locator('#route').click()
    await page.waitForFunction(build=>document.querySelector('#snippet').textContent.includes('BUILD '+build),id)
    assert.match(await page.locator('#snippet').textContent(),/OWNER_WRITE/)
    await page.keyboard.press('Escape')
  }
  pass('offline sandbox selection tracks the exact build in the Agent route without dropping the aggregate finding')
  await page.evaluate(()=>{location.hash='variants/fast'})
  await page.waitForFunction(()=>document.getElementById('download').download==='Invaria-variants-fast.html')
  await view.locator('.contract').filter({hasText:'预期 9，实际 8'}).waitFor()
  await page.locator('#route').click()
  await page.waitForFunction(()=>document.querySelector('#snippet').textContent.includes('BUILD fast'))
  assert.match(await page.locator('#snippet').textContent(),/TEST_FAILED/)
  await page.keyboard.press('Escape')
  await view.locator('.builds select').selectOption('default')
  await page.locator('#route').click()
  await page.waitForFunction(()=>document.querySelector('#snippet').textContent.includes('BUILD default'))
  assert.match(await page.locator('#snippet').textContent(),/TEST_FAILED/)
  await page.keyboard.press('Escape')
  pass('signed fast-only failure and measured quantity reach the offline map and Agent route')
  const options = await page.locator('#project option').evaluateAll(items=>items.map(el=>el.value))
  let total=0
  for (const project of options) {
    await page.evaluate(id=>{location.hash=id+'/good'},project)
    await page.waitForFunction(id=>document.getElementById('download').download==='Invaria-'+id+'-good.html',project)
    const states = await page.locator('#state option').evaluateAll(nodes=>nodes.map(el=>el.value))
    for (const key of states) {
      if(key!=='good') {
        await page.locator('#state').selectOption(key)
        await page.waitForFunction(name=>document.getElementById('download').download===name,'Invaria-'+project+'-'+key+'.html')
      }
      const status=['good','fixed','formatting'].includes(key)?'pass':['review','test_edit'].includes(key)?'review':'blocked'
      await view.locator('.status.'+status).waitFor()
      const actual = await view.locator('#data').evaluate(el=>JSON.parse(el.textContent).model)
      const family=fs.existsSync(path.join(out,'boundary',project,'good'))?'boundary/'+project:
        project==='market'?'accept':fs.existsSync(path.join(out,'polyglot',project,'good'))?
        'polyglot/'+project:'extended/'+project
      const history=histories[project]
      const recent=path.join(out,history?.folder??family,(history?.prefix??'')+key,'model.json')
      const reference=fs.existsSync(recent)?recent:path.join(root,'reports',project,key,'model.json')
      assert.equal(hash(json(actual)),hash(fs.readFileSync(reference)),project+' '+key+' source, verdict and revision')
      total++
    }
  }
  assert.equal(total,220)
  pass('34 repositories and 220 rendered statuses and full model hashes')
  assert.deepEqual(errors,[])
  pass('no browser errors or external requests')
  fs.writeFileSync(path.join(out,'showcase-browser.json'),json({
    browser:browser.version(),offline:true,sha256:hash(fs.readFileSync(file)),checks,errors
  }))
} finally {
  if(errors.length)console.error(errors.slice(0,6))
  await browser.close()
}
