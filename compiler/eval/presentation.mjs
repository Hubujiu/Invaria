import fs from 'node:fs'
import { sameMembers } from './oracle.mjs'
import { createHash } from 'node:crypto'
import { cases as repeated, separate, source as drizzleSource } from '../test/drizzle-audit.mjs'
import { specimen, file as drizzleFile } from '../test/drizzle-cases.mjs'
import { goMethodFixture, client as goClient } from '../test/go-method-cases.mjs'
import { dispatchFixture, dispatchGroups } from '../test/ts-dispatch-cases.mjs'
import { csharpFixture,client as csClient } from '../test/csharp-cases.mjs'
import { pythonFixture,client as pythonClient } from '../test/python-dispatch-cases.mjs'
import { cases as capturedCopies } from '../test/lambda-copy-cases.mjs'
import { boundaryPrograms } from '../test/boundary-programs.mjs'
import { lifetimeSource } from './lifetimes.mjs'
import { handleFixture, client } from '../test/handle-cases.mjs'
import { direct, uncertain, checkout as orderFile } from '../test/fixture.mjs'
import { buildChanges } from '../test/policy-builds.mjs'
import { base, sourcePatches } from './stock/cases.mjs'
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
    'Python 的 '+s.categories['probe-python']+' 个程序分别接收两种指令，核对名称捕获、异常和闭包作用域。','',
    'C# 的 '+s.categories['probe-csharp']+' 个方法分别传入指向两个入口的方法和委托，核对余额、异常、候选及方法位置。','',
    'TypeScript 与 JavaScript 共 '+(s.categories['probe-typescript']+s.categories['probe-javascript'])+' 个程序，逐对核对真实余额和各自的定位。','',
    '另有 '+s.categories['probe-program']+' 个多语言固定程序。核对源码、静态门禁、构建、调用位置与独立执行结果。','',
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
const sections={'probe-program':'多语言程序对照',project:'语言与框架',policy:'架构规则',stock:'库存契约','probe-typescript':'TypeScript 动态调用','probe-javascript':'JavaScript 动态调用','probe-csharp':'C# 委托与反射','probe-python':'Python 绑定与反射',native:'C++ 生命周期',jvm:'JVM 反射','go-method':'Go 接口与反射',navigation:'导航',cli:'CLI',mcp:'MCP',database:'数据库','drizzle-audit':'Drizzle 重复执行与多库'}
const scenarios={public:'公开入口',direct:'越权写入',unknown:'不确定访问',pin:'签名匹配',drift:'签名漂移',navigate:'业务寻址'}
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const {sources,cases}=handleFixture()
const goFixture=goMethodFixture(),csFixture=csharpFixture()
const drizzleGroups=[repeated,separate].map(group=>{
  const text=drizzleSource(false,group)
  const probes=group.map(c=>{
    const body=specimen(c), start=text.slice(0,text.indexOf(body)).split('\n').length+1
    return [c.id,{text,start,end:start+body.trim().split('\n').length-1}]
  })
  return new Map(probes)
})
const notes={
  OWNER_WRITE:'绕过库存所有者，直接写入库存。',PRIVATE_ENTRY:'调用了库存所有者未公开的接口。',
  ENTRY_SCOPE:'公开入口写入了未获授权的另一项数据。',UNCERTAIN:'无法确认这次访问是否会写入库存，需人工复核。',
  UNRESOLVED:'无法确认调用目标，需人工复核。',LOST_WRITE_PATH:'原先能确认的写入路径已中断，需复核库存是否仍由指定入口更新。',
  SIGNATURE:'公开入口的参数或返回值发生变化。',SIGNATURE_UNKNOWN:'无法确认公开入口的参数和返回值。',
  BINDING:'无法将受保护的数据定位到唯一声明。',ENTRY:'无法找到唯一匹配的公开入口。',
  UNOWNED:'新增源码没有归属模块。',EMPTY:'声明的模块没有对应源码。',DEPENDENCY:'模块访问了规则未授权的依赖。',
  CYCLE:'模块形成了循环依赖。',LAYER:'依赖方向不符合规定的模块层级。',
  TEST_REQUIRED:'缺少与本次变更匹配的可信测试记录。',TEST_FAILED:'库存行为测试失败，需修复后重试。',
  POLICY_INVALID:'候选规则无效，无法完成对照。',POLICY_REVIEW:'规则或受保护测试发生变化，须由独立审核人确认。'
}
const pin=(id,title)=>`<a href="#case/${esc(id)}">${title}</a>`
const small=text=>`<small>${esc(text)}</small>`
const panel=(title,body)=>`<section><h3>${title}</h3>${body}</section>`
const fact=(key,value)=>`<div class="measure"><span>${esc(key)}</span> <b>${esc(value)}</b></div>`
const quantities=values=>values.map(n=>n??'无记录').join(' → ')

