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
// Allow a real reload at a fragment while retaining an offline browser
// context, including on hosts that disable file:// navigation.
const url='https://invaria.invalid/evaluation'
assert(html===dashboard(result),'Stale evaluation page')
const browser=await chromium.launch({executablePath:process.env.CHROMIUM||'/usr/bin/chromium'})
const errors=[],checks=[]
try {
  for(const mobile of [false,true]) {
    const viewport=mobile?{width:390,height:844}:{width:1360,height:1040}
    const page=await browser.newPage({viewport,offline:true,locale:'zh-CN'})
    page.setDefaultTimeout(5000)
    page.on('pageerror',e=>errors.push(e.message))
    page.on('request',r=>{if(r.resourceType()!=='document'||r.url().split('#')[0]!==url)errors.push(r.url())})
    await page.route(url,route=>route.fulfill({contentType:'text/html; charset=utf-8',body:html}))
    page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
    await page.goto(url)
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
    await page.locator('select').selectOption('go-method')
    await count(result.summary.categories['go-method'])
    await page.locator('input').fill('go-method/ReflectedConditional')
    await count(1)
    await page.locator('details:visible summary').click()
    const go=page.locator('details:visible .detail')
    assert.match(await go.innerText(),/12 → 9 → 9.+12 → 9 → 11/s)
    assert.match(await go.innerText(),/68\s+return r\.ValueOf\(Port\.Take\).*UNRESOLVED@68:10/s)
    await go.scrollIntoViewIfNeeded()
    if(!mobile)await page.screenshot({path:path.join(out,'eval-go.png')})
    await page.locator('button').click()
    await page.locator('select').selectOption('unknown')
    await count(result.summary.states.unknown)
    await page.locator('select').selectOption('db-review')
    await count(result.database.uncertainWrites+result.database.reviewNonWrites)
    const client='client-rusqlite'
    await page.locator('select').selectOption(client)
    await count(result.rows.filter(r=>r.id.startsWith('database/rusqlite/')).length)
    const ids=result.rows.filter(r=>r.runtime)
    assert.equal(await page.locator('.proof-grid').count(),ids.length)
    assert.equal(await page.locator('.proof-grid .source').count(),ids.length)
    const group=page.locator('#breakdown')
    assert(await group.isVisible())
    assert.equal(Number(await group.locator('[data-count=precise]').innerText()),
      ids.filter(r=>r.id.startsWith('database/rusqlite/')&&r.observed.classification==='write').length)
    const open=async id=>{
      await page.locator('a[href="#case/database/'+id+'"]').first().click()
      const row=page.locator('details[open][id="case/database/'+id+'"]')
      await row.waitFor({state:'visible'})
      await count(1)
      return row
    }
    const rollback=await open('rusqlite/rollback')
    assert.match(await rollback.locator('mark').innerText(),/^tx.execute/)
    assert.match(await rollback.locator('.balance').innerText(),/12 → 12 件/)
    assert.match(await rollback.locator('.statements').innerText(),/BEGIN.*UPDATE.*ROLLBACK/s)
    assert.match(await rollback.innerText(),/行更新通知\s+UPDATE/)
    assert.match(page.url(),/#case\/database\/rusqlite\/rollback$/)
    await page.reload()
    await count(1)
    assert(await rollback.isVisible())
    await page.locator('#results').evaluate(el=>el.scrollIntoView())
    await page.locator('#results').screenshot({path:path.join(out,mobile?'eval-database-mobile.png':'eval-database.png')})
    const late=await open('tag/late')
    assert.match(await late.innerText(),/12 → 9 件.+另一连接读到\s+12 件/s)
    assert.match(await late.innerText(),/未归档 SQL 原文/)
    await page.locator('a[href="#group/false-block"]').click()
    await page.waitForFunction(()=>document.querySelector('select').value==='false-block')
    await count(result.database.reviewNonWrites)
    assert.equal(await page.locator('details:visible[data-bucket=false-block]').count(),result.database.reviewNonWrites)
    await page.locator('button').click()
    await page.locator('select').selectOption(client)
    await page.locator('input').fill('database/rusqlite/no_step')
    await count(1)
    await page.locator('details:visible summary').click()
    assert.match(await page.locator('details:visible').innerText(),/没有记录到执行的 SQL/)
    await page.locator('input').fill('not-in-evidence')
    await count(0)
    assert(await page.locator('#empty').isVisible())
    await page.locator('button').click()
    await count(result.rows.length)
    checks.push({viewport,filters:true,reset:true,policyEvidence:true,jvmBalances:true,goBalances:true,
      databaseSnippets:ids.length,sharedCase:true,rollback:true,lateCursor:true,inactiveCursor:true,falseBlocks:true})
    await page.close()
  }
  assert.deepEqual(errors,[])
  fs.writeFileSync(path.join(out,'browser.json'),json({browser:browser.version(),offline:true,sha256:hash(html),checks,errors}))
  console.log('PASS offline evaluation dashboard, desktop, mobile, filtering, PR evidence, reset')
} finally {await browser.close()}
