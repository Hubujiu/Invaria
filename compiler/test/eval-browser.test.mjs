import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { offline, load } from '../eval/browser.mjs'
import { dashboard } from '../eval/dashboard.mjs'

test('offline evidence matches the JSON and supports drilldown, filtering and narrow screens',async ()=>{
  const report = JSON.parse(fs.readFileSync(new URL('../../docs/gate/evidence/eval-v3.json',import.meta.url)))
  const html = fs.readFileSync(new URL('../../docs/gate/evidence/eval-v3.html',import.meta.url),'utf8')
  assert.equal(dashboard(report),html)
  await offline(async page=>{
    assert.deepEqual(await load(page,html),report)
    const rows = page.locator('[data-id]')
    assert.equal(await rows.count(),report.cases.length)
    for (const row of report.cases) {
      const link = page.locator('[data-id="'+row.id+'"]')
      await link.click()
      assert.equal(await link.getAttribute('aria-pressed'),'true')
      assert.equal(await page.locator('h2').innerText(),row.id.split('/').at(-1))
      const fields = await page.locator('aside pre').allTextContents()
      const measurements = [row.metrics,row.expected,row.actual].filter(v=>v!==undefined)
      for (const field of measurements) assert(fields.includes(typeof field==='string'?field:JSON.stringify(field,null,2)))
    }
    await page.getByLabel('阶段',{exact:true}).selectOption('0')
    assert.equal(await rows.count(),report.cases.filter(c=>c.phase===0).length)
    await page.getByLabel('阶段',{exact:true}).selectOption('all')
    await page.getByLabel('状态',{exact:true}).selectOption('over')
    assert.equal(await rows.count(),report.cases.filter(c=>c.overBudget).length)
    await page.getByLabel('状态',{exact:true}).selectOption('all')
    await page.getByRole('textbox').fill('navigation-budget/paging')
    assert.equal(await rows.count(),1)
    await page.setViewportSize({width:375,height:750})
    await rows.first().click()
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    const fail = {...report,cases:[{id:'one/failed',suite:'one',phase:0,ok:false,message:'</script><script>throw 1</script>'}]}
    await load(page,dashboard(fail))
    await page.getByLabel('状态',{exact:true}).selectOption('fail')
    assert.equal(await rows.count(),1)
    assert.equal(await page.locator('aside pre').first().textContent(),fail.cases[0].message)
  })
})