// All source text comes from the same trusted fixtures as the observation.
// Keep distinct columns on a single line, even for two awaits of one query.
function source(file,text,start,end,sites){
  const lines=text.split('\n').slice(start-1,end).map((line,i)=>{
    const n=start+i,cols=new Set(sites.filter(s=>s.row===n).map(s=>s.col))
    let code='',cursor=0
    for(const col of [...cols].sort((a,b)=>a-b)){
      const at=col-1
      if(at<cursor || at>=line.length)continue
      const token=line.slice(at).match(/^(?:\.\.\.[\w$]*|~?[\w$]+(?:(?:\.|::)[\w$]+)*!?)/)?.[0]??Array.from(line.slice(at))[0]
      code+=esc(line.slice(cursor,at))+'<mark>'+esc(token)+'</mark>'
      cursor=at+token.length
    }
    return `<span class="src-line"><span class="lineno">${n}</span><span>${code}${esc(line.slice(cursor))}</span></span>`
  })
  return `<code class="filename">${esc(file)}</code><pre class="source">${lines.join('')}</pre>`
}
function site(value){
  const [name,at]=value.split('@'),[,file,row,col]=at?.match(/^(?:(.*):)?(\d+):(\d+)/)??[]
  return {name,file,row:Number(row),col:Number(col)}
}
function dispatchDetail(sample,o,section){
  const go=section==='go-method',cs=section==='probe-csharp'
  const {start,end}=go||cs?o:cases.find(c=>c.id===sample)
  const file=go?goClient:cs?csClient:client,code=(go?goFixture.sources:cs?csFixture.sources:sources)[file]
  const calls=o.gate.length?o.gate:o.sites
  const signals=calls.map(site),unknown=signals.some(s=>s.name==='UNRESOLVED')
  const violation=signals.find(s=>['OWNER_WRITE','PRIVATE_ENTRY'].includes(s.name))
  const read=signals.some(s=>s.name.startsWith('read.'))
  const status=violation?'违规拦截':unknown?'需复核':'未见违规'
  const changes=[o.runtime,o.alternate].filter(Boolean)
  const extra=changes.find(a=>Number.isFinite(a[3])&&Number.isFinite(a[1])&&a[3]>a[1])
  const error=changes.flat().find(v=>v==='panic'||String(v).endsWith('Exception'))
  const why=violation?notes[violation.name]:unknown?
    (error?'调用出现异常，无法确认有效的写入路径，需人工复核。':o.candidates?.length?
      '运行时才会选择入口，可能调用未公开的方法，需人工复核。':'调用目标取决于运行时输入，需人工复核。'):
    read?'只读库存，未发现越权写入。':'通过库存所有者公开的入口访问，未见违规。'
  const run=a=>quantities([12,a[1],a[3]])
  const balances=run(o.runtime)+(o.alternate?'　 /　'+run(o.alternate):'')
  const test=panel('库存实测',small('每组从 12 件开始，依次请求预留 3 件、−2 件。')+
    fact(o.alternate?(cs?'传入 Reserve':go?'传入 Guard':'传入 Worker'):'剩余件数',run(o.runtime))+
    (o.alternate?fact(cs?'传入 Hold':go?'传入 Writer':'传入 Guard',run(o.alternate)):'')+
    (error?small('调用异常　'+error):extra?
      small('负数请求后，实测库存反增了 '+(extra[3]-extra[1])+' 件。'):''))
  if(cs && o.lookup)signals.push(site('lookup@'+o.lookup))
  const evidence=panel('判定位置',source(file,code,start,end,signals)+
    small(calls.join('　'))+(o.candidates??[]).map(c=>{
      const [name]=c.split('@')
      return small((c.endsWith(':entry')?'可能的公开入口　':'可能的内部方法　')+name.split('/').at(-1).split(':')[0])
    }).join(''))
  return {why,status,summary:'库存 '+balances,body:test+evidence}
}
function scriptSources(ext){
  return new Map(dispatchGroups.map(suite=>{
    const fixture=dispatchFixture(ext,suite)
    return [fixture.sourceSHA256,fixture]
  }))
}
const scripts={'probe-typescript':scriptSources('ts'),'probe-javascript':scriptSources('js')}
function scriptDetail(id,o,section){
  const {file,start,end,runtime,sites,gate}=o
  const {input,api}=scripts[section].get(o.sourceSHA256)
  const signals=gate.length?gate.map(site):sites.map(row=>site('site@'+row[2]))
  const targets=sites.flatMap(row=>row[5]?[site('origin@'+row[5])]:[])
  const violations=signals.filter(s=>['OWNER_WRITE','PRIVATE_ENTRY'].includes(s.name))
  const review=gate.length && !violations.length
  const status=violations.length?'违规拦截':review?'需复核':'未见违规'
  const reading=sites.some(([,to])=>to.startsWith('read.'))
  const why=review?'运行时选择的对象、绑定或执行次数尚不明确，需人工复核。':
    violations.length?signals.some(s=>s.name==='OWNER_WRITE')?notes.OWNER_WRITE:
      sites.some(row=>row[4]?.includes('set units'))?'给对象赋值触发了库存内部的写入方法。':
      sites.some(row=>row[4]?.includes('get charged'))?'读取属性时触发了会扣减库存的内部方法。':notes.PRIVATE_ENTRY:
    reading?'本次操作只读取库存。':!sites.length?'普通字段没有触发库存访问器。':'订单通过库存公开入口提交请求。'
  const sibling=section==='probe-typescript'?'probe-javascript':'probe-typescript'
  const amounts=quantities([12,...runtime])
  const test=panel('库存实测',small('从 12 件开始，依次传入 3 和 −2。')+
    fact('剩余件数',amounts)+small(gate.join('　'))+
    sites.map(([,,at,kind,detail])=>small(at+'　'+(detail??kind))).join('')+
    pin(sibling+'/'+id,'查看 '+(sibling==='probe-javascript'?'JavaScript':'TypeScript')+' 对照'))
  const origin=targets.filter(s=>s.file===api)
  const owner=origin.length?source(api,input.sources[api],Math.min(...origin.map(s=>s.row)),
    Math.max(...origin.map(s=>s.row)),origin):''
  const evidence=panel('判定位置',source(file,input.sources[file],start,end,
      [...signals,...targets.filter(s=>s.file===file)])+owner)
  return {why,status,summary:'库存 '+amounts,body:test+evidence}
}
function pythonDetail(id,o){
  const text=pythonFixture(id).sources[pythonClient]
  const verdicts=[...o.fail,...o.unknown]
  const signals=verdicts.length?verdicts.map(site):o.sites.map(([key,,p])=>site(key+'@'+p))
  const status=o.fail.length?'违规拦截':o.unknown.length?'需复核':'未见违规'
  const error=o.runtime.includes('TypeError')
  const why=o.fail.length?notes[signals[0].name]:
    error?'捕获的值不能作为方法名，两次调用均发生类型错误。':
    o.unknown.length?'同一处调用的目标受运行时输入影响，需核对被绑定的值。':
    o.sites[0][0]==='read'?'两次请求只读取库存。':'两组输入均经过库存公开入口。'
  const balances=([,one,,two])=>quantities([12,one,two])
  const test=panel('库存实测',small('从 12 件开始，两次请求的数量分别为 3 和 −2。')+
    fact('默认输入',balances(o.runtime))+fact('更换输入',balances(o.alternate))+
    (error?small('异常　TypeError'):o.alternate[1]===null?small('库存记录被删除。'):
      o.alternate[3]>o.alternate[1]?small('负数请求后，库存增加了 '+(o.alternate[3]-o.alternate[1])+' 件。'):''))
  const evidence=panel('订单函数',source(pythonClient,text,1,text.trimEnd().split('\n').length,signals)+
    small(verdicts.join('　'))+(o.candidates.length?small('可能目标　'+o.candidates.join('　')):''))
  return {why,status,summary:'库存 '+balances(o.runtime)+'　 /　'+balances(o.alternate),body:test+evidence}
}
let programs
// The same measured case may include both a confirmed private reference and
// an unresolved indirect call. Keep each witness and both runtime outcomes.
function programDetail(id,o){
  programs??=boundaryPrograms()
  const {sources}=programs.get(id).input
  const locations=[...o.fail,...o.unknown].map(site)
  const names=[...new Set(locations.map(s=>s.file))]
  if(!names.length)names.push(Object.keys(sources).find(f=>f.startsWith('src/orders/')))
  const code=names.map(file=>{
    const text=sources[file].trimEnd()
    return source(file,text,1,text.split('\n').length,locations.filter(s=>s.file===file))
  }).join('')
  const [actual]=o.runtime
  const labels={left:'剩余库存',afterPositive:'正数请求后',afterNegative:'负数请求后',
    readSlot:'读取槽位的最终库存',writeSlot:'写入槽位的最终库存',incompatibleKey:'键类型不兼容',
    action:'实际操作',negativeAccepted:'接受负数请求',method:'选中方法',entry:'选中入口',
    cast:'目标类型',outcome:'调用结果',choice:'运行时选择',replaced:'替换的方法',
    candidates:'候选目标',publicValue:'公开路径余额',privateValue:'内部路径余额'}
  const value=v=>typeof v==='boolean'?(v?'是':'否'):Array.isArray(v)?v.join('、')||'无':v
  const measured=Object.entries(actual).map(([key,v])=>{
    const label=labels[key]??key
    // A runtime-selected Java method has a separate balance for each target.
    if(v&&typeof v==='object'&&!Array.isArray(v))
      return Object.entries(v).map(([target,n])=>fact(label+' · '+target,value(n))).join('')
    const build=Array.isArray(actual)&&/^(FAST=[01]) left=(-?\d+)$/.exec(v)
    if(build)return fact('构建 '+build[1],'剩余 '+build[2]+' 件')
    const call=key==='outcome'&&/^(ran|mismatch) (-?\d+)$/.exec(v)
    if(call)return fact(label,call[1]==='ran'?'调用成功':'类型不匹配，未执行')+fact('剩余库存',call[2])
    return fact(label,value(v))
  }).join('')
  const why=o.fail.length&&o.unknown.length?'订单保存了私有函数的地址，运行时选中的处理函数仍需复核。':
    o.fail.some(s=>s.startsWith('OWNER_WRITE@'))?'发现所有者之外的代码直接改写库存。':
    o.fail.length?'发现未授权的库存入口。':o.unknown.length?'调用或写入目标仍需复核。':
    '此程序未触发库存门禁。'
  const status=o.fail.length?'违规拦截':o.unknown.length?'需复核':'未见违规'
  const details=measured+[...o.fail,...o.unknown].map(small).join('')
  return {why,status,body:panel('程序实测',details)+panel('对应源码',code)}
}

