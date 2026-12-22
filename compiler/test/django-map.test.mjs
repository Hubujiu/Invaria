import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { offline, load } from '../eval/browser.mjs'
import { runCase, storageFixture } from '../eval/suites/django-resources.mjs'

const {invoice,vault,entry,models,ledger,configured,provider,cloud,settings,configuration} = storageFixture
const upload = entry+'#upload'
async function render(page,run) {
  const {artifacts:[file]} = await run('render',{out:'map.html'})
  const {projections:[p]} = await load(page,fs.readFileSync(file,'utf8'))
  assert.deepEqual(p,(await run('projection')).projection)
  return p
}
async function review(page,id) {
  await page.locator('[data-tab="review"]').click()
  await page.locator('[data-issue="'+id+'"]').click()
  return page.locator('[data-detail="'+id+'"]')
}
async function source(page,panel,label,location,line) {
  await panel.locator('.kv').filter({hasText:label}).locator('[data-source]').click()
  const dialog = page.getByRole('dialog')
  assert.equal(await dialog.getAttribute('aria-label'),location)
  assert.match(await dialog.locator('.source-line.focus .line-text').textContent(),line)
  await page.keyboard.press('Escape')
}

test('Offline map separates partial candidates, logical stores and backend declarations from writes',runCase(
  async({run,id,generate,approve})=>{
    assert.deepEqual((await generate([invoice])).counts,{partial:1})
    await approve('ai')
    await offline(async page=>{
      const p = await render(page,run)
      const u = p.uncertainties.find(u=>u.id===id)
      assert.deepEqual(u.businessTargets,[invoice])
      assert.deepEqual(u.relatedResources,[vault])
      assert.deepEqual(p.topology.edges.filter(e=>e.uncertaintyId===id).map(e=>e.kind),['uncertainty'])
      assert(!p.accesses.some(a=>a.from===upload))
      await page.locator('[data-edge="uncertain"][data-group$="|partial"]').click()
      const compact = page.locator('#inspector [data-detail="'+id+'"]')
      assert.match(await compact.innerText(),/仅候选/)
      assert.match(await compact.innerText(),/尚未确认访问/)
      await page.setViewportSize({width:375,height:740})
      const detail = await review(page,id)
      assert.match(await detail.locator('.binding').innerText(),/仅补充候选，未加入已确认关系。\s*候选目标/)
      const stores = detail.locator('section').filter({hasText:'模型关联的存储'})
      assert(await stores.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
      const body = await stores.innerText()
      for (const text of ['Invoice.document',vault,'DOCUMENT_STORE','django.core.files.storage.FileSystemStorage',
        'files.cloud.Cloud','运行时后端尚未确定','后端配置依据不完整','存储实现依据不完整','存储未确定','Invoice.copy'])
        assert(body.includes(text),text)
      assert.doesNotMatch(body,/alternate\.py|omit-|\b(?:null|undefined)\b/)
      await source(page,stores,'Invoice.document',models+':8:1',/class Invoice\(/)
      await source(page,stores,'逻辑存储',storageFixture.backend+':8:1',/vault: Storage = Private\(\)/)
      await source(page,stores,'files.cloud.Cloud',settings+':4:5',/DOCUMENT_STORE = 'files.cloud.Cloud'/)
      await source(page,stores,provider+'#Cloud',provider+':3:1',/class Cloud\(Base\)/)
      await source(page,stores,provider+'#Base',provider+':2:1',/class Base\(Storage\)/)
      await page.locator('[data-tab="entries"]').click()
      await page.locator('[data-entry="'+upload+'"]').click()
      assert.equal(await page.locator('article .segment').count(),0)
      assert.equal(await page.locator('article [data-issue="'+id+'"]').count(),1)
    })
  },{...configured,[models]:ledger.replace('storage=sink)','storage=sink)\n    copy = models.FileField(storage=choose())'),
    [settings]:configuration+'if fallback:\n    DOCUMENT_STORE = resolve()\n',
    [provider]:cloud.replace('django.core.files.storage import Storage','other.framework import Store as Storage')
      .replace('class Cloud(Storage):','class Base(Storage): pass\nclass Cloud(Base):')}))

const manager = 'src/ledger/manager.py', search = 'src/client/search.py'
test('Offline map locates the manager using storage before any review or access edge',runCase(
  async({run,id})=>{
    await offline(async page=>{
      const p = await render(page,run)
      const detail = await review(page,id)
      const stores = detail.locator('section').filter({hasText:'模型关联的存储'})
      assert.match(await stores.innerText(),/Invoices.collect · save/)
      assert(!p.accesses.some(a=>a.from===upload))
      await source(page,stores,'相关方法',models+':4:5',/def collect\(/)
      await source(page,stores,'逻辑存储',storageFixture.backend+':2:1',/vault = FileSystemStorage\(/)
    })
  },{[models]:ledger.replace('obj.attach(pdf)','sink.save("name",pdf)').replace('    document = models.FileField(storage=sink)\n','')}))

const factory = `from django.db import models
class Visible(models.QuerySet):
    def visible(self): return self.filter(active=True)
class Replacement(models.QuerySet):
    def __iter__(self): return iter(())
Rows = models.Manager.from_queryset(Visible)
`
test('Offline map links the active QuerySet and evaluation method separately from the same-site call',runCase(
  async({run,put,facts})=>{
    assert.deepEqual(facts.accesses.filter(a=>a.file===search).map(a=>a.method),['__iter__'])
    put({[manager]:factory.replace('from_queryset(Visible)','from_queryset(Replacement)')})
    await run('sync')
    await offline(async page=>{
      const p = await render(page,run)
      assert(!p.accesses.some(a=>a.file===search))
      const issues = p.uncertainties.filter(u=>u.site.file===search)
      const evaluation = issues.find(u=>u.subject.evaluation==='__iter__')
      const call = issues.find(u=>!u.subject.evaluation)
      assert.deepEqual(evaluation.site,call.site)
      assert.notEqual(evaluation.id,call.id)
      const detail = await review(page,evaluation.id)
      const body = await detail.innerText()
      assert.match(body,/求值操作\s*__iter__/)
      assert(body.includes(manager+'#Replacement'))
      assert(!body.includes(manager+'#Visible'))
      await source(page,detail,'求值接收者',manager+':4:1',/class Replacement\(models.QuerySet\)/)
      await source(page,detail,'求值相关方法',manager+':5:5',/def __iter__\(self\)/)
      assert.doesNotMatch(await (await review(page,call.id)).innerText(),/求值操作|求值接收者|求值相关方法/)
    })
  },{[manager]:factory,[models]:ledger+'from .manager import Rows\nclass Statement(models.Model):\n    objects = Rows()\n',
    [search]:'from ledger.models import Statement\ndef find():\n    for row in Statement.objects.visible():\n        pass\n'}))

test('Only the reviewed write to the non-owner store displays OWNER_WRITE in graph and entry views',runCase(
  async({run,id,generate,approve})=>{
    await offline(async page=>{
      await render(page,run)
      const pending = await review(page,id)
      assert.match(await pending.innerText(),/声明类型\s*django\.core\.files\.storage\.FileSystemStorage/)
      assert.doesNotMatch(await pending.innerText(),/后端候选|依据不完整/)
      await generate()
      await approve()
      const p = await render(page,run)
      const edges = p.topology.edges.filter(e=>e.uncertaintyId===id)
      assert.equal(edges.length,2)
      const violation = p.diagnostics.find(d=>d.uncertaintyId===id && d.rule==='OWNER_WRITE')
      assert.equal(violation.entity,'objects')
      for (const [target,mode,alarm] of [[invoice,'reviewed',false],[vault,'violation',true]]) {
        const edge = edges.find(e=>e.target===target)
        assert.equal(edge.diagnostic,alarm ? violation.id : undefined)
        await page.locator('[data-filter="'+mode+'"]').click()
        await page.locator('[data-edge="'+mode+'"][data-group^="client|'+edge.dest+'|"]').click()
        const segment = page.locator('#inspector .segment')
        assert.equal(await segment.locator('strong.mono').last().innerText(),target.split('#')[1])
        assert.deepEqual(await segment.locator('.alert').allInnerTexts(),alarm ? ['OWNER_WRITE · '+violation.message] : [])
      }
      await page.locator('[data-tab="entries"]').click()
      await page.locator('[data-entry="'+upload+'"]').click()
      const segments = page.locator('article .segment')
      assert.equal(await segments.count(),2)
      assert.equal(await segments.locator('.alert').count(),1)
      assert.equal(await segments.filter({has:page.locator('.alert')}).locator('strong.mono').last().innerText(),'vault')
      assert.doesNotMatch(await (await review(page,id)).innerText(),/尚未确认访问|仅补充候选/)
    })
  }))
