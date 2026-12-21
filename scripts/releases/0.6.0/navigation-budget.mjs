import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {setTimeout as sleep} from 'node:timers/promises'
import {chromium} from 'playwright-core'
import {dashboard} from '../../../compiler/eval/presentation.mjs'

// This 0.6.0 release experiment takes ~25 s. Run only in a network namespace
// with Chrome installed. A delayed response is a control, not a timing claim
// about any specific CI worker.
const read=file=>readFileSync(new URL('../../../'+file,import.meta.url))
const result=JSON.parse(read('docs/gate/evidence/eval.json'))
assert.equal(result.rows.length,1520)
assert.deepEqual(JSON.parse(read('output/eval/result.json')),result)
function timeouts(module,expected){
  const source=read(module).toString()
  const value=key=>{
    const matches=[...source.matchAll(/page\.setDefault(Navigation)?Timeout\(([0-9_]+)\)/g)]
      .filter(match=>(match[1]||'')===key)
    assert.equal(matches.length,1,module+' '+key)
    return Number(matches[0][2].replaceAll('_',''))
  }
  const actual={action:value(''),document:value('Navigation')}
  assert.deepEqual(actual,{action:expected,document:30000})
  return actual
}
const evaluation=timeouts('compiler/eval/browser.mjs',5000)
const map=timeouts('compiler/test/browser-fixture.mjs',4000)

const body=read('output/eval/index.html')
const sha=b=>createHash('sha256').update(b).digest('hex')
assert.equal(sha(body),sha(dashboard(result)),'Stale dashboard')
const url='https://invaria.invalid/evaluation', hash='#case/database/rusqlite/rollback'
const devices=readFileSync('/proc/net/dev','utf8').trim().split('\n').slice(2).map(line=>line.split(':')[0].trim())
assert.deepEqual(devices,['lo'])
const browser=await chromium.launch({executablePath:process.env.CHROMIUM||'/usr/bin/chromium'})
const log={node:process.version,playwright:createRequire(import.meta.url)('playwright-core/package.json').version,
  chromium:browser.version(),devices,budgetsMs:{evaluation,map},receipt:result.sha256,bytes:body.length,sha256:sha(body),unexpected:[],errors:[]}
const elapsed=t=>Math.round(performance.now()-t)
async function expectTimeout(run,method) {
  const t=performance.now()
  try { await run() } catch(e) {
    const error=e.message.split('\n')[0]
    assert.equal(e.name,'TimeoutError')
    assert.equal(error,method+': Timeout 5000ms exceeded.')
    return {error,elapsedMs:elapsed(t)}
  }
  assert.fail('Expected a 5 s timeout in '+method)
}
try {
  for(const setting of ['old','new']) {
    const entry=log[setting]={delayMs:[]}, replies=[]
    const page=await browser.newPage({viewport:{width:1360,height:1040},offline:true,locale:'zh-CN'})
    page.setDefaultTimeout(evaluation.action)
    if(setting==='new') page.setDefaultNavigationTimeout(evaluation.document)
    const permitted=r=>r.resourceType()==='document'&&r.url().split('#')[0]===url
    page.on('request',r=>{if(!permitted(r)) log.unexpected.push(r.url())})
    page.on('pageerror',e=>log.errors.push(e.message))
    page.on('console',m=>{if(m.type()==='error') log.errors.push(m.text())})
    await page.route('**/*',route=>{
      if(!permitted(route.request())) return route.abort()
      const t=performance.now()
      const reply=sleep(6000).then(()=>{
        entry.delayMs.push(elapsed(t))
        return route.fulfill({contentType:'text/html; charset=utf-8',body})
      })
      replies.push(reply)
      return reply
    })
    const count=async n=>{
      await page.waitForFunction(text=>document.querySelector('output')?.textContent===text,n+' / 1520')
      const total=await page.locator('details[data-section]').count()
      const visible=await page.locator('details[data-section]:visible').count()
      assert.equal(total,1520)
      assert.equal(visible,n)
      return {total,visible}
    }
    const navigate=async (run,fragment,n)=>{
      const t=performance.now(), response=await run(), elapsedMs=elapsed(t)
      assert.equal(response.status(),200)
      assert.equal(page.url(),url+fragment)
      assert.equal(await page.evaluate(()=>navigator.onLine),false)
      const sha256=sha(await response.body())
      assert.equal(sha256,log.sha256)
      return {elapsedMs,sha256,fragment:new URL(page.url()).hash,...await count(n)}
    }
    if(setting==='old') entry.goto=await expectTimeout(()=>page.goto(url),'page.goto')
    else {
      entry.goto=await navigate(()=>page.goto(url),'',1520)
      await page.locator('a[href="'+hash+'"]').first().click()
      await count(1)
      const rollback=page.locator('details[open][id="'+hash.slice(1)+'"]')
      await rollback.waitFor({state:'visible'})
      entry.reload=await navigate(()=>page.reload(),hash,1)
      assert(await rollback.isVisible())
      entry.reload.balance=await rollback.locator('.balance').innerText()
      assert.match(entry.reload.balance,/12 → 12 件/)
      await page.getByRole('button',{name:'重置'}).click()
      entry.reset=await count(1520)
      entry.missingButton=await expectTimeout(()=>page.locator('#missing-budget-test-button').click(),'locator.click')
    }
    await Promise.all(replies)
    await page.close()
    assert.equal(replies.length,setting==='old'?1:2)
    assert.deepEqual(log.unexpected,[])
    assert.deepEqual(log.errors,[])
  }
  // The map fixture uses setContent. One intentionally slow document
  // subresource keeps the load event pending beyond its 4 s action deadline.
  const page=await browser.newPage({offline:true})
  page.setDefaultTimeout(map.action)
  page.setDefaultNavigationTimeout(map.document)
  const css='https://invaria.invalid/delay.css'
  let requests=0
  page.on('pageerror',e=>log.errors.push(e.message))
  await page.route('**/*',async route=>{
    if(route.request().url()!==css||route.request().resourceType()!=='stylesheet'){
      log.unexpected.push(route.request().url())
      return route.abort()
    }
    requests++
    await sleep(5000)
    await route.fulfill({contentType:'text/css',body:'main{color:rgb(12,34,56)}'})
  })
  const t=performance.now()
  await page.setContent('<link rel="stylesheet" href="'+css+'"><main>库存</main>')
  log.content={elapsedMs:elapsed(t),requests,color:await page.locator('main').evaluate(el=>getComputedStyle(el).color)}
  assert.equal(log.content.color,'rgb(12, 34, 56)')
  assert.equal(requests,1)
  assert(log.content.elapsedMs>map.action)
  assert.deepEqual(log.errors,[])
  assert.deepEqual(log.unexpected,[])
  await page.close()
  console.log(JSON.stringify(log,null,2))
} finally {await browser.close()}
