// Assemble existing, verified snapshots. This viewer has no policy or graph logic.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { encode } from 'gpt-tokenizer/encoding/o200k_base'
import { root } from './fixture.mjs'
import { render } from '../render.mjs'
import { route, routeData, externalCalls } from '../route.mjs'
import { hash, json } from '../snapshot.mjs'
import { verifyOutput } from '../publish.mjs'
import { sarif, summary } from '../report.mjs'
import { selectVariant } from '../verdict.mjs'
import histories from './histories.json' with { type: 'json' }

const out = path.join(root,'output')
const audit=process.argv[2]==='--check'
assert(process.argv.length===(audit?3:2),'usage: node compiler/test/showcase.mjs [--check]')
if(!audit)fs.mkdirSync(out,{recursive:true})
function evidence(folder,name) {
  const file=path.join(out,folder,'report.json')
  return JSON.parse(fs.readFileSync(fs.existsSync(file)?file:path.join(root,'docs/gate/evidence/'+name+'.json')))
}
const first = evidence('polyglot','multi-report').languages
const languages = {...first,...evidence('extended','extended-report').languages}
const boundary=evidence('boundary','boundary-report').languages
const extra=Object.fromEntries(Object.entries(histories).map(([id,h])=>{
  const file=path.join(out,h.report)
  const report=JSON.parse(fs.readFileSync(fs.existsSync(file)?file:path.join(root,'docs/gate/evidence',h.archive)))
  return [id,h.key?report[h.key]:report]
}))
const projects = {warehouse:evidence('extended/warehouse','warehouse-report'),...extra,...boundary,hybrid:languages.hybrid,sqlite:languages.sqlite,django:languages.django,
  cgo:languages.cgo,bridge:languages.bridge,interop:languages.interop,
  mixed:evidence('polyglot/mixed','mixed-report'),market:evidence('accept','report'),...languages}
const labels = {
  native:'条件构建与宏 · Rust → C++ → C',
  dispatch:'接口分派与反射 · Java',
  sqlalchemy:'同一份库存 · SQLAlchemy 与 Kysely',
  jdbc:'订单到共享账本 · Java、Go、Python、TypeScript',
  cgo:'门店订单 · Go → Rust → C++ → C',
  hybrid:'网店与门店 · Python、C# → Rust → C++ → C', sqlite:'共享库存表 · Node.js、Python 与 SQLite', django:'数据库条件扣减 · Django',
  warehouse:'16 种语言 · 13 类库存', bridge:'Python → Rust → C++ → C', interop:'Rust → C++ → C',
  mixed:'5 种语言 · 4 类库存', market:'订单预留与退回 · TypeScript',
  typescript:'TypeScript',javascript:'JavaScript',python:'Python',java:'Java',go:'Go',
  c:'C',cpp:'C++',rust:'Rust',csharp:'C#',kotlin:'Kotlin',scala:'Scala',swift:'Swift',php:'PHP',
  ruby:'Ruby',lua:'Lua',dart:'Dart'
}
const scenarios = {good:'正常预留',pr:'PR · 绕过所有者',fixed:'PR · 已修复',unknown:'无法静态判定',
  private:'调用私有入口',relaxed:'PR · 只放宽规则',review:'PR · 规则待审批',
  'same-import':'原有读依赖变为写入',bad:'直写检查结果'}
const catalog = []
let childPin
let total = 0
for(const [id,report] of Object.entries(projects)) {
  const states = []
  const history=histories[id]
  const folder = history?history.folder:boundary[id]?'boundary/'+id:id==='market'?'accept':(id==='mixed'||first[id])?
    'polyglot/'+id:'extended/'+id
  for(const [key,title] of Object.entries(history?.states??scenarios)) {
    const name=(history?.prefix??'')+key
    const stamp = report.results.find(r=>r.name===name)
    if(history)assert(stamp?.['model.json'],id+' missing '+name)
    if(!stamp) continue
    const recent = path.join(out,folder,name)
    const dir = fs.existsSync(path.join(recent,'model.json')) ? recent : path.join(root,'reports',id,key)
    const raw = fs.readFileSync(path.join(dir,'model.json'),'utf8')
    const model = JSON.parse(raw)
    if(audit) {
      const manifest=verifyOutput(dir,stamp['manifest.json'])
      assert.equal(manifest.exit,stamp.exit,id+' '+key+' gate status changed')
      assert.equal(hash(summary(model)),stamp['summary.md'],id+' '+key+' stale summary')
      assert.equal(hash(json(sarif(model))),stamp['results.sarif'],id+' '+key+' stale SARIF')
    }
    const html = render(model)
    const pin=html.match(/script-src '(sha256-[^']+)'/)[1]
    childPin ??= pin
    assert.equal(pin,childPin)
    assert.equal(hash(raw),stamp['model.json'],id+' '+key+' unverified model')
    assert.equal(hash(html),stamp['index.html'],id+' '+key+' unverified map')
    const full = encode(Object.entries(model.sources).map(([name,body])=>name+'\n'+body).join('\n')).length
    const routesFor = model => model.entities.flatMap(e=>e.entries.map((entry,i)=>{
      const short=entry.split('#')[1]
      const op=e.entries.filter(s=>s.endsWith('#'+short)).length===1 ? short : entry
      const callers=[...new Set(externalCalls(model,e.owner,e.targets[i]).map(c=>c.from))]
      const choices=(callers.length?callers:[undefined]).map(caller=>{
        const text=route(model,e.id,op,caller)
        const positions=route(model,e.id,op,caller,false)
        const sites=routeData(model,e.id,op,false,caller).sites
        const files=new Set(sites.map(site=>site.file).filter(f=>Object.hasOwn(model.sources,f))).size
        return {caller,files,full:{text,tokens:encode(text).length},locations:{text:positions,tokens:encode(positions).length}}
      })
      return {name:e.id+' · '+op,choices}
    }))
    const builds=model.checks?.map(c=>({id:c.id,routes:routesFor(selectVariant(model,c.id))}))
    const data = {html,full,count:Object.keys(model.sources).length,builds,routes:builds?undefined:routesFor(model)}
    const fast = gzipSync(JSON.stringify(data),{level:6}).toString('base64')
    states.push({key,title,data:fast})
    total++
  }
  const label=history?.label??labels[id]
  assert(label && states.length >= 2,'Missing snapshots for '+id)
  catalog.push({id,label,states})
}
const template=fs.readFileSync(new URL('./showcase.html',import.meta.url),'utf8').replace(/\r\n?/g,'\n')
const main=template.match(/<script>([\s\S]*?)<\/script>/)[1]
const mainPin='sha256-'+createHash('sha256').update(main).digest('base64')
const file=path.join(out,'Invaria-16.html')
const built=template.replace('__SCRIPTS__',"'"+mainPin+"' '"+childPin+"'")
  .replace('__CATALOG__',()=>JSON.stringify(catalog).replaceAll('<','\\u003c'))
if(audit)assert.equal(hash(built),hash(fs.readFileSync(file)),'Stale showcase. Rebuild and rerun the offline browser tests.')
else fs.writeFileSync(file,built)
console.log(catalog.length,'repositories,',total,'verified interactive maps, SHA256',hash(fs.readFileSync(file)))
