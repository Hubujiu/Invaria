import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { cases as repeated, separate } from '../test/drizzle-audit.mjs'
import { specimen, file as drizzleFile } from '../test/drizzle-cases.mjs'
import { goMethodFixture, client as goClient } from '../test/go-method-cases.mjs'
import { lifetimeSource } from './lifetimes.mjs'
import { handleFixture, client } from '../test/handle-cases.mjs'
import { databaseTable, clientOptions, databaseView, classification } from './database-view.mjs'
const style=fs.readFileSync(new URL('./style.css',import.meta.url),'utf8')
const pct=(a,b)=>(100*(1-a/b)).toFixed(1)+'%'
const titles={market:'商店',mixed:'五语言仓库',warehouse:'十六语言仓库'}
export function markdown({summary:s,database:d,inputs,release,sha256,rows}) {
  const p=s.projects
  return [
    '# Invaria '+release+' · 验收测评',
    '',
    '共 '+s.passed+' 项匹配预期。业务违规和证据不足都要正确拦截才能通过。',
    '源文件集摘要为 `'+inputs.sha256+'`，结果摘要为 `'+sha256+'`。',
    '',
    '## 架构和源码',
    '',
    p.pass+' 个正常项目放行，'+p.direct+' 处直接写入精确定位，'+p.unknown+' 个不确定场景进入复核。中文短语首位命中 '+p.top1+' 次。',
    '入口签名中 '+p.typed+' 项来自类型系统，'+p.syntax+' 项来自语法声明。样例只说明选定场景的表现。',
    'JVM 的 '+s.categories.jvm+' 个方法共执行 '+s.jvm.runs+' 组请求。'+s.jvm.clear+' 个方法未发现违规，'+s.jvm.private+' 个调用未公开入口，'+s.jvm.writes+' 个直接写入，'+s.jvm.unresolved+' 个需复核。每组都从 12 件开始，依次预留 3 和 −2 件。',
    '',
    'Go 的 '+s.categories['go-method']+' 个探针分别注入两个接收者。未决候选、执行异常和确定调用按方法核对。','',
    'C++ 的 '+s.categories.native+' 个生命周期程序核对构建条件、正常与负数两次请求后的库存、调用位置和隐式清理路径。','',
    '## 从业务短语到写入行',
    '',
    '| 仓库 | 文件数变化 | 全读 Token | 发现与路由 | 节省 | MCP 精简首轮 | MCP 完整首轮 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...Object.entries(s.cost).map(([k,c])=>`| ${titles[k]} | ${c.files} → ${c.routeFiles} | ${c.fullTokens} | ${c.routeTokens} | ${pct(c.routeTokens,c.fullTokens)} | ${c.compactFirst} | ${c.fullFirst} |`),
    '',
    '使用 o200k_base。全读包含选定源码路径及内容。发现与路由包含查询参数、首位结果、路由参数与源码片段。MCP 首轮另计工具列表、说明、两次实际调用请求与返回文本。未调用模型。',
    '',
    '## 独立数据库观测',
    '',
    '本次重新分析 '+d.cases+' 个样例并核对归档。'+d.writes+' 次写入尝试中 '+d.preciseWrites+' 次精确、'+d.uncertainWrites+' 次复核。'+d.nonWrites+' 个非写入样本有 '+d.reviewNonWrites+' 次保守拦截。实时重放另行执行。',
    '同组对比保留 '+d.cohort.cases+' 个旧样例，原有 '+d.cohort.writes+' 次写入中精确定位从 '+d.cohort.before+' 次变为 '+d.cohort.after+' 次。新增 '+d.cohort.added+' 个样例。','',
    ...databaseTable(rows),'',
    '另有 '+s.categories['drizzle-audit']+' 个重复提交与多库实验，分别校验两库余额、预编译数、实际执行次数和提交行变更。它们单独计量。',''
  ].join('\n')
}
const sections={project:'语言与框架',policy:'架构规则',stock:'库存契约',native:'C++ 生命周期',jvm:'JVM 反射','go-method':'Go 接口与反射',navigation:'导航',cli:'CLI',mcp:'MCP',database:'数据库','drizzle-audit':'Drizzle 重复执行与多库'}
const scenarios={public:'公开入口',direct:'越权写入',unknown:'不确定访问',pin:'签名匹配',drift:'签名漂移',navigate:'业务寻址'}
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const {sources,cases}=handleFixture()
const checkout=sources[client].split('\n')
const goCheckout=goMethodFixture().sources[goClient].split('\n')
function handleDetail(id,o,go){
  const {start,end}=go?o:cases.find(c=>c.id===id)
  const code=(go?goCheckout:checkout).slice(start-1,end).map((text,i)=>(start+i)+'  '+text).join('\n')
  const balance=([,one,,two])=>'12 → '+(one??'无记录')+' → '+(two??'无记录')
  return `<p>依次预留 3 和 −2 件，库存变化为 <b>${esc(balance(o.runtime))}</b>。
    ${o.alternate?'换用另一接收者后为 <b>'+esc(balance(o.alternate))+'</b>。':''}</p>
    <code>${go?goClient:client}</code><pre>${esc(code)}</pre>`
}
function lifetimeDetail(id,o){
  const {input:{sources},client,worker,flag}=lifetimeSource(id)
  const snippet=file=>`<code>${esc(file)}</code><pre>${esc(sources[file].trimEnd().split('\n').map((s,i)=>(i+1)+'  '+s).join('\n'))}</pre>`
  const [before,,one,,two]=o.runtime
  const why=o.unknown.length?'无法确认隐式调用的具体目标，先复核。':o.fail.length?
    '订单通过对象的构造或清理调用了库存内部方法。':o.trace.length?'路径经过库存公开入口。':'当前构建中没有找到写入路径。'
  return `<p>依次预留 3 和 −2 件，库存变化为 <b>${before} → ${one} → ${two}</b>。${why}
    ${flag===undefined?'':'构建参数 BYPASS='+flag+'。'}</p>${snippet(client)}${snippet(worker)}`
}
function submissionDetail(id,o){
  const [stock,archive,prepared,submitted,committed]=o.runtime
  const statement=specimen([...repeated,...separate].find(c=>c.id===id))
  return `<p>库存库 <b>12 → ${esc(stock)} 件</b>，归档库 <b>12 → ${esc(archive)} 件</b>。</p>
    <p>准备 UPDATE ${esc(prepared)} 次，实际执行 ${esc(submitted)} 次，库存库提交 ${esc(committed)} 次行变更。
    执行次数包含两个库。回滚前的操作仍要检查。</p>
    <code>${esc(drizzleFile)}</code><pre>${esc(statement.trim())}</pre>`
}
function row(record) {
  const {id,observed:o,adapters,runtime}=record
  const [section,sample,scenario]=id.split('/')
  const go=section==='go-method',dispatch=go||section==='jvm'
  const bucket=section==='database'?classification(o,runtime):''
  const multi=section==='drizzle-audit'
  const status=section==='native'&&o.unknown.length?'需复核':multi?(o.gate.some(g=>g[0]==='OWNER_WRITE')?'写入拦截':'需复核'):dispatch?(o.gate.length?(o.gate[0].startsWith('UNRESOLVED')?'需复核':'违规'):'无违规'):
    ({review:bucket==='false-block'?'保守误报':'需复核',read:'读取',write:'写入拦截',none:'无写入'})[o.classification]??
    (o.exit===undefined?'已验证':['放行','拦截','输入拒绝','独立审批'][o.exit])
  const evidence=[...o.fail??[],...o.unknown??[],...o.proposal??[]]
  const mark=record.snippet?.marks[0]
  const explanation=multi?'UPDATE × '+o.runtime[3]+'　库存 12 → '+o.runtime[0]+'　归档 12 → '+o.runtime[1]:bucket?((mark?mark[0]+' · '+mark[1]+':'+mark[2]:(o.sites[0]?.[1]??'未发现写入'))+
    '　库存 12 → '+(runtime.remaining??'无记录')):
    evidence[0]??o.gate?.[0]?.toString()??o.sites?.[0]?.toString()??(o.entry?o.entry+' → '+o.write:o.signature??o.query??o.tool??o.command??
      (adapters?'入口可达 · '+adapters.join(' / '):'查看详情'))
  const detail=JSON.stringify({...o,...(adapters?{adapters}:{})},null,2)
  const proof=bucket?databaseView(record,esc):`${section==='native'?lifetimeDetail(sample,o):dispatch?handleDetail(sample,o,go):multi?submissionDetail(sample,o):''}<pre>${esc(detail)}</pre>`
  return `<details id="case/${esc(id)}" data-section="${esc(section)}" data-client="${bucket?'client-'+esc(sample):''}" data-bucket="${bucket}" data-review="${o.classification==='review'?'db-review':o.unknown?.length?'unknown':o.review?'approval':''}"><summary>
    <span>${sections[section]}</span><b>${esc(sample)}${scenario?' · '+esc(section==='project'?scenarios[scenario]:scenario):''}</b>
    <span class="result c${o.classification==='review'||multi||dispatch&&o.gate.length?1:o.exit}">${status}</span><code>${esc(explanation)}</code><i aria-hidden="true">＋</i></summary>
    <div class="detail"><b>${esc(id)}</b>${proof}</div></details>`
}
function controls(){
  const all=[...document.querySelectorAll('details[data-section]')]
  const search=document.querySelector('input'),select=document.querySelector('select')
  const count=document.querySelector('output'),empty=document.querySelector('#empty')
  const texts=all.map(el=>el.textContent.toLowerCase())
  const info=document.querySelector('#breakdown')
  function filter(target){
    const value=search.value.trim().toLowerCase(),group=select.value
    let visible=0,db=0
    const counts={'precise':0,'write-review':0,'false-block':0,'clean':0}
    for(const [i,el] of all.entries()){
      const {section,review,client,bucket}=el.dataset
      const included=!group || [section,review,client,bucket].includes(group)
      el.hidden=target?target!==el:!(included && texts[i].includes(value))
      if(!el.hidden){
        visible++
        if(bucket){ counts[bucket]++; db++ }
      }
    }
    count.textContent=visible+' / '+all.length
    info.hidden=!db||db!==visible
    for(const [key,n] of Object.entries(counts))info.querySelector('[data-count="'+key+'"]').textContent=n
    empty.hidden=visible>0
  }
  function update(){
    if(location.hash.startsWith('#case/') || location.hash.startsWith('#group/'))
      history.replaceState(null,'','#results')
    filter()
  }
  function follow(){
    const row=document.getElementById(location.hash.slice(1))
    if(location.hash.startsWith('#case/') && row?.matches('details')){
      select.value=row.dataset.client||row.dataset.section
      search.value=row.id.slice(5)
      filter(row)
      row.open=true
      document.getElementById('results').scrollIntoView()
    }else if(location.hash.startsWith('#group/')){
      select.value=location.hash.slice(7)
      search.value=''
      filter()
      document.getElementById('results').scrollIntoView()
    }
  }
  window.addEventListener('hashchange',follow)
  document.addEventListener('click',event=>{
    const a=event.target.closest('a[href^="#"]')
    if(a && a.hash===location.hash && /^#(?:case|group)\//.test(a.hash)){
      event.preventDefault()
      follow()
    }
  })
  search.addEventListener('input',update)
  select.addEventListener('change',update)
  document.querySelector('button').addEventListener('click',()=>{
    search.value=''
    select.value=''
    for(const el of all)el.open=false
    update()
    search.focus()
  })
  filter()
  follow()
}

