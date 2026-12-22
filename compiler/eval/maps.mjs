import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { bus } from '../commands/index.mjs'
import { fixture } from '../test/helpers.mjs'
import { offline,load } from './browser.mjs'
import { decisions } from './showcase.mjs'
import { reviewProject } from './suites/l3-auto-derive.mjs'

const states = ['static','reviewed','uncertain','violation']
const mode = e=>e.diagnostic?'violation':e.kind==='uncertainty'?'uncertain':e.provenance==='static'?'static':'reviewed'
async function check(page,name,root,run) {
  const get = file=>fs.readFileSync(path.join(root,'report',file),'utf8')
  const doc = await load(page,get('index.html'))
  assert.deepEqual(doc,JSON.parse(get('model.json')))
  const tab = key => page.locator('[data-tab="'+key+'"]').click()
  const click = selector=>page.locator(selector).first().click()
  const count = selector=>page.locator(selector).count()
  const items=[]
  for (const p of doc.projections) {
    await tab('map')
    if (doc.projections.length>1) await page.getByLabel('构建变体').selectOption(p.variant)
    if (!doc.review) assert.deepEqual(p,(await run('projection',{variant:p.variant})).projection)
    assert.equal(await count('[data-node]'),p.topology.modules.length)
    const seen = []
    for (const state of states) {
      await click('[data-filter="'+state+'"]')
      const total = p.topology.edges.filter(e=>mode(e)===state).length
      const ui = await page.locator('.edge').evaluateAll(edges=>edges.map(e=>[e.dataset.state,Number(e.dataset.count)]))
      assert.equal(ui.reduce((s,[,n])=>s+n,0),total,name+' '+state)
      assert(ui.every(([key])=>key===state))
      if (total) {
        await click('[data-edge="'+state+'"]')
        assert((await page.locator('#inspector').innerText()).includes('关系证据'))
        seen.push(state)
      }
    }
    await click('[data-filter="all"]')
    for (const label of await page.locator('[data-edge]').all()) {
      await label.click()
      const key = await label.getAttribute('data-group')
      assert.equal(await page.locator('.edge.active').count(),1)
      assert.equal(await page.locator('.edge.active').getAttribute('data-group'),key)
      assert.equal(await label.getAttribute('aria-pressed'),'true')
    }
    await click('[data-node]')
    assert((await page.locator('#inspector').innerText()).includes('模块详情'))
    await click('[aria-label="放大"]')
    await click('[aria-label="适应窗口"]')
    await tab('entries')
    assert.equal(await count('[data-entry]'),p.capabilities.length)
    if (p.capabilities.length) {
      await click('[data-entry]')
      const current = p.capabilities[0]
      assert.equal(await page.locator('.article h1').textContent(),current.name)
      assert(!/\b(?:null|undefined)\b/.test(await page.locator('.article').innerText()))
      assert.equal(await count('.segment'),current.calls.length+current.effects.length)
      await click('.article [data-source]')
      const code = await page.locator('.source-line.focus .line-text').textContent()
      assert.equal(code,doc.sources[current.site.file].split(/\r\n?|\n/)[current.site.line-1])
      await page.keyboard.press('Escape')
    }
    await tab('review')
    assert.equal(await count('[data-issue]'),p.uncertainties.length)
    for (const u of p.uncertainties) {
      await click('[data-issue="'+u.id+'"]')
      const text = await page.locator('[data-detail="'+u.id+'"]').innerText()
      assert(text.includes(u.kind) && text.includes(u.reason.summary) && text.includes(u.codeDigest.slice(0,16)))
      if (u.resolution) assert(text.includes(u.resolution.rationale) && text.includes(u.resolution.boundCodeDigest.slice(0,14)))
      for (const c of u.evidence.candidates) assert(text.includes(c.name))
    }
    if (name==='decisions') {
      for (const status of ['stale','resolved','pending']) {
        await page.getByLabel('处理状态').selectOption(status)
        assert.equal(await count('[data-issue]'),p.coverage.statuses[status])
      }
      assert.deepEqual(seen,states)
      assert.equal(p.coverage.resolvedBy.ai,1)
      assert.equal(p.coverage.resolvedBy.human,1)
      await page.getByLabel('处理状态').selectOption('all')
    }
    await tab('rules')
    assert.equal(await count('[data-finding]'),p.diagnostics.length)
    await tab('coverage')
    assert.equal(await count('.plugin-line'),p.coverage.plugins.length)
    if (doc.review) {
      await tab('diff')
      for (const key of Object.keys(doc.review).filter(k=>Array.isArray(doc.review[k])))
        assert.equal(await count('[data-delta="'+key+'"] .change'),doc.review[key].length)
      await click('[data-delta="violationsRemoved"] [data-source]')
      assert((await page.locator('dialog').innerText()).includes('基准'))
      await page.keyboard.press('Escape')
    }
    if (name==='market') {
      await page.keyboard.press('Control+k')
      await page.locator('input.search-input').fill('reserve')
      await click('.search-item')
      assert.equal(await page.locator('#app').getAttribute('data-page'),'entries')
      await tab('map')
      await page.setViewportSize({width:390,height:844})
      await page.waitForFunction(()=>document.querySelector('.scene').clientHeight>document.querySelector('.scene').clientWidth)
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
      await page.setViewportSize({width:1360,height:820})
    }
    items.push([p.variant,p.topology.modules.length,p.capabilities.length,seen])
  }
  return items
}

export async function checkMaps() {
  return offline(async page=>{
    const actual={}
    for (const name of ['market','polyglot/hybrid','boundaries/native','decisions','review']) {
      const example = {decisions:'review',review:'polyglot/typescript'}[name] ?? name
      await fixture(example,async (root,put)=>{
        const run = (cmd,args={})=>bus.dispatch(cmd,args,{root})
        if (name==='review') await reviewProject(root,put,'report')
        else {
          if (name==='decisions') await decisions(run,put,' </script><script>throw Error(1)</script>')
          await run('check',{out:'report',initFromRepo:true})
        }
        actual[name] = await check(page,name,root,run)
      })
    }
    return {actual,regression:'map-regression'}
  })
}
