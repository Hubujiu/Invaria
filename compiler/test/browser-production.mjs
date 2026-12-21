import path from 'node:path'
import assert from 'node:assert/strict'
import { offlineBrowser } from './browser-fixture.mjs'
import { root, sample, checkout, direct } from './fixture.mjs'
import { compile } from '../model.mjs'
import { review } from '../pr.mjs'
import { publish } from '../publish.mjs'
import { render } from '../render.mjs'
import { snapshot, hash, json } from '../snapshot.mjs'
import { scale } from './scale.mjs'

const out=path.join(root,'output/prod/views')
const project=lang=>snapshot(path.join(root,'examples/polyglot',lang))
const edit=(input,changes)=>{
  const data={...input,...changes}
  return {...data,digest:hash(json(data))}
}
const save=(name,m)=>{
  const html=render(m)
  assert.match(html,/script-src 'sha256-/)
  assert(!html.includes("script-src 'unsafe-inline'"))
  publish(path.join(out,name),m,html)
}
const h=project('hybrid')
save('hybrid',compile(h))
const terminal='src/orders/terminal.cs'
save('hidden',review(h,edit(h,{sources:{...h.sources,[terminal]:h.sources[terminal].replace('"Reserve"','"Hold"')}})))
const api='src/owner/api.js'
const before=edit({},{
  policy:json({modules:{ledger:'src/ledger',owner:'src/owner',orders:'src/orders'},
    entities:{sale:{binding:'ledger#Sale',owner:'owner',public:['reserve']},
    recall:{binding:'ledger#Recall',owner:'owner',public:['quarantine']}}}),
  sources:{
    'src/ledger/data.js':'export const Sale=new Map(), Recall=new Map()',
    [api]:`import {Sale,Recall} from '../ledger/data.js'
function freeze(sku) { Recall.set(sku,1) }
export function reserve(sku) {
  Sale.set(sku,1)
}
export function quarantine(sku) { freeze(sku) }`,
    'src/orders/checkout.js':"import {reserve} from '../owner/api.js'\nreserve('tea')"
  }
})
const scope=review(before,edit(before,{sources:{...before.sources,[api]:before.sources[api].replace('  Sale','  freeze(sku)\n  Sale')}}))
assert.deepEqual(scope.diagnostics.map(d=>d.rule),['ENTRY_SCOPE'])
save('scope',scope)
const market=snapshot(sample)
const prefix='// <script>window.bad = true</script>\n'.repeat(3000)
const body=prefix+direct.replace('stock.set','/*'+'a'.repeat(4000)+'*/ stock.set')
save('huge',review(market,edit(market,{sources:{...market.sources,[checkout]:body}})))
const c=project('c'),macro=json({clang:{defines:{SHOP:1}}})
save('policy',review(edit(c,{analysis:macro}),edit(c,{analysis:macro.replace('1','0')})))
const busy=scale(out)
save('branches',busy)
save('sqlite',compile(project('sqlite')))
const changes={...market.sources,'src/other/lost.ts':'export const lost=true\n'}
for(let i=1;i<=25;i++){
  const file='src/orders/change'+String(i).padStart(2,'0')+'.ts'
  changes[file]="import {stock} from '../ledger/index.ts'\nstock.set('tea', 0)\n"
}
const changed=edit(market,{sources:changes})
const changeset=review(market,changed)
assert.equal(changeset.diagnostics.length,26)
save('changeset',changeset)
save('corrected',review(changed,market))
const { open,shot,mark,finish,browser }=await offlineBrowser(out)
try {
  const p=await open('hybrid',1500,970)
  await p.locator('.path').click()
  assert.equal(await p.locator('dialog .steps li').count(),3)
  assert.equal(await p.locator('.routes button').count(),2)
  await shot(p,'hybrid-path')
  await p.locator('.routes button').filter({hasText:'Place'}).click()
  assert.match(await p.locator('.target').innerText(),/Submit\(sku/)
  assert.equal(await p.locator('.target mark').innerText(),'Submit')
  await p.locator('dialog [data-act=back]').click()
  await p.locator('.steps li').last().locator('button').click()
  assert.match(await p.locator('.target').innerText(),/Stock\[sku\] -= qty/)
  await p.keyboard.press('Escape')
  await p.keyboard.press('/')
  await p.locator('input').fill('terminal.cs:12:16')
  await p.keyboard.press('Enter')
  assert.equal(await p.locator('.target mark').innerText(),'Submit')
  await p.locator('[data-act=back]').click()
  assert.equal(await p.locator('input').inputValue(),'terminal.cs:12:16')
  await p.setViewportSize({width:390,height:844})
  await p.waitForFunction(()=>document.querySelector('#graph').viewBox.baseVal.height>
    document.querySelector('#graph').viewBox.baseVal.width)
  assert.equal(await p.locator('dialog[open] input').inputValue(),'terminal.cs:12:16')
  await p.close()
  mark('two callers → exact five-language path, return, file:line:column, keyboard')
  const hidden=await open('hidden',1500,1050)
  assert.match(await hidden.locator('.diagnostic').innerText(),/PRIVATE_ENTRY/)
  assert.equal(await hidden.locator('.edge.danger').count(),1)
  await hidden.locator('[data-act=home]').click()
  await hidden.locator('.edge.danger text').click()
  assert.match(await hidden.locator('.loc').innerText(),/terminal\.cs:12:16/)
  await shot(hidden,'hybrid-pr')
  await hidden.close()
  mark('C# native alias → private C helper, PR change and actual callsite distinguished')
  const cross=await open('scope',1420,1020)
  assert.equal(await cross.locator('.steps.violation li').count(),2)
  await cross.locator('[data-act=home]').click()
  await cross.locator('.edge.danger text').click()
  assert.match(await cross.locator('.diagnostic').innerText(),/ENTRY_SCOPE/)
  assert.match(await cross.locator('.hitline').innerText(),/freeze/)
  await cross.locator('.violation button').last().click()
  assert.match(await cross.locator('.target').innerText(),/Recall\.set/)
  await cross.keyboard.press('Escape')
  await shot(cross,'scope')
  await cross.close()
  mark('PR overlay on a different line and file follows the diagnostic witness into a helper')
  const big=await open('huge',390,844)
  assert.match(await big.locator('.diff').innerText(),/省略/)
  await big.locator('.loc').click()
  assert.equal(await big.locator('.code .line').count(),161)
  assert.equal(await big.locator('.target mark').innerText(),'stock')
  assert(await big.locator('.target mark').evaluate(el=>{
    const r=el.getBoundingClientRect(), bounds=el.closest('.code').getBoundingClientRect()
    return r.left>=bounds.left && r.right<=bounds.right && r.top>=bounds.top && r.bottom<=bounds.bottom
  }))
  await big.locator('.window input').fill('1')
  await big.locator('.window input').press('Enter')
  assert.match(await big.locator('.target').innerText(),/<script>window.bad/)
  assert.equal(await big.evaluate(()=>window.bad),undefined)
  await big.locator('.window button').filter({hasText:'下一段'}).click()
  assert.match(await big.locator('dialog h2').innerText(),/:242$/)
  assert(await big.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await big.close()
  mark('large diff notice, bounded source window, mobile long-line mark, line jump and inert HTML')
  const params=await open('policy')
  assert.match(await params.locator('details .diff').innerText(),/invaria\.analysis\.json/)
  assert.match(await params.locator('details .diff .add').innerText(),/SHOP/)
  await params.close()
  mark('analysis-only change has a separate approval and actual parameter diff')
  const mobile=await open('hybrid',390,915)
  await mobile.locator('.path').click()
  assert(await mobile.locator('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await shot(mobile,'path-mobile')
  await mobile.close()
  mark('narrow display renders the complete path without horizontal page overflow')
  const db=await open('sqlite',1500,970)
  await db.locator('.path').click()
  assert.match(await db.locator('.steps').innerText(),/SQLite · warehouse.db/)
  await db.locator('.steps li').last().locator('button').click()
  assert.match(await db.locator('dialog .code').innerText(),/UPDATE Stock/)
  await shot(db,'sqlite-write')
  await db.close()
  mark('SQL path opens the exact conditional update and displays the bound database')
  const large=await open('branches',1500,1050)
  assert.equal(await large.locator('.local-bar').count(),1)
  assert.match(await large.locator('.local-bar').innerText(),/上游 28.*下游 1/)
  await shot(large,'branches')
  await large.locator('.path').click()
  const observed=[]
  for(;;) {
    observed.push(...await large.locator('.routes button').evaluateAll(rows=>rows.map(b=>b.dataset.act)))
    const next=large.locator('dialog [aria-label="下一页"]')
    if(await next.isDisabled()) break
    await next.click()
  }
  assert.equal(new Set(observed).size,112)
  await large.locator('.routes button').last().click()
  await large.locator('dialog [data-act=back]').click()
  assert.match(await large.locator('dialog .pagination').innerText(),/14 \/ 14/)
  const filter=large.locator('dialog .sites input')
  await filter.fill('"><script>bad()</script>')
  assert.equal(await large.locator('dialog script').count(),0)
  assert.equal(await large.locator('.routes button').count(),0)
  await filter.fill('REQUEST84_12')
  assert.equal(await large.locator('.routes button').count(),1)
  await filter.press('Enter')
  assert.match(await large.locator('.target').innerText(),/request84_12/)
  await large.locator('dialog [data-act=back]').click()
  assert.equal(await filter.inputValue(),'REQUEST84_12')
  assert.equal(await large.locator('.routes button').count(),1)
  await filter.fill('')
  assert.match(await large.locator('dialog .pagination').innerText(),/1 \/ 14/)
  await large.keyboard.press('Escape')
  mark('all 112 external callers remain accessible in the entry path with a retained page')
  await large.locator('[aria-label="门店 01 → 库存中心"] text').click()
  const more=large.locator('dialog [aria-label="下一页"]')
  for (const count of [40,40,5]){
    assert.equal(await large.locator('dialog .row').count(),count)
    if(count===40)await more.click()
  }
  await large.locator('dialog .row').last().click()
  assert.match(await large.locator('.target').innerText(),/request84_12/)
  await large.locator('[data-act=back]').click()
  assert.equal(await large.locator('dialog .row').count(),5)
  await filter.fill('request84_12')
  assert.equal(await large.locator('dialog .row').count(),1)
  await filter.press('ArrowDown')
  assert.equal(await large.locator('dialog .row:focus').count(),1)
  await large.keyboard.press('Enter')
  assert.match(await large.locator('.target').innerText(),/request84_12/)
  await large.keyboard.press('Escape')
  mark('path and edge local search across all pages, no results, keyboard, and restored filter')
  const ids=new Set()
  for(;;){
    for(const token of await large.locator('.edge').evaluateAll(es=>es.map(e=>e.dataset.act)))
      ids.add(Number(token.split(':')[1]))
    const next=large.locator('.local-bar [aria-label="下一页"]')
    if(await next.isDisabled())break
    await next.click()
  }
  assert.deepEqual([...ids].sort((a,b)=>a-b),busy.edges.map((e,i)=>[e,i]).filter(([e])=>
    [e.from,e.to].includes('inventory')).map(([,i])=>i))
  await large.locator('[data-act=modules]').click()
  assert.equal(await large.locator('.directory button').count(),24)
  await large.locator('dialog [aria-label="下一页"]').click()
  assert.equal(await large.locator('.directory button').count(),7)
  await large.locator('.directory button').last().click()
  assert.equal(await large.locator('.selected').count(),1)
  await large.locator('[data-act=home]').click()
  await large.setViewportSize({width:390,height:844})
  await large.waitForFunction(()=>document.querySelectorAll('.node').length===4)
  assert(await large.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await shot(large,'branches-mobile')
  await large.locator('.path').click()
  await filter.fill('branch01/')
  assert.equal(await large.locator('.routes button').count(),8)
  assert.match(await large.locator('dialog .pagination').innerText(),/1 \/ 11/)
  assert(await large.locator('dialog').evaluate(dialog=>dialog.scrollWidth<=dialog.clientWidth))
  await large.close()
  mark('31-module fan-in retains every upstream and downstream edge and all 85 source sites with paging and back navigation')
  const batch=await open('changeset',1480,1030)
  assert.equal(await batch.locator('.issue').count(),20)
  await batch.locator('.filter [aria-label="下一页"]').click()
  assert.equal(await batch.locator('.issue').count(),6)
  assert.match(await batch.locator('.loc').innerText(),/change21\.ts:2:1/)
  assert.match(await batch.locator('.issue-id').innerText(),new RegExp(changeset.diagnostics[20].id))
  await batch.locator('.audit .path').first().click()
  await batch.locator('.steps li').last().locator('button').click()
  assert.match(await batch.locator('.target').innerText(),/stock\.set/i)
  await batch.keyboard.press('Escape')
  assert.match(await batch.locator('.loc').innerText(),/change21\.ts:2:1/)
  mark('a reviewer can open the permitted path to the write without losing the current finding')
  await batch.locator('.filter select').selectOption('UNOWNED')
  assert.equal(await batch.locator('.issue').count(),1)
  assert.match(await batch.locator('.loc').innerText(),/lost\.ts/)
  const other=batch.locator('details[data-patch]')
  assert.equal(await other.count(),12)
  assert.equal(await other.locator('.diff').count(),0)
  await batch.locator('.other [aria-label="下一页"]').click()
  await other.first().locator('summary').click()
  assert.match(await other.first().locator('.diff').innerText(),/change13\.ts/)
  await other.first().locator('summary').click()
  await other.first().locator('.diff').waitFor({state:'detached'})
  await batch.close()
  const corrected=await open('corrected')
  await corrected.locator('.resolved [aria-label="下一页"]').click()
  assert.match(await corrected.locator('.left').innerText(),/已修复 · src\/other\/lost\.ts/)
  await corrected.close()
  mark('26-file PR pages findings, matches CLI IDs, filters by rule, lazily expands diffs and pages resolved diagnostics')
  finish()
} finally {await browser.close()}