export function dashboard(report) {
  const {summary:s,database:d,inputs,release,sha256,rows}=report,p=s.projects
  const cost=Object.entries(s.cost).map(([k,c])=>`<div class="line">
    <div><b>${titles[k]}</b><small>${c.files} → ${c.routeFiles} 个文件</small></div>
    <div class="cost"><div>${c.routeTokens.toLocaleString('en-US')} / ${c.fullTokens.toLocaleString('en-US')} Token</div>
      <div class="track"><div style="width:${c.routeTokens*100/c.fullTokens}%"></div></div></div>
    <strong>−${pct(c.routeTokens,c.fullTokens)}</strong></div>`).join('')
  const channels=Object.values(s.cost)
  const script='('+controls.toString()+')()'
  const options=Object.entries(sections).map(([k,label])=>`<option value="${k}">${label} · ${s.categories[k]}</option>`).join('')
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Invaria ${esc(release)} · 验收测评</title><style>${style}</style></head><body>
<header><div><svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true"><path d="M2 8 15 1 28 8 15 15Z M2 15 6 13 15 18 24 13 28 15 15 22Z M2 22 6 20 15 25 24 20 28 22 15 29Z" fill="#4956fa"/></svg><b>Invaria</b><span>验收测评</span><code>v${esc(release)}</code><a href="#results">逐项核对 ↓</a></div></header>
<main><section class="intro"><h1>库存写入必须经过库存所有者</h1><p>${s.passed} 项结果符合预期，覆盖 ${s.categories.cli} 个命令、${s.categories.mcp} 个 MCP 工具。样例中的违规和不确定访问都需要正确拦截。</p></section>
<section class="cards">
${[['正常项目',p.pass,'通过公开入口写入'],['直接写入',p.direct,'命中越权写入行列'],['静态证据不足',p.unknown,'已拦截，需人工复核'],['业务短语命中',p.top1,'首位命中入口与写入行']].map(([k,v,l])=>`<article><b>${k}</b><strong>${v} <em>/ ${p.pass}</em></strong><small>${l}</small></article>`).join('')}
</section>
<section class="panels"><article><h2>从业务短语找到源码</h2>
<p>用 o200k_base 对比寻址和全量读取。寻址计入两次请求、首个匹配和源码片段。</p>
${cost}
<p>MCP 精简模式首次调用含工具说明，三组依次为 ${channels.map(c=>c.compactFirst).join('、')} Token。完整模式为 ${channels.map(c=>c.fullFirst).join('、')} Token。</p>
</article><article><h2>数据库写入判定</h2>
<p>重新分析 <a href="#group/database">${d.cases} 个样例</a>，与实际运行记录逐项核对。</p>
<div class="db"><strong>${d.preciseWrites}<em> / ${d.writes} 次写入精确定位</em></strong>
<div class="track"><div style="width:${d.preciseWrites*100/d.writes}%"></div></div></div>
<div class="legend">${d.uncertainWrites} 次写入需复核</div>
<div class="stat"><span>非写入样本</span><b>${d.nonWrites} 次</b></div>
<div class="stat"><span>其中保守拦截</span><a href="#group/false-block">${d.reviewNonWrites} 次 ↗</a></div>
<p>固定 ${d.cohort.cases} 个旧样例，精确写入从 ${d.cohort.before} 次提升至 ${d.cohort.after} 次。另有 ${d.cohort.added} 个新增样例。</p>
</article></section>
<article id="results"><div class="toolbar"><h2>逐项证据 <output aria-live="polite"></output></h2>
<select aria-label="分类"><option value="">全部分类</option>${options}<option value="unknown">架构证据不足</option><option value="approval">涉及审批</option>
<optgroup label="数据库判定"><option value="precise">写入精确拦截</option><option value="db-review">数据库复核</option><option value="write-review">写入需复核</option><option value="false-block">非写入仍拦截</option><option value="clean">非写入放行</option></optgroup>
<optgroup label="数据库客户端">${clientOptions(rows,esc)}</optgroup></select>
<input type="search" aria-label="查找证据" placeholder="查规则、语言或文件路径"><button>重置</button></div>
<p>展开查看源码、运行结果与判定。试试 <a href="#case/native/localDestructor">C++ 析构</a>、<a href="#case/database/rusqlite/rollback">事务回滚</a>、<a href="#case/database/tag/late">延迟写入</a> 或 <a href="#case/jvm/openReceiver">动态分派</a>、<a href="#case/go-method/ReflectedConditional">Go 接口反射</a>、<a href="#case/drizzle-audit/twiceAwait">两次等待同一查询</a>。</p>
<div id="breakdown" hidden>${Object.entries({precise:'明确越权','write-review':'写入需复核','false-block':'保守误报',clean:'非写入放行'}).map(([key,label])=>`<span>${label} <b data-count="${key}"></b></span>`).join('')}</div>
${rows.map(row).join('')}<p hidden id="empty">未找到匹配项，试试重置筛选。</p></article>
<footer>受测文件 ${inputs.files} 项 · 摘要 ${esc(inputs.sha256)}<br>测评结果 SHA-256 ${esc(sha256)}</footer></main>
<script>${script}</script></body></html>\n`
}
