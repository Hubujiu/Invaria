import fs from 'node:fs'
import assert from 'node:assert/strict'
import path from 'node:path'
import { encode } from 'gpt-tokenizer/encoding/o200k_base'
import { root } from './fixture.mjs'
import { offlineBrowser } from './browser-fixture.mjs'

const dir=process.argv[2], record={encoding:'o200k_base'}
const read=file=>fs.readFileSync(path.join(dir,file),'utf8')
const model=JSON.parse(read('good/model.json'))
const selected=Object.keys(model.sources).filter(f=>f.includes('orders/branch')).at(-1)
const expected=model.facts.calls.filter(c=>c.to.endsWith('#Reserve')).length
const text=read('route.txt')
record.fullTokens=encode(Object.entries(model.sources).map(([file,body])=>file+'\n'+body).join('\n')).length
record.routeTokens=encode(text).length
record.routeFiles=new Set([...text.matchAll(/(src\/[\w/.-]+):\d+/g)].map(m=>m[1])).size
const { browser, open, finish, mark }=await offlineBrowser(dir)
const shot=(page,name)=>page.screenshot({path:path.join(root,'output/prod',name+'.png')})
try {
  const page=await open('good',1480,1020)
  assert.equal(await page.locator('.node').count(),4)
  await page.locator('.path').click()
  record.observedCallers=Number(await page.locator('.path-info .proof-head em').innerText())
  assert.equal(record.observedCallers,expected)
  assert.equal(await page.locator('.routes button').count(),8)
  mark('all entry callers counted, eight routes on the first page')
  await shot(page,'capacity')
  const filter=page.locator('dialog .sites input')
  await filter.fill(selected+':2')
  assert.equal(await page.locator('.routes button').count(),1)
  await filter.press('Enter')
  assert.match(await page.locator('.target').innerText(),/return Reserve/)
  await page.locator('dialog [data-act=back]').click()
  assert.equal(await filter.inputValue(),selected+':2')
  mark('find the last caller without stepping through intervening pages')
  await shot(page,'capacity-filter')
  await page.keyboard.press('Escape')
  await page.keyboard.press('/')
  await page.locator('dialog input').fill(selected+':2')
  await page.keyboard.press('Enter')
  assert.match(await page.locator('.target').innerText(),/return Reserve/)
  mark('open the last generated caller by file and line')
  await page.close()

  const pr=await open('pr',1480,1020)
  assert.equal(await pr.locator('.issue').count(),1)
  assert.equal(await pr.locator('.edge.danger').count(),1)
  await pr.locator('.issue').click()
  const loc=await pr.locator('.loc').innerText()
  assert.equal(loc.trim(),selected+':3:33')
  assert.match(await pr.locator('.hitline').innerText(),/Stock\.clear\(\)/)
  await shot(pr,'capacity-pr')
  await pr.locator('.loc').click()
  assert.match(await pr.locator('.target').innerText(),/Stock\.clear\(\)/)
  mark('last generated caller reported in PR, exact patch and source')
  await pr.close()
  finish()
  record.browser=browser.version()
  record.ui=JSON.parse(read('browser.json'))
  console.log(JSON.stringify(record))
} finally { await browser.close() }
