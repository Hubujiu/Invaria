import path from 'node:path'
import assert from 'node:assert/strict'
import { offlineBrowser } from './browser-fixture.mjs'
import { root } from './fixture.mjs'

const out = path.join(root,'output/accept')
const { open, shot, mark, finish, browser } = await offlineBrowser(out)

try {
  const p = await open('good')
  assert.equal(await p.locator('.node').count(),6)
  assert.equal(await p.locator('.edge').count(),6)
  assert.equal(await p.locator('.danger').filter({hasText:'违规'}).count(),0)
  assert.match(await p.locator('.inspector').innerText(),/重试不会重复扣减/)
  await shot(p,'map')
  mark('overview with 6 nodes, 6 relations and current commentary')
  await p.locator('.edge.write[aria-label="订单中心 → 库存中心"] text').click()
  assert.match(await p.locator('dialog').innerText(),/checkout → reserve/)
  await p.locator('dialog .row').filter({hasText:'checkout'}).click()
  assert.match(await p.locator('.target').innerText(),/reserve\(id/)
  await p.locator('dialog .links button').filter({hasText:'reserve'}).click()
  assert.match(await p.locator('.target').innerText(),/function reserve/)
  await p.locator('dialog .links button').filter({hasText:'hold'}).click()
  await p.locator('dialog .links button').filter({hasText:'stock.set'}).first().click()
  assert.match(await p.locator('.target').innerText(),/stock.set\(sku, current - qty\)/)
  await shot(p,'source')
  await p.keyboard.press('Escape')
  mark('edge → call → definition → internal implementation → exact stock write')
  await p.keyboard.press('/')
  await p.locator('input').fill('支付')
  await p.locator('dialog .file').filter({hasText:'支付服务'}).click()
  assert.match(await p.locator('.identity').innerText(),/payments/)
  await p.locator('[data-act=plus]').click()
  assert.equal(await p.locator('.scale').innerText(),'125%')
  await p.locator('[data-act=fit]').click()
  await p.locator('[data-act=full]').click()
  assert.equal(await p.locator('.expanded').count(),1)
  await p.keyboard.press('Escape')
  assert.equal(await p.locator('.expanded').count(),0)
  mark('search, focus, zoom and expand')
  await p.close()

  const pr = await open('pr')
  assert.equal(await pr.locator('.edge.danger').count(),1)
  assert.match(await pr.locator('.hitline').innerText(),/stock.set/)
  assert.match(await pr.locator('.loc').innerText(),/checkout.ts:9:17/)
  assert.match(await pr.locator('.del').last().innerText(),/reserve\(/)
  await shot(pr,'pr')
  await pr.locator('.loc').click()
  assert.match(await pr.locator('.target').innerText(),/stock.set/)
  await pr.keyboard.press('Escape')
  await pr.locator('.node[aria-label="订单中心"]').click()
  assert.match(await pr.locator('.inspector').innerText(),/旧解说已隐藏/)
  await pr.locator('.edge.danger text').click()
  assert.equal(await pr.locator('.hitline').count(),1)
  await pr.locator('.stale').click()
  assert.equal(await pr.locator('dialog .file').count(),4)
  await pr.close()
  mark('PR edge → real diff → line 9, stale notes hidden')
  for (const [file,expected] of [['unknown','静态证据不足'],['review','门禁待审批'],['relaxed','保留 1'],['fixed','修复 1']]) {
    const page = await open(file)
    assert((await page.locator('body').innerText()).includes(expected),expected)
    if (file==='relaxed') {
      assert.equal(await page.locator('.policy-effects .widened').count(),2)
      assert.match(await page.locator('.policy-effects li').first().innerText(),/src\/orders[\s\S]*订单中心 → 库存中心/)
      assert.match(await page.locator('.delta-note').innerText(),/1 条基线诊断/)
      await shot(page,'policy-effects')
      await page.locator('.delta-note button').click()
      assert.match(await page.locator('.target').innerText(),/stock.set/)
      await page.keyboard.press('Escape')
      await page.setViewportSize({width:390,height:844})
      await page.locator('.policy-effects strong').click()
      await page.locator('.policy-effects').scrollIntoViewIfNeeded()
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
      await shot(page,'policy-effects-mobile')
      await page.setViewportSize({width:1500,height:1000})
      await page.locator('summary').first().click()
      assert.match(await page.locator('details .diff').innerText(),/inventory/)
      await shot(page,'policy')
      mark('policy-only directory change → two expansions, baseline-only finding and precise stock write')
    }
    await page.close()
    mark(file+' '+expected)
  }
  for (const [w,h] of [[1280,800],[980,850],[390,844]]) {
    for (const name of ['good','pr']) {
      const page = await open(name,w,h)
      if (w===390) {
        assert(await page.locator('.viewport').evaluate(el=>el.scrollWidth<=el.clientWidth))
        if (name==='good') await shot(page,'mobile')
        await page.locator('.node[aria-label="库存中心"]').click()
        await page.locator('.inspector .row').first().click()
        assert.match(await page.locator('.target').innerText(),/function reserve/)
        assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
      }
      await page.close()
    }
    mark(w+'×'+h+' layout')
  }
  finish()
} finally {
  await browser.close()
}
