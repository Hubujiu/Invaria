import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { render } from '../render.mjs'

export async function offlineBrowser(out) {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium'})
  const errors = []
  const checks = []
  const mark = name => { checks.push(name); console.log('PASS',name) }
  const shot = async(page,name) => page.screenshot({path:path.join(out,name+'.png'),
    fullPage:await page.locator('dialog[open]').count()===0})
  async function open(name,width=1500,height=990) {
    const page = await browser.newPage({ viewport: { width,height },locale:'zh-CN',offline:true })
    // A cold document load includes parsing the whole offline report.
    // Keep actions on a short deadline, even on a busy CI worker.
    page.setDefaultNavigationTimeout(30_000)
    page.setDefaultTimeout(4000)
    page.on('pageerror',e=>errors.push(e.message))
    page.on('request',req=>errors.push(req.url()))
    const dir = path.join(out,name)
    const html = fs.readFileSync(path.join(dir,'index.html'),'utf8')
    assert.equal(render(JSON.parse(fs.readFileSync(path.join(dir,'model.json'))))===html,true,'stale HTML, rerun npm run accept')
    await page.setContent(html)
    await page.locator('#graph').waitFor()
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    return page
  }
  function finish() {
    assert.deepEqual(errors,[])
    mark('no page errors, no network requests')
    fs.writeFileSync(path.join(out,'browser.json'),JSON.stringify({browser:browser.version(),offline:true,checks,errors},null,2)+'\n')
  }
  return { open, shot, mark, finish, browser }
}