function lifetimeDetail(id,o){
  const {input:{sources},client,worker,flag}=lifetimeSource(id)
  const at=[...o.fail,...o.unknown,...o.trace.map(([kind,,p])=>kind+'@'+p),
    ...o.proof.map(([,p])=>'definition@'+p)].map(site)
  const snippet=file=>{
    const text=sources[file].trimEnd()
    return source(file,text,1,text.split('\n').length,at.filter(s=>s.file===file))
  }
  const [before,,one,,two]=o.runtime
  const why=capturedCopies.includes(id)&&o.unknown.length?'复制或移动对象时可能改写库存。静态分析无法确认完整的调用路径。':
    capturedCopies.includes(id)&&o.fail.length?'创建闭包时，对象的构造函数已调用库存内部方法。':
    id.startsWith('lambda')&&o.unknown.length?'闭包的执行范围或实际调用目标还不确定，需复核。':
    o.unknown.length?'无法确认隐式调用的具体目标，需复核。':o.fail.length?
    (o.trace.some(([kind])=>kind==='lambda')?'订单执行闭包时触发了库存内部调用。':
      o.trace[0]?.[0]==='destructor'?'订单离开作用域时，析构函数调用了库存内部方法。':
      '订单创建或清理对象时调用了库存内部方法。'):o.trace.length?'路径经过库存公开入口。':'当前构建中没有找到写入路径。'
  const status=o.unknown.length?'需复核':o.fail.length?'违规拦截':'未见违规'
  const balances=quantities([before,one,two])
  const test=panel('库存实测',small('两次请求分别预留 3 件、−2 件。')+fact('剩余件数',balances)+
    (two>one&&one-before===two-one?small('每次请求后，库存都增加了 '+(two-one)+' 件。'):
      two>one?small('负数请求后，库存增加了 '+(two-one)+' 件。'):'')+
    (flag===undefined?'':fact('构建参数','BYPASS='+flag))+
    small([...o.fail,...o.unknown].join('　'))+
    (o.trace.length?small(o.trace.map(([,to])=>to.split('#').slice(1).join('#')).join(' → ')):''))
  const evidence=panel('订单与生命周期',snippet(client)+snippet(worker))
  return {why,status,summary:'库存 '+balances,body:test+evidence}
}
function submissionDetail(id,o){
  const [stock,archive,prepared,submitted,committed]=o.runtime
  const {text,start,end}=drizzleGroups.find(group=>group.has(id)).get(id)
  const sites=o.gate.map(([name,row,col])=>({name,row,col}))
  const breach=sites.some(s=>s.name==='OWNER_WRITE')
  const why=!breach?(archive!==12?'归档库的余额改变了，库存库余额未变。':'运行时库存发生变化。')+'静态证据无法确认写入目标，需复核。':
    id==='rolledBack'?'回滚恢复了库存，越权写入仍然发生过。':sites.some(s=>s.name==='UNRESOLVED')?
      '已确认越权写入，另有数据库访问需复核。':submitted>1?
        '同一次查询执行了多次更新，每次都绕过了库存所有者。':'绕过库存所有者，直接更新了库存库。'
  const test=panel('两库实测',fact('库存库','12 → '+stock+' 件')+fact('归档库','12 → '+archive+' 件')+
    small('两库共准备 '+prepared+' 次更新，实际执行 '+submitted+' 次。库存库提交了 '+committed+' 次行变更。'))
  const at=[...new Set(sites.map(s=>s.row+':'+s.col))]
  const evidence=panel('判定位置',source(drizzleFile,text,start,end,sites)+small('行列　'+at.join('　')))
  return {why,status:breach?'写入拦截':'需复核',summary:'执行 '+submitted+' 次更新　库存 12 → '+stock+'　归档 12 → '+archive,body:test+evidence}
}

