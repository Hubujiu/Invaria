import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { bus } from '../commands/index.mjs'
import { offline, load } from '../eval/browser.mjs'
import { fixture } from './helpers.mjs'

const map = (files,check)=>fixture(files,async (root,put)=>offline(async page=>{
  const run = (op,args={})=>bus.dispatch(op,args,{root})
  await run('sync',files['invaria.json'] ? {initFromRepo:true} : {})
  async function render() {
    const {artifacts:[file]} = await run('render',{out:'map.html'})
    const {projections:[p]} = await load(page,fs.readFileSync(file,'utf8'))
    assert.deepEqual(p,(await run('projection')).projection)
    return p
  }
  async function enter(id) {
    await page.locator('[data-tab="entries"]').click()
    await page.locator('[data-entry="'+id+'"]').click()
    return page.locator('[data-effects="'+id+'"]')
  }
  async function inspect(id) {
    await page.locator('[data-tab="review"]').click()
    await page.locator('[data-issue="'+id+'"]').click()
    return page.locator('[data-detail="'+id+'"]')
  }
  return check({page,put,run,render,enter,inspect})
}))

const view = (panel,key)=>panel.locator('[data-effect-view="'+key+'"]').click()
const fits = locator=>locator.evaluate(node=>node.scrollWidth<=node.clientWidth+1)
const steps = locator=>locator.locator('[data-step]').evaluateAll(nodes=>nodes.map(n=>n.dataset.step))

test('offline entry drilldown follows an open dispatch back to the source without treating arguments as calls',()=>map({
  'src/main.ts':`const state = new Map()
export function record(k){state.set(k,1)}
function invoke(x,cb){cb(x)}
function pass(fn){invoke(2,fn)}
export function enter(){pass(record)}
export function keep(hook){hook(record)}`
},async({page,run,render,enter,inspect})=>{
  const p = await render()
  const start = 'src/main.ts#enter', target = 'src/main.ts#record'
  const issue = p.uncertainties.find(u=>u.evidence.flow?.role==='invoke')
  const {items:[expected]} = await run('effects',{start,view:'possible'})
  assert.deepEqual(expected.hypotheses,[issue.id])
  const panel = await enter(start)
  assert.match(await panel.innerText(),/不能排除其他读写/)
  assert.equal(await panel.locator('[data-proof]').count(),0)
  assert.match(await page.locator('article [data-input-kind="argument"]').innerText(),/record[\s\S]*pass/)
  await view(panel,'possible')
  const card = panel.locator('[data-proof="candidate"]')
  assert.equal(await card.getAttribute('data-binding'),expected.binding)
  await card.locator('summary').click()
  await card.locator('[data-step="candidate"]').waitFor()
  assert.deepEqual(await steps(card),expected.path.map(e=>e.provenance))
  await page.setViewportSize({width:375,height:740})
  assert(await fits(panel))
  await card.locator('[data-effect-issue="'+issue.id+'"]').click()
  const flow = page.locator('[data-detail="'+issue.id+'"] [data-flow-role="invoke"]')
  assert(await fits(flow))
  assert.match(await flow.innerText(),/开放候选/)
  assert.equal(await flow.locator('[data-flow-target]').getAttribute('data-flow-target'),target)
  assert.equal(await flow.locator('[data-flow-step="argument"]').count(),2)
  await flow.locator('[data-flow-target] [data-source]').click()
  assert.match(await page.locator('dialog .source-line.focus').innerText(),/function record/)
  await page.keyboard.press('Escape')
  const scope = page.locator('[data-scope-effects="src/main.ts#invoke"]')
  assert.equal(await scope.locator('[data-effects]').count(),0)
  await scope.locator('summary').click()
  await view(scope,'possible')
  await scope.locator('[data-proof] summary').click()
  await scope.locator('[data-step="candidate"]').waitFor()
  assert.deepEqual(await steps(scope),['candidate','static'])
  const keep = 'src/main.ts#keep'
  const held = await enter(keep)
  await view(held,'possible')
  assert.equal(await held.locator('[data-proof]').count(),0)
  const submission = p.functionInputs.find(i=>i.from===keep)
  const uncertain = p.uncertainties.find(u=>u.enclosing===keep && u.site.column===submission.column)
  const detail = await inspect(uncertain.id)
  assert.match(await detail.locator('[data-input-kind="argument"]').innerText(),/record/)
  assert.equal(await detail.locator('[data-flow-role]').count(),0)
}))

