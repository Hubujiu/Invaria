import fs from 'node:fs'
import assert from 'node:assert/strict'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { json, hash } from '../snapshot.mjs'
import { root } from './inputs.mjs'
import { dashboard } from './presentation.mjs'

const out=path.join(root,'output/eval')
const html=fs.readFileSync(path.join(out,'index.html'),'utf8')
const result=JSON.parse(fs.readFileSync(path.join(out,'result.json')))
assert(html===dashboard(result),'Stale evaluation page')
const browser=await chromium.launch({executablePath:process.env.CHROMIUM||'/usr/bin/chromium'})
const errors=[],checks=[]
try {
  for(const mobile of [false,true]) {
    const viewport=mobile?{width:390,height:844}:{width:1360,height:1040}
    const page=await browser.newPage({viewport,offline:true,locale:'zh-CN'})
    page.setDefaultTimeout(5000)
    page.on('pageerror',e=>errors.push(e.message))
    page.on('request',r=>errors.push(r.url()))
    page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
    await page.setContent(html)
    const count=async n=>{
      assert.equal(await page.locator('details:visible').count(),n)
      assert.equal(await page.locator('output').innerText(),n+' / '+result.rows.length)
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    }
    await count(result.rows.length)
    await page.screenshot({path:path.join(out,mobile?'eval-mobile.png':'eval.png')})
    await page.locator('select').selectOption('policy')
    await count(result.summary.categories.policy)
    await page.locator('input').fill('relax-only')
    await count(1)
    await page.locator('details:visible summary').click()
    assert.match(await page.locator('details[open] pre').innerText(),/OWNER_WRITE@src\/orders\/checkout.ts:9:17/)
    await page.locator('button').click()
    await page.locator('select').selectOption('jvm')
    await count(result.summary.categories.jvm)
    await page.locator('input').fill('openReceiver')
    await count(1)
    await page.locator('details:visible summary').click()
    const sample=page.locator('details:visible .detail')
    assert.match(await sample.innerText(),/12 → 9 → 11.+12 → 9 → 9/s)
    assert.match(await sample.innerText(),/99\s+return \(boolean\)h\.bindTo\(incoming\)/)
    await sample.scrollIntoViewIfNeeded()
    if(!mobile)await page.screenshot({path:path.join(out,'eval-jvm.png')})
    await page.locator('button').click()
    await page.locator('select').selectOption('unknown')
    await count(result.summary.states.unknown)
    await page.locator('select').selectOption('db-review')
    await count(result.database.uncertainWrites+result.database.reviewNonWrites)
    await page.locator('input').fill('not-in-evidence')
    await count(0)
    assert(await page.locator('#empty').isVisible())
    await page.locator('button').click()
    await count(result.rows.length)
    checks.push({viewport,filters:true,reset:true,policyEvidence:true,jvmBalances:true})
    await page.close()
  }
  assert.deepEqual(errors,[])
  fs.writeFileSync(path.join(out,'browser.json'),json({browser:browser.version(),offline:true,sha256:hash(html),checks,errors}))
  console.log('PASS offline evaluation dashboard, desktop, mobile, filtering, PR evidence, reset')
} finally {await browser.close()}