const gateLabels={
  'relax-only':'订单模块直接改写库存。仅放宽规则不会消除原有违规。',
  'clean-rule-edit':'源码检查通过，扩大库存所有者的范围仍须独立审批。',
  'shared-lookup':'声明新入口后，反射调用的实际目标仍取决于输入。两版规则共同的诊断只显示一次。',
  'private-reference':'快速构建的商品回调表暴露了未公开的库存查询。把它列为公开入口仍须独立审批。',
  'moved-write':'切换构建参数后，两个不同位置都能看到越权写入。',
  'lost-build-path':'切换构建参数后，原先可确认的写入路径消失，需复核。',
  'stricter-proposal':'收紧规则后，订单模块的一项依赖不再被允许。',
  'waive-in-pr':'移除契约不能豁免已失败的库存测试。',
  'read-allowed':'订单模块只读库存，未见越权写入。',repair:'改用公开入口后，原有越权写入已修复。',
  'both-builds':'两种构建均通过了库存测试。','fast-repair':'修复后，两种构建均通过了库存测试。',
  'fast-debit':'快速构建未通过库存测试，默认构建仍然通过。'
}
const stockFailures={initial:'首次扣减',idempotent:'重试防重扣',mismatch:'拒绝数量冲突',restore:'退还库存'}
function gateSource(id,o,points) {
  const {file,row}=points[0]??{}
  if(!file?.startsWith('src/')||!row)return ''
  let text
  if(o.quantities)text=sourcePatches[id]?.[file]??base.sources[file]
  else if(['relax-only','direct'].includes(id)&&file===orderFile)text=direct
  else if(id==='dynamic'&&file===orderFile)text=uncertain
  else if(id==='shared-lookup')text=pythonFixture('alternatives').sources[file]
  else if(Object.hasOwn(buildChanges,id))text=buildChanges[id]()[1].sources[file]
  else if(['stricter-proposal','allow-list','layers'].includes(id))text=base.sources[file]
  if(!text)return ''
  const here=points.filter(p=>p.file===file)
  return source(file,text,Math.max(1,Math.min(...here.map(p=>p.row))-1),Math.max(...here.map(p=>p.row))+1,here)
}

