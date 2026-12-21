// Test trusted review archives only. The HTML and both sandboxed children run unchanged.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { chromium } from 'playwright-core'
import { configureReview, waitForMaps, waitForReader } from './navigation.mjs'

const [file,...extra]=process.argv.slice(2)
assert(file && !extra.length,'Use node scripts/review/navigation-test.mjs Invaria-review.html')
const html=fs.readFileSync(file),url='https://invaria.invalid/review'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const archive=html.toString().split('<script id="archive" type="application/json">')[1].split('</script>')[0]
const {entries}=JSON.parse(archive)
const maps=gunzipSync(Buffer.from(entries.maps.body,'base64'))
assert.equal(sha(maps),entries.maps.sha256)
const errors=[],checks=[]
const browser=await chromium.launch({executablePath:process.env.CHROMIUM||'/usr/bin/chromium'})
try {
  for(const fallback of [false,true]){
    const page=await browser.newPage({viewport:{width:320,height:844},locale:'zh-CN',offline:true})
    configureReview(page)
    const requests=[]
    page.on('request',r=>{if(!r.url().startsWith('blob:'))requests.push(r.url())})
    page.on('pageerror',e=>errors.push(e.message))
    page.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,180))})
    page.on('websocket',ws=>errors.push(ws.url()))
    await page.route(url,route=>route.fulfill({contentType:'text/html; charset=utf-8',body:html}))
    await page.addInitScript(({size,fallback})=>{
      if(window!==top)return
      if(fallback)Object.defineProperty(Uint8Array,'fromBase64',{value:undefined})
      const read=Response.prototype.arrayBuffer
      const probe=window.mapProbe={hits:0,done:0}
      Response.prototype.arrayBuffer=async function(...args){
        const result=await read.apply(this,args)
        if(result.byteLength!==size)return result
        probe.hits++
        // Hold the first reply until both waits are armed, the second until we switch tabs.
        if(!fallback)await new Promise(resolve=>{probe.release=resolve})
        probe.done++
        return result
      }
    },{size:maps.length,fallback})
    const reader=page.frameLocator('#reader')
    const click=id=>page.locator('nav a[href="#'+id+'"]').click()
    const held=()=>page.waitForFunction(()=>typeof mapProbe.release==='function')
    const save=async key=>{
      const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#save').click()])
      assert.equal(download.suggestedFilename(),'Invaria-'+entries[key].name+'.html')
      const bytes=fs.readFileSync(await download.path())
      assert.equal(sha(bytes),entries[key].sha256)
      if(key==='maps')assert(bytes.equals(maps))
    }
    const response=await page.goto(url)
    assert.equal(response.status(),200)
    assert.equal(await page.evaluate(()=>navigator.onLine),false)
    const initial=await waitForReader(page,'cases/good')
    await initial.locator('.status.pass').waitFor()
    const native=await page.evaluate(()=>typeof Uint8Array.fromBase64==='function')
    if(fallback)assert(!native)
    await click('maps')
    if(!fallback)await held()
    const start=performance.now()
    const check={fallback,native}
    const old=async()=>{
      if(fallback)return
      try {await reader.frameLocator('#map').locator('.status.pass').waitFor()}
      catch(e){
        assert.equal(e.name,'TimeoutError')
        assert.match(e.message,/^locator\.waitFor: Timeout 15000ms exceeded/)
        check.oldMs=Math.round(performance.now()-start)
        check.oldError=e.message.split('\n')[0]
        return
      }
      assert.fail('Old 15 s locator unexpectedly passed')
    }
    const ready=waitForMaps(page).then(result=>{
      check.readyMs=Math.round(performance.now()-start)
      return result
    })
    const [{map,view}]=await Promise.all([ready,old(),!fallback&&page.evaluate(()=>{
      const t=performance.now()
      setTimeout(()=>{
        mapProbe.delayMs=Math.round(performance.now()-t)
        mapProbe.release()
        delete mapProbe.release
      },16_000)
    })])
    if(!fallback){
      check.delayMs=await page.evaluate(()=>mapProbe.delayMs)
      assert(check.delayMs>15_000 && check.readyMs>check.oldMs)
    }
    assert.equal(page.url(),url+'#maps')
    assert.equal(await view.locator('#project').inputValue(),'warehouse')
    assert.equal(await view.locator('#state').inputValue(),'good')
    assert(await map.locator('.status.pass').isVisible())
    await save('maps')
    if(!fallback){
      await click('stats')
      await page.locator('#comparison').waitFor()
      await click('maps')
      await held()
      await click('cases')
      const currentReader=await waitForReader(page,'cases/good')
      await currentReader.locator('.status.pass').waitFor()
      const current=await page.locator('#save').getAttribute('href')
      await page.evaluate(async()=>{
        mapProbe.release()
        // Let the resumed show() finish its microtasks before checking the live download.
        await new Promise(resolve=>setTimeout(resolve,0))
      })
      assert.equal(page.url(),url+'#cases')
      assert.equal(await page.locator('#save').getAttribute('href'),current)
      assert.equal(await page.locator('#reader').count(),1)
      assert(await currentReader.locator('.status.pass').isVisible())
      await save('cases/good')
      check.lateReply='cases/good'
    }
    const expected=fallback?1:2
    assert.deepEqual(await page.evaluate(()=>[mapProbe.hits,mapProbe.done]),[expected,expected])
    await page.close()
    assert.deepEqual(requests,[url])
    assert.deepEqual(errors,[])
    checks.push(check)
  }
  console.log('PASS',JSON.stringify({browser:browser.version(),sha256:sha(html),mapBytes:maps.length,
    mapSha256:sha(maps),project:'warehouse/good',checks,externalRequests:0,errors},null,2))
} finally {await browser.close()}
