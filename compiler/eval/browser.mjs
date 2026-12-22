import assert from 'node:assert/strict'
import fs from 'node:fs'
import { chromium } from 'playwright-core'

export async function offline(run) {
  const executablePath = [process.env.INVARIA_CHROMIUM,chromium.executablePath(),'/usr/bin/chromium','/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(name=>name && fs.existsSync(name))
  assert(executablePath,'Set INVARIA_CHROMIUM to an installed Chromium or Chrome binary')
  const browser = await chromium.launch({executablePath,headless:true})
  const context = await browser.newContext({offline:true,viewport:{width:1360,height:820}})
  const failures = []
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(3500)
    page.on('request',request=>failures.push('network '+request.url()))
    page.on('console',message=>{ if(message.type()==='error') failures.push(message.text()) })
    page.on('pageerror',error=>failures.push(error.message))
    const result = await run(page)
    assert.deepEqual(failures,[])
    return result
  } finally {
    await context.close()
    await browser.close()
  }
}

export async function load(page,html) {
  // Exercise the exact exported bytes with no server or filesystem access
  // by the page. No scripts are injected into the document under test.
  await page.goto('about:blank')
  await page.setContent(html)
  await page.locator('#app header').waitFor()
  await page.evaluate(()=>document.fonts.ready)
  return page.locator('#data').evaluate(n=>JSON.parse(n.textContent))
}