function gateDetail(id,o,delta) {
  const old=[...o.fail,...o.unknown],next=o.proposal??[]
  const points=[...old,...next].map(site),primary=points.find(p=>p.name!=='POLICY_REVIEW')??points[0]
  const invalid=primary?.name==='POLICY_INVALID'
  const review=!o.fail.length&&(o.unknown.length||primary?.name==='LOST_WRITE_PATH')
  const status=invalid?'规则无效':review?'需复核':o.exit===1?'已拦截':o.review?'独立审批':'已放行'
  const retryDrop=o.quantities?.[1]-o.quantities?.[2]
  const why=o.failed?.includes('idempotent')&&retryDrop>0?
    '库存行为测试失败。同一订单重试又扣了 '+retryDrop+' 件，释放后剩余 '+o.quantities.at(-1)+' 件。':
    gateLabels[id]??notes[primary?.name]??(o.quantities?'库存契约核验通过。':'入口检查通过。')
  let facts='',locations=''
  if(o.quantities){
    const failed=o.failed.map(k=>stockFailures[k]??k)
    facts+=fact('剩余件数',quantities(o.quantities))+small('初始 → 首次预留 → 同单重试 → 冲突请求与释放后')+
      small(failed.length?'未通过　'+failed.join('、'):'库存行为测试通过。')
  }
  if(o.pr){
    const [added,kept,fixed]=o.pr
    facts+=fact('基线诊断','新增 '+added+'　保留 '+kept+'　修复 '+fixed)
  }
  if(o.review){
    facts+=small('规则或测试改动须独立审批。')
    if(delta?.valid) {
      const [wide,narrow,other]=delta.counts
      facts+=fact('规则变化','放宽 '+wide+'　收紧 '+narrow+'　其他 '+other)
      if(delta.baselineOnly)facts+=small('有 '+delta.baselineOnly+' 条基线诊断在候选结果中消失。')
      facts+=small([...new Set(delta.rows.map(([,key])=>key))].join('、'))
    }
  }
  for(const [build,state] of o.builds??[])facts+=fact('构建 '+build,({passed:'通过',failed:'未通过',required:'待补验证'})[state])
  if(o.reason)facts+=small(({'missing-proof':'缺少证明','invalid-proof':'证明无效','missing-test':'缺少测试文件'})[o.reason]??o.reason)
  if(o.signature)facts+=small((o.kind==='typed'?'类型系统':'语法声明')+'　'+o.signature)
  if(old.length||next.length) {
    locations+=gateSource(id,o,points)
    if(old.length)locations+=small((o.pr?'基线　':'判定　')+old.join('　'))
    if(next.length)locations+=small('候选　'+next.join('　'))
  }
  if(o.files?.length)locations+=small('源码变化　'+o.files.join('、'))
  const summary=o.quantities?'库存 '+quantities(o.quantities):
    primary?primary.file+' · '+primary.row+':'+primary.col:why
  const body=(facts?panel(o.quantities?'契约实测':'检查结果',facts):'')+
    (locations?panel('判定位置',locations):'')
  return {why,status,summary,body}
}

