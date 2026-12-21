import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { root } from './fixture.mjs'
import { offlineBrowser } from './browser-fixture.mjs'
import { additional } from './variations.mjs'

const out = path.join(root,'output/extended')
const { open,shot,mark,finish,browser } = await offlineBrowser(out)
const read = name => JSON.parse(fs.readFileSync(path.join(out,name,'model.json')))

async function issue(page,m,i) {
  const d = m.diagnostics[i]
  const source = m.sources[d.file].split('\n')[d.line-1].trim()
  await page.locator('.issue').nth(i).click()
  assert.equal((await page.locator('.loc').innerText()).trim(),[d.file,d.line,d.column].join(':'))
  assert((await page.locator('.hitline').innerText()).includes(source))
  await page.locator('.loc').click()
  assert((await page.locator('.target').innerText()).includes(source))
  await page.keyboard.press('Escape')
}

try {
  for(const lang of additional) {
    const page = await open(lang+'/good')
    const m = read(lang+'/good')
    assert.equal(await page.locator('.node').count(),4)
    assert.equal(await page.locator('.edge').count(),3)
    if(lang==='interop') {
      await shot(page,'interop-map')
      await page.locator('.edge[aria-label="订单中心 → 库存中心"] text').click()
      assert.match(await page.locator('dialog').innerText(),/Reserve\(\) · C ABI i32\(i32,i32\)/)
      await page.locator('dialog .row').click()
      assert.match(await page.locator('.target').innerText(),/reserve_native/)
      await shot(page,'interop-abi')
      await page.locator('dialog .links button').filter({hasText:'Reserve()'}).click()
      assert.match(await page.locator('dialog h2').innerText(),/api\.cpp/)
      assert.match(await page.locator('dialog .links').innerText(),/Hold\(\) · C ABI i32\(i32,i32\)/)
    } else {
      await page.locator('.inspector .row').first().click()
    }
    assert((await page.locator('.target').innerText()).includes('Reserve'))
    if(['bridge','hybrid','cgo'].includes(lang)) {
      assert.match(await page.locator('dialog h2').innerText(),/mod\.rs/)
      await page.locator('dialog .links button').filter({hasText:'Validate()'}).click()
      assert.match(await page.locator('dialog h2').innerText(),/api\.cpp/)
      await shot(page,lang+'-abi')
    }
    await page.locator('dialog .links button').filter({hasText:'Hold()'}).click()
    const write = m.facts.accesses.find(a=>a.kind==='write')
    await page.locator('dialog .links button').filter({hasText:'写入 Stock'}).first().click()
    assert((await page.locator('.target').innerText()).includes(m.sources[write.file].split('\n')[write.line-1].trim()))
    await page.keyboard.press('Escape')
    await page.locator('.node[aria-label="库存账本"]').click()
    await page.locator('.inspector .row').first().click()
    assert.match(await page.locator('.target').innerText(),/Stock/)
    await page.close()
    mark(lang+' entry → helper → exact write, ledger → declaration')
    const pr = await open(lang+'/pr')
    assert.equal(await pr.locator('.edge.danger').count(),1)
    if(lang==='interop') await shot(pr,'interop-pr')
    if(lang==='bridge') await shot(pr,'bridge-pr')
    if(lang==='cgo') await shot(pr,'cgo-pr')
    await issue(pr,read(lang+'/pr'),0)
    await pr.close()
    mark(lang+' PR → exact patch and source')
  }
  const page = await open('warehouse/good',1600,1050)
  const model = read('warehouse/good')
  assert.equal(await page.locator('.node').count(),7)
  assert.equal(await page.locator('.edge').count(),9)
  await page.locator('.node[aria-label="订单中心"]').click()
  const orders=await page.locator('.rule select option').allTextContents()
  assert.deepEqual(orders,model.entities.map(e=>e.id))
  await page.locator('.rule select').selectOption({label:'quarantine'})
  assert.match(await page.locator('.terminal code').innerText(),/quarantine Receive/)
  mark('caller module lists all 13 relevant owner contracts')
  await page.locator('.node[aria-label="库存账本"]').click()
  for(const e of model.entities) {
    await page.locator('.rule select').selectOption({label:e.id})
    const command = await page.locator('.terminal code').innerText()
    assert.equal(command,'invaria route '+e.id+' '+e.entries[0].split('#')[1])
    await page.locator('.rulehead .row').click()
    const sym = model.facts.symbols.find(s=>s.id===e.binding)
    assert.equal((await page.locator('dialog h2').innerText()).trim(),sym.file+':'+sym.line)
    await page.keyboard.press('Escape')
  }
  await page.locator('.rule select').selectOption({label:'bulk'})
  await shot(page,'warehouse-map')
  await page.close()
  mark('one 16-language model → 13 distinct route commands and declarations')
  const pr = await open('warehouse/pr',1600,1100)
  const bad = read('warehouse/pr')
  assert.equal(await pr.locator('.edge.danger').count(),1)
  assert.equal(await pr.locator('.issue').count(),13)
  for(let i=0;i<13;i++) await issue(pr,bad,i)
  await pr.close()
  mark('one folded edge → 13 exact PR patches, diagnostics and source lines')
  const mobile = await open('interop/pr',390,844)
  await issue(mobile,read('interop/pr'),0)
  assert(await mobile.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await mobile.close()
  mark('mobile cross-language review and source navigation')
  finish()
} finally { await browser.close() }