test('decorator registration and an unknown receiver remain independent of write evidence',()=>map({
  'src/lib.py':"from external import register\nstate = {}\n@register('foo')\ndef perform(x): state[x]=True\n"+
    'def work(s): s.opaque(2)\ndef root(): work(state)'
},async({page,render,inspect,enter})=>{
  const p = await render()
  const wrapped = p.functionInputs.find(i=>i.kind==='decorate')
  const registration = p.uncertainties.find(u=>u.enclosing===wrapped.from && u.site.line===wrapped.line)
  const decorated = await inspect(registration.id)
  const input = decorated.locator('[data-input-kind="decorate"]')
  assert.match(await input.innerText(),/被装饰函数\s*src\/lib.py#perform/)
  await input.locator('[data-source]').first().click()
  assert.match(await page.locator('dialog .source-line.focus').innerText(),/@register/)
  await page.keyboard.press('Escape')
  const receiver = p.uncertainties.find(u=>u.evidence.flow?.role==='receiver')
  const flow = (await inspect(receiver.id)).locator('[data-flow-role="receiver"]')
  assert.match(await flow.innerText(),/不能单独证明读取或写入/)
  assert.equal(await flow.locator('[data-flow-target]').getAttribute('data-flow-target'),'src/lib.py#state')
  const panel = await enter('src/lib.py#root')
  await view(panel,'possible')
  assert.equal(await panel.locator('[data-proof]').count(),0)
  await view(panel,'frontiers')
  assert.equal(await panel.locator('[data-effect-issue="'+receiver.id+'"]').count(),1)
}))

test('offline witnesses and pages agree with effects even for a shorter approved shortcut',()=>map({
  'src/app.ts':`const store=new Map()
function save(){store.clear()}
function delegate(){save()}
export function work(cb){cb();delegate()}
${Array.from({length:10},(_,i)=>'const s'+i+' = new Map()').join('\n')}
export function many(){${Array.from({length:10},(_,i)=>'s'+i+'.clear()').join(';')}}`
},async({page,run,render,enter})=>{
  const start = 'src/app.ts#work'
  const {items:[{id}]} = await run('uncertainties')
  await run('uncertainty resolve',{id,to:'src/app.ts#save',actor:'ai',rationale:'Exercise reviewed shortcut'})
  await render()
  const {items:[expected]} = await run('effects',{start})
  const panel = await enter(start)
  const card = panel.locator('[data-proof="static"]')
  await card.locator('summary').click()
  await card.locator('[data-step="ai"]').waitFor()
  assert.deepEqual(await steps(card),[...expected.path,...expected.shorterPath].map(e=>e.provenance))
  await view(panel,'assumptions')
  assert.equal(await panel.locator('[data-effect-issue="'+id+'"]').count(),1)
  const many = await enter('src/app.ts#many')
  const bindings = ()=>many.locator('[data-binding]').evaluateAll(nodes=>nodes.map(n=>n.dataset.binding))
  for (const offset of [0,8]) {
    const result = await run('effects',{start:'many',offset,limit:8})
    assert.deepEqual(await bindings(),result.items.map(i=>i.binding))
    if (!offset) await many.getByRole('button',{name:'下一页'}).click()
  }
  await many.getByRole('button',{name:'上一页'}).click()
  await page.getByLabel('读写类型').selectOption('read')
  assert.deepEqual(await bindings(),[])
  await page.getByLabel('读写类型').selectOption('write')
  assert.equal((await bindings()).length,8)
}))

test('a candidate shows its declaration, an approval adds its owner finding, and expiry withdraws both paths',()=>map({
  'invaria.json':{modules:{client:'src/client',data:'src/data'},
    entities:{items:{binding:'data#book',owner:'data',public:['save']}}},
  'src/client/api.ts':"import {book} from '../data/store'; function forward(){book.clear()} export function invoke(cb){cb()}",
  'src/data/store.ts':'export const book=new Map(); export function save(){book.clear()}',
  'src/routing.json':{version:1}
},async({run,render,enter,put})=>{
  const start = 'src/client/api.ts#invoke'
  const binding = {id:'registered-handler',from:start,expression:'cb()',kind:'call',target:'src/client/api.ts#forward',
    evidence:['src/routing.json'],rationale:'Exercise the current handler selection.'}
  for (const complete of [false,true]) {
    put({'invaria.bindings.json':{version:1,bindings:[{...binding,complete}]}})
    const {reviewDigest,generationId} = await run('bindings preview')
    await run('bindings import',{reviewDigest,generationId})
    await render()
    const panel = await enter(start)
    if (!complete) {
      assert.equal(await panel.locator('[data-proof]').count(),0)
      await view(panel,'possible')
    }
    const card = panel.locator('[data-proof="'+(complete?'reviewed':'candidate')+'"]')
    await card.locator('summary').click()
    await card.locator('[data-step]').first().waitFor()
    assert.match(await card.innerText(),/registered-handler/)
    assert.deepEqual(await steps(card),[complete?'human':'candidate','static'])
    const findings = card.locator('[data-effect-finding]')
    if (!complete) assert.equal(await findings.count(),0)
    else {
      assert.match(await card.innerText(),/受保护实体\s*items\s*负责模块\s*data/)
      const {items:[actual]} = await run('effects',{start})
      assert.equal(actual.diagnostics[0].rule,'OWNER_WRITE')
      assert.equal(await findings.getAttribute('data-effect-finding'),actual.diagnostics[0].id)
    }
  }
  put({'src/routing.json':{version:2}})
  const {stale:[id]} = await run('sync')
  await render()
  const panel = await enter(start)
  assert.equal(await panel.locator('[data-proof]').count(),0)
  await view(panel,'possible')
  assert.equal(await panel.locator('[data-proof]').count(),0)
  await view(panel,'frontiers')
  assert.match(await panel.locator('[data-effect-issue="'+id+'"]').innerText(),/已过期/)
}))

test('the offline deferred view labels conditional consumption without merging it into entry effects',()=>map({
  'src/lazy.js':`const state = new Map()
    function* pages(){state.set(1,true); yield true}
    export function request(){return pages()}
    export function drop(){pages()}`
},async({page,render,enter,run})=>{
  await render()
  const start = 'src/lazy.js#request'
  const {items:[hit]} = await run('effects',{start,view:'deferred'})
  const root = await enter(start)
  await view(root,'possible')
  assert.equal(await root.locator('[data-proof]').count(),0)
  await view(root,'deferred')
  assert.match(await root.innerText(),/继续迭代或等待/)
  const card = root.locator('[data-proof="candidate"]')
  assert.equal(await card.getAttribute('data-binding'),hit.binding)
  await card.locator('summary').click()
  await card.locator('[data-step="conditional"]').waitFor()
  assert.deepEqual(await steps(card),hit.path.map(s=>s.provenance))
  assert.match(await card.innerText(),/转交返回值[\s\S]*假设消费/)
  await page.setViewportSize({width:375,height:740})
  assert(await fits(root))
  const drop = await enter('src/lazy.js#drop')
  assert.equal(await drop.locator('[data-effect-view="deferred"]').count(),0)
}))

test('operation grouping in the offline map exposes the matching branch at the source location',()=>map({
  'src/core.ts':`const state = new Map()
function apply(input){
  if(input==='ignore')return
  state.set(1,2)
  state.set(2,3)
}
export function entry(){apply('keep')}`
},async({page,run,render,enter})=>{
  await render()
  const start = 'src/core.ts#entry'
  const panel = await enter(start)
  const cards = panel.locator('[data-binding="src/core.ts#state"]')
  assert.equal(await cards.count(),1)
  await panel.getByLabel('读写分组').selectOption('operation')
  const expected = await run('effects',{start,groupBy:'operation',kind:'write'})
  assert.equal(expected.total,2)
  assert.equal(await cards.count(),expected.total)
  const summary = cards.last().locator('summary')
  assert.match(await summary.innerText(),/core\.ts:5:/)
  await summary.click()
  await cards.last().getByText('实参匹配',{exact:true}).waitFor()
  await page.setViewportSize({width:375,height:740})
  assert(await fits(panel))
  await panel.getByLabel('读写分组').selectOption('resource')
  assert.equal(await cards.count(),1)
}))

test('offline branch proofs distinguish mixed inputs from an exact membership result',()=>map({
  'src/paths.ts':`const yes=new Map(),no=new Map()
const test=x=>x==='a'||x==='b'
function select(tag){if(test(tag)) yes.clear(); else no.clear()}
export function all(flag){select(flag?'a':'b')}
export function mixed(flag){select(flag?'a':'c')}`
},async({page,run,render,enter})=>{
  await render()
  for (const [name,badge,count] of [['all','实参匹配',1],['mixed','分支条件未定',2]]) {
    const start='src/paths.ts#'+name
    const expected=await run('effects',{start,kind:'write'})
    assert.equal(expected.total,count)
    const panel=await enter(start)
    assert.equal(await panel.locator('[data-binding]').count(),count)
    for (const {binding} of expected.items) {
      const card=panel.locator('[data-binding="'+binding+'"]')
      await card.locator('summary').click()
      await card.getByText(badge,{exact:true}).waitFor({timeout:3000})
    }
    await page.setViewportSize({width:375,height:740})
    assert(await fits(panel))
  }
}))

test('the offline map preserves path scope, operand evidence and withdrawn roots',()=>map({
  'src/paths.js':`import {mkdirSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
const directory='box'
function ensure(p){mkdirSync(p)}
export function run(){ensure(directory);ensure(join(directory,'inner'))}
export function replace(){writeFileSync(resolve(directory,'/elsewhere'),'item')}`
},async({render,enter,inspect,run})=>{
  const start = 'src/paths.js#run'
  const p = await render()
  const find = f=>p.uncertainties.find(u=>u.enclosing==='src/paths.js#'+f && u.evidence.flow?.operand)
  const missing = await inspect(find('replace').id)
  assert.match(await missing.innerText(),/原路径已失去依据/)
  assert.equal(await missing.locator('[data-path-relation="reset"]').count(),1)
  const issue = find('ensure')
  for (const mode of ['possible','confirmed']) {
    if (mode==='confirmed') {
      await run('uncertainty resolve',{id:issue.id,kind:'write',binding:issue.evidence.flow.targets[0],
        rationale:'Review both call sites.'})
      await render()
    }
    const {items:[hit]} = await run('effects',{start,view:mode})
    const panel = await enter(start)
    if (mode==='possible') await view(panel,mode)
    const card = panel.locator('[data-proof="'+(mode==='confirmed'?'reviewed':'candidate')+'"]')
    await card.locator('summary').click()
    const summary = card.locator('[data-operand="node"] [data-path-relation]')
    await summary.first().waitFor()
    assert.deepEqual(await summary.evaluateAll(nodes=>nodes.map(n=>n.dataset.pathRelation)),
      [...hit.operands.map(o=>o.pathRelation),...hit.path.at(-1).pathRelations])
    assert.deepEqual(hit.operands.map(o=>o.pathRelation),['child','self'])
    assert.match(await card.innerText(),/资源实参/)
    assert(await fits(card))
  }
}))