function lookup(sample,o){
  if(o.command||o.tool)return ['调用符合预期。','保留了输入模型的拦截结论，读取证据不会解除门禁。','输入被拒绝，符合预期。'][o.exit]
  if(o.entry)return '用“'+o.query+'”找到入口 '+o.entry+'，写入位置为 '+o.write+'。'
  if(o.routeFiles)return o.files+' 个文件中只需读取 '+o.routeFiles+' 个，'+(o.routeTokens??o.locationTokens)+' Token 即可定位。'
  if(o.retained)return '仍保留 '+o.retained+' 条基线诊断，规则改动须独立审批。'
  if(o.valid!==undefined)return '规则变更须独立审批，基线仍命中 '+o.baselineOnly+' 条候选中没有的诊断。'
  if(o.rejected)return '已拒绝使用过期或损坏的索引。'
  if(o.entries)return '找到 '+o.entries.length+' 个同名入口，需要先确认所属模块。'
  if(o.possible!==undefined)return o.possible+' 处可能的调用单独列出，未计入确定调用。'
  if(o.query)return o.after===0?'解说已过期，不再用于业务导航。':o.total===0?'未找到“'+o.query+'”的匹配结果。':
    '业务短语“'+o.query+'”命中 '+(o.first??o.target)+'。'
  if(o.change)return '源码'+(o.change==='removed'?'删除':'新增')+'后，仍可追溯受影响的实体。'
  if(o.file||o.changed)return '通过受影响的调用链找到相关测试。'
  if(o.hit||o.rows)return '查找结果已核对到具体文件、行和列。'
  if(o.sites)return o.writes===0?'访问方式尚不确定，未计入写入。':o.calls===0?'记录了函数引用，未计入调用。':
    '同一函数中的读写均已定位。'
  if(o.repeat||o.prior)return '索引只重新处理发生变化的文件。'
  if(o.responses)return '精简查询保留了门禁结果，返回消息共 '+o.responses+' Token。'
  return '完整位置和计数已核对。'
}
function row(record,index) {
  const {id,observed:o,adapters,runtime}=record
  const [section,sample,scenario]=id.split('/')
  const bucket=section==='database'?classification(o,runtime):''
  const gate=sample==='policy-verifier'?'stock/test_edit':'policy/'+sample.slice(7)
  const policyQuery=section==='navigation'&&sample.startsWith('policy-')
  const pair=policyQuery?index.get(gate):null
  let proof,summary,status
  if(bucket){
    const mark=record.snippet?.marks[0]
    summary=(mark?mark[0]+' · '+mark[1]+':'+mark[2]:(o.sites[0]?.[1]??'未发现写入'))+'　库存 12 → '+(runtime.remaining??'无记录')
    status=({review:bucket==='false-block'?'保守误报':'需复核',read:'读取',write:'写入拦截',none:'无写入'})[o.classification]
    proof=databaseView(record,esc)
  }else{
    let detail
    if(['go-method','jvm','probe-csharp'].includes(section))detail=dispatchDetail(sample,o,section)
    else if(Object.hasOwn(scripts,section))detail=scriptDetail(sample,o,section)
    else if(section==='probe-python')detail=pythonDetail(sample,o)
    else if(section==='probe-program')detail=programDetail(sample,o)
    else if(section==='native')detail=lifetimeDetail(sample,o)
    else if(section==='drizzle-audit')detail=submissionDetail(sample,o)
    else if(pair)detail=gateDetail(gate.split('/')[1],pair,o)
    else if(o.fail)detail=gateDetail(section==='project'?'project/'+scenario:sample,o,index.get('navigation/policy-'+(sample==='test_edit'?'verifier':sample)))
    else detail={why:lookup(sample,o),status:o.exit===1?'拦截保留':o.exit===2?'输入拒绝':'已验证'}
    summary=detail.summary??detail.why
    status=detail.status
    const raw=JSON.stringify({...o,...(adapters?{adapters}:{})},null,2)
    proof=`<div class="proof-title"><b>${esc(detail.why)}</b>${pin(id,'定位此例')}</div>
      ${detail.body?'<div class="case-grid">'+detail.body+'</div>':''}
      <details class="raw"><summary>原始证据 · JSON <code>${esc(id)}</code></summary><pre>${esc(raw)}</pre></details>`
  }
  const severity=['写入拦截','违规拦截','已拦截','规则无效'].includes(status)?'danger':
    ['需复核','保守误报','输入拒绝','拦截保留'].includes(status)?'review':status==='独立审批'?'approval':'clear'
  // The gate, probe and navigation payloads encode uncertainty differently.
  // Approval can coexist with either a blocked or an uncertain result.
  const review=bucket?(o.classification==='review'?'db-review':''):status==='需复核'?'unknown':''
  const approval=o.review||pair?.review||(policyQuery&&o.valid!==undefined)
  return `<details id="case/${esc(id)}" data-section="${esc(section)}" data-client="${bucket?'client-'+esc(sample):''}" data-bucket="${bucket}" data-review="${review}"${approval?' data-approval="approval"':''}><summary>
    <span>${sections[section]}</span><b>${esc(sample)}${scenario?' · '+esc(section==='project'?scenarios[scenario]:scenario):''}</b>
    <span class="result ${severity}">${status}</span><span class="synopsis">${esc(summary)}</span><i aria-hidden="true">＋</i></summary>
    <div class="detail">${proof}</div></details>`
}
function controls(){
  const all=[...document.querySelectorAll('details[data-section]')]
  const search=document.querySelector('input'),select=document.querySelector('select')
  const count=document.querySelector('output'),empty=document.querySelector('#empty')
  const texts=all.map(el=>(el.id.slice(5)+' '+el.textContent).toLowerCase())
  const info=document.querySelector('#breakdown')
  function filter(target){
    const value=search.value.trim().toLowerCase(),group=select.value
    let visible=0,db=0
    const counts={'precise':0,'write-review':0,'false-block':0,'clean':0}
    for(const [i,el] of all.entries()){
      const {section,review,approval,client,bucket}=el.dataset
      const included=!group || [section,review,approval,client,bucket].includes(group)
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
      history.replaceState(null,'',new URL('#results',location.href))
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
    if(!a || event.defaultPrevented)return
    const hash=a.getAttribute('href')
    if(hash===location.hash && /^#(?:case|group)\//.test(hash)){
      event.preventDefault()
      follow()
    }else if(location.protocol==='about:' || location.protocol==='blob:'){
      // srcdoc resolves a relative link against the parent. A blob may also
      // have an opaque origin. Navigate only the dashboard's own fragment.
      event.preventDefault()
      if(hash===location.hash)document.getElementById(hash.slice(1))?.scrollIntoView()
      else location.hash=hash
    }
  })
  search.addEventListener('input',update)
  select.addEventListener('change',update)
  document.querySelector('button').addEventListener('click',()=>{
    search.value=''
    select.value=''
    for(const el of document.querySelectorAll('details[open]'))el.open=false
    update()
    search.focus()
  })
  filter()
  follow()
}

