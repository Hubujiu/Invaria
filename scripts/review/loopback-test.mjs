// Only serve trusted release artifacts. Let Chromium issue real HTTP requests.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { configureReview, waitForReader, waitForMaps } from './navigation.mjs'
import { serveReview } from './serve.mjs'

const [file,out,...extra]=process.argv.slice(2)
assert(file && !extra.length,'Use node scripts/review/loopback-test.mjs Invaria-review.html [NEW_DIR]')
if(out)assert(!fs.existsSync(out),'Choose a new output directory')
const expected=fs.readFileSync(file)
const {url,close}=await serveReview(file)
let browser
try{
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/)
  // Large documents can be evicted from Chromium's response-body cache.
  const body=await fetch(url,{redirect:'error'})
  assert.equal(body.status,200)
  assert(Buffer.from(await body.arrayBuffer()).equals(expected),'Served document differs from the release file')
  browser=await chromium.launch({executablePath:process.env.CHROMIUM||'/usr/bin/chromium'})
  const page=await browser.newPage({viewport:{width:1600,height:1200},locale:'zh-CN'})
  configureReview(page)
  const requests=[],errors=[]
  page.context().on('request',r=>requests.push([r.method(),r.url()]))
  page.on('pageerror',e=>errors.push(e.message))
  page.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,160))})
  page.on('websocket',ws=>errors.push(ws.url()))
  const response=await page.goto(url)
  assert.equal(response.status(),200)
  assert.equal(Number(response.headers()['content-length']),expected.length)
  const good=await waitForReader(page,'cases/good')
  await good.locator('.status.pass').waitFor()
  await page.locator('#steps a[href="#cases/pr"]').click()
  const view=await waitForReader(page,'cases/pr')
  assert.match(await view.locator('.del').last().innerText(),/reserve\(/)
  assert.match(await view.locator('.hitline').innerText(),/stock\.set/)
  await view.locator('.loc').filter({hasText:'checkout.ts:9:17'}).click()
  assert.match(await view.locator('.target').innerText(),/stock\.set\(sku, left - qty\)/)
  await page.keyboard.press('Escape')

  await page.locator('nav a[href="#maps"]').click()
  const {map}=await waitForMaps(page)
  await map.locator('.node[aria-label="订单中心"]').click()
  await map.locator('.rule select').selectOption({label:'bulk'})
  assert.equal(await map.locator('.terminal code').innerText(),'invaria route bulk ReserveBulk')
  await map.locator('.rule .path').click()
  const write=map.locator('dialog .steps button').filter({hasText:'src/inventory/hold.c:6:5'})
  await write.waitFor()
  if(out)await page.mouse.move(1,1)
  const screenshot=out?await page.screenshot({animations:'disabled'}):null
  await write.click()
  assert.match(await map.locator('.target').innerText(),/Bulk\[sku\] -= qty/)

  await page.locator('nav a[href="#eval"]').click()
  const dashboard=await waitForReader(page,'eval')
  await dashboard.locator('nav a[href="#case/stock/retry"]').click()
  const retry=dashboard.locator('details[open][id="case/stock/retry"]')
  assert.match(await retry.innerText(),/库存行为测试失败.*12 → 9 → 6 → 9/s)
  assert.equal(page.url(),url+'#eval')
  await page.close()
  assert.deepEqual(requests.filter(([,u])=>u!==url+'favicon.ico'),[['GET',url]])
  assert.deepEqual(errors,[])
  const result={browser:browser.version(),sha256:createHash('sha256').update(expected).digest('hex'),
    transport:'loopback HTTP',browserRequests:requests.length,externalRequests:0,
    checks:['PR diff and checkout.ts:9:17','ReserveBulk to hold.c:6:5','stock/retry 12 → 9 → 6 → 9']}
  if(out){
    fs.mkdirSync(out)
    fs.writeFileSync(path.join(out,'review-path.png'),screenshot)
    fs.writeFileSync(path.join(out,'loopback.json'),JSON.stringify(result,null,2)+'\n')
  }
  console.log('PASS',JSON.stringify(result))
}finally{
  try{await browser?.close()}finally{await close()}
}
