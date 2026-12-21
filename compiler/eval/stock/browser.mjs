import assert from 'node:assert/strict'
import path from 'node:path'
import { root } from '../../test/fixture.mjs'
import { offlineBrowser } from '../../test/browser-fixture.mjs'

const dir=path.join(root,'output/contracts')
const {open,shot,mark,browser,finish}=await offlineBrowser(dir)
try {
  const map=await open('good')
  assert.match(await map.locator('.contract').innerText(),/同一订单重试[\s\S]*4 \/ 4 项通过/)
  await shot(map,'contract-map')
  await map.keyboard.press('/')
  await map.locator('dialog input').fill('同一订单重试')
  await map.locator('dialog input').press('Enter')
  assert.match(await map.locator('.target').innerText(),/function reserve/)
  await map.close()
  mark('Approved declaration, all assertions and business search lead to the exact entry')
  for(const [name,heading,pattern] of [
    ['order_read','越过依赖边界',/import.*stock/],
    ['signature','公开入口已改变',/trace\?/],
    ['retry','业务测试未通过',/if \(previous\)/],
    ['helper','业务测试未通过',/receipts\.set/],
    ['pending','业务行为待验证',/if \(previous\)/],
    ['relaxed','业务测试未通过',/contracts/]
  ]) {
    const page=await open(name,1560,1100)
    assert.match(await page.locator('.diagnostic').innerText(),new RegExp(heading))
    if(name==='relaxed')await page.locator('summary').first().click()
    assert.match(await page.locator('.diff').first().innerText(),pattern)
    if(name==='signature'){
      assert.doesNotMatch(await page.locator('.contract .expected').innerText(),/trace/)
      assert.match(await page.locator('.contract .observed').innerText(),/trace\?/)
    }
    if(name==='retry'||name==='helper') {
      assert.match(await page.locator('.contract').innerText(),/idempotent/)
      assert.match(await page.locator('.reach').innerText(),/retry\.mjs/)
    }
    if(name==='pending')assert.match(await page.locator('.contract').innerText(),/缺少验证记录/)
    if(name==='order_read') {
      await page.locator('.audit .row').first().click()
      assert.match(await page.locator('.target').innerText(),pattern)
      await page.keyboard.press('Escape')
    }
    await shot(page,'contract-'+name)
    await page.setViewportSize({width:390,height:844})
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
      [...document.querySelectorAll('.contract,.reach,.audit')].every(e=>e.scrollWidth<=e.clientWidth+1)),name)
    if(name==='retry')await shot(page,'contract-mobile')
    await page.close()
    mark(name+' PR, evidence and responsive layout')
  }
  const tests=await open('test_edit')
  assert.match(await tests.locator('.audit').innerText(),/规则变更须单独审批[\s\S]*invaria\.tests\/retry\.mjs/)
  await tests.close()
  mark('Verifier edit has a review diff even with two valid receipts')
  const build=await open('native_fast',1560,1100)
  const choose=build.getByRole('combobox',{name:'构建配置'})
  assert.equal(await choose.inputValue(),'fast')
  assert.match(await build.locator('.contract').innerText(),/fast · 验证失败[\s\S]*quantity/)
  assert.match(await build.locator('.contract').innerText(),/预期 9，实际 8/)
  assert.match(await build.locator('.diff').first().innerText(),/DEBIT\(sku, 1\)/)
  await shot(build,'contract-fast')
  await choose.selectOption('default')
  assert.equal(await build.locator('.status.blocked').count(),1)
  assert.match(await build.locator('.audit').innerText(),/此配置未发现违规/)
  await build.locator('.issue').click()
  assert.equal(await choose.inputValue(),'fast')
  await build.close()
  mark('Fast-only failure preserves the aggregate gate and opens the changed C macro')
  const replay=await open('native_replay',390,844)
  assert.match(await replay.locator('.contract').innerText(),/fast · 等待受信验证[\s\S]*验证记录无效/)
  assert(await replay.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await replay.close()
  mark('Copying the default receipt cannot verify the fast build')
  finish()
} finally { await browser.close() }