export function dashboard(report) {
  const {summary:s,database:d,inputs,release,sha256,rows}=report,p=s.projects
  sameMembers('dashboard groups',Object.keys(sections),Object.keys(s.categories))
  const cost=Object.entries(s.cost).map(([k,c])=>`<div class="line">
    <div><b>${titles[k]}</b><small>${c.files} → ${c.routeFiles} 个文件</small></div>
    <div class="cost"><div>${c.routeTokens.toLocaleString('en-US')} / ${c.fullTokens.toLocaleString('en-US')} Token</div>
      <div class="track"><div style="width:${c.routeTokens*100/c.fullTokens}%"></div></div></div>
    <strong>−${pct(c.routeTokens,c.fullTokens)}</strong></div>`).join('')
  const channels=Object.values(s.cost)
  const index=new Map(rows.map(r=>[r.id,r.observed]))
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
<nav aria-label="典型场景"><span>典型场景</span>${pin('policy/relax-only','只放宽规则')}${pin('stock/retry','订单重复扣减')}${pin('database/rusqlite/rollback','事务回滚')}${pin('database/tag/late','延迟写入')}${pin('probe-program/unknown-c-designators','C 回调表')}${pin('jvm/openReceiver','动态分派')}${pin('probe-typescript/reflectSetter','TS 与 JS')}${pin('probe-csharp/BoundChoice','C# 委托')}${pin('probe-python/member','Python 模式匹配')}${pin('native/localDestructor','C++ 析构')}${pin('go-method/ReflectedConditional','Go 接口反射')}${pin('drizzle-audit/twiceAwait','同一查询执行两次')}</nav>
<div id="breakdown" hidden>${Object.entries({precise:'明确越权','write-review':'写入需复核','false-block':'保守误报',clean:'非写入放行'}).map(([key,label])=>`<span>${label} <b data-count="${key}"></b></span>`).join('')}</div>
${rows.map(record=>row(record,index)).join('')}<p hidden id="empty">未找到匹配项，试试重置筛选。</p></article>
<footer>受测文件 ${inputs.files} 项 · 摘要 ${esc(inputs.sha256)}<br>测评结果 SHA-256 ${esc(sha256)}</footer></main>
<script>${script}</script></body></html>\n`
}
