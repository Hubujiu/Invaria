'use strict'
const { model: m, landscape, portrait, icons, status } = data
const narrow = matchMedia('(max-width:640px)')
let layout = narrow.matches ? portrait : landscape
listen(narrow,'change', () => {
  const next=narrow.matches ? portrait : landscape
  if(next && next===layout)return
  layout=next
  const area=$('.canvas')
  if(!area)return
  const expanded=area.classList.contains('expanded')
  area.outerHTML=canvas()
  if(expanded)action($('[data-act=full]'))
  resize()
})
const { modules, entities, edges, diagnostics, facts, pr } = m
const esc = x => String(x).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c])
const icon = (key, size = 17) => `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">${Object.hasOwn(icons,key) ? icons[key] : icons.box}</svg>`
const byModule=new Map(modules.map(x=>[x.id,x]))
const moduleIds=new Map(modules.map((x,i)=>[x.id,i]))
const byFile=new Map(modules.flatMap(x=>x.files.map(f=>[f,x])))
const bySymbol=new Map(facts.symbols.map(x=>[x.id,x]))
const mod = id => byModule.get(id)
const title = id => esc(mod(id)?.title || id)
const sym = id => bySymbol.get(id)
const fileOf = file => byFile.get(file)
// Surface the contracts observed at the selected module, including readers
// and upstream clients. All membership comes from the verified model.
const usedBy=new Map(modules.map(n=>[n.id,new Set()]))
for(const row of [...facts.calls,...facts.accesses,...(facts.references||[])])
  usedBy.get(fileOf(row.file)?.id)?.add(row.to??row.binding)
function relatedRules(){
  const used=usedBy.get(selection)
  return entities.filter(e=>e.owner===selection || e.store===selection ||
    used.has(e.binding) || e.targets.some(t=>used.has(t)))
}
const uid = id => moduleIds.get(id)
const owner = id => entities.find(x => x.owner === id)
const label = s => s?.doc?.split(/[。，.]/)[0] || s?.name || ''
const breach = e => e.evidence.some(a => a.breach || a.kind === 'unknown')
const short = id => esc(id.slice(0, 8))
const tools = { store:'store', orders:'receipt-text', catalog:'shopping-bag', payments:'credit-card' }
const glyph = id => owner(id) ? 'boxes' : entities.some(e => e.store === id) ? 'database' : Object.hasOwn(tools,id) ? tools[id] : 'box'
const button = (action, glyph, text) => `<button data-act="${action}" class="square" title="${text}" aria-label="${text}">${icon(glyph)}</button>`
const modes = { pass:['通过','shield-check'], blocked:['已拦截','shield-x'], review:['待审批','clock'] }
const $ = query => document.querySelector(query)
const app = $('#app')
let selection = entities[0].owner
let ruleIndex = 0, entryIndex = 0
let panel = mode || (pr || diagnostics.length ? 'review' : 'module')
let zoom = 1
const files = Object.keys(m.sources)
const fileIds=new Map(files.map((f,i)=>[f,i]))
const fileNum = path => fileIds.get(path) ?? -1
const isReview = () => panel === 'review'
const issuesById = new Map(diagnostics.map((d,i)=>[d.id,i]))
const allIssues = [...diagnostics,...(pr?.policy.candidate??[]).filter(d=>!issuesById.has(d.id)).map(d=>({...d,proposed:true}))]
let activeIssue=issue??(m.variant?allIssues.findIndex(d=>d.variant===m.variant || d.proposed):0)
const retained = new Set(pr?.retained.map(x=>x.id))
const affectedFiles = new Set(diagnostics.filter(d=>!d.variant || d.variant===m.variant).map(d=>d.file))
const proofType={dispatch:'分派',reflection:'反射',computed:'常量键',macro:'宏展开',framework:'框架',callback:'调用目标待确认'}
const unboundClient=proof=>proof?.kind==='framework' && proof.detail.startsWith('Unbound ')
const why=proof=>unboundClient(proof)?'外部客户端 · '+proof.detail.slice('Unbound '.length):
  (proofType[proof.kind]||'依据')+' · '+proof.detail+(proof.occurrence?' #'+proof.occurrence:'')
function diagnosticText(d){
  if(d.rule==='UNRESOLVED' && unboundClient(d.proof))
    return '这处调用提到了已声明的数据表。请核实实际接入的客户端和执行条件。地图尚未把它计为写入。'
  return d.message
}
const via = site => (site.via ? ' · ' + site.via.abi + ' ABI ' + site.via.signature :
  site.database ? ' · SQLite · '+site.database : '')+(site.proof?' · '+why(site.proof):'')
function proofLinks(proof) {
  if(!proof)return ''
  function link(site,label) {
    if(!site || fileNum(site.file)<0)return ''
    return `<button class="proof-link" data-act="source:${fileNum(site.file)}:${site.line}:${site.column}">${icon('file-code',14)}${esc(label)} · ${esc(site.file)}:${site.line}:${site.column} ${icon('arrow-up-right',13)}</button>`
  }
  const options=proof.candidates
  const origin=proof.kind==='macro'?'宏定义':proof.kind==='callback'?'声明':
    unboundClient(proof)?'数据表声明':options?'选择条件':'定义'
  return link(proof.origin,origin)+link(proof.spelling,proof.kind==='framework'?'参数来源':'原始标识符')+
    link(proof.contract,options?'调用声明':'回调声明')+
    (options?`<p>实际目标取决于运行时输入。以下 ${options.length} 个候选未计入调用图。</p>`+
      options.map(c=>link(c,'候选 · '+(c.surface==='private'?'未公开 · ':c.surface==='entry'?'公开入口 · ':'')+c.name)).join(''):'')
}
function buildBar() {
  if(!m.checks && !facts.skipped?.length)return ''
  return `<div class="builds">${m.checks?`<label>${icon('layers',16)} 构建配置 <select aria-label="构建配置">${m.checks.map(c=>
    `<option value="${esc(c.id)}" ${m.variant===c.id?'selected':''}>${esc(c.id)} · ${c.findings} 项</option>`).join('')}</select></label><span>门禁涵盖全部 ${m.checks.length} 组配置</span>`:''}
    ${facts.skipped?.length?`<button class="inline" data-act="skipped">条件编译跳过 ${facts.skipped.length} 个区间 ${icon('chevron-right',15)}</button>`:''}</div>`
}
const access = (a, name) => {
  if (a.kind === 'dependency') return a.from+' → '+a.to+' · '+a.via
  const prefix = { write:'写入', read:'读取', unknown:'待判定' }[a.kind] || '引用'
  if (a.kind === 'import') return prefix + ' ' + a.names.join(', ')
  if (a.kind === 'reference') return (a.context==='callback'?'间接引用 ':'回调表 ')+a.container+' → '+sym(a.to)?.name
  return prefix + ' ' + name + (/^[a-z_]\w*$/i.test(a.method) ? '.' : ' ') + a.method + via(a)
}

function header() {
  const rev = pr ? short(pr.base) + ' → ' + short(pr.head) : short(m.revision || m.digest)
  const mode = modes[status]
  return `<header><div class="bar">
    <div class="brand"><svg width="32" height="32" viewBox="0 0 32 32" fill="none"><path d="M3 9 16 2 29 9 16 16Z" fill="#4656f0"/><path d="M3 15l4-2.2L16 18l9-5.2 4 2.2-13 7.5Z" fill="#757ff8"/><path d="M3 22l4-2.3 9 5 9-5 4 2.3-13 7.6Z" fill="#303ecc"/></svg>Invaria</div>
    <div class="sep"></div><span class="product">架构地图</span>
    <nav><button class="${!isReview() ? 'active':''}" data-act="home">${icon('network')} 系统全景</button>
    ${pr || diagnostics.length ? `<button class="${isReview() ? 'active':''}" data-act="review">${icon('git-pull-request')} ${pr ? 'PR 对照':'检查结果'} ${allIssues.length ? '<i>'+allIssues.length+'</i>' : ''}</button>` : ''}</nav>
    <div class="end"><span class="version">${icon(pr ? 'git-compare-arrows':'git-commit-horizontal')} ${rev}</span>
    <span class="status ${status}">${icon(mode[1])} 门禁${mode[0]}</span></div>
    </div></header>`
}

function styleOf(e) {
  if (breach(e)) return 'danger'
  if (e.evidence.every(x => x.kind === 'read')) return 'read'
  if (e.evidence.some(x => x.kind === 'write') || owner(e.to)) return 'write'
  return 'call'
}
function edgeName(e) {
  if (breach(e)) return e.evidence.some(a => a.kind === 'unknown') ? '待判定' : '违规'
  if (e.evidence.some(a => a.kind === 'write')) return '写入'
  if (styleOf(e) === 'read') return attention.has(e.from) ? '已知读取' : '只读'
  const targets = new Set(e.evidence.filter(a => a.kind === 'call').map(a=>a.to))
  const preferred = owner(e.to)?.targets.filter(t=>targets.has(t)) || []
  const actions = [...new Set([...preferred,...targets])].map(t=>label(sym(t))).filter(Boolean)
  const text = actions.find(x => x.length <= 5) || '调用'
  return actions.length>99 ? '调用 '+actions.length+' 项' :
    text + (actions.length > 1 ? ' +' + (actions.length - 1) : '')
}
function edgeGraphic(e, i, pts) {
  const type = styleOf(e)
  const mid = pts[Math.floor(pts.length / 2)]
  const text = edgeName(e)
  const w = Math.min(92, 20 + text.replace(/[^\x00-\xff]/g, 'aa').length * 6.4)
  let d = 'M' + pts[0].x + ',' + pts[0].y
  for (let k = 1; k < pts.length - 1; k++) {
    const a = pts[k], b = pts[k+1]
    d += ' Q' + a.x + ',' + a.y + ' ' + (a.x + b.x)/2 + ',' + (a.y + b.y)/2
  }
  d += ' L' + pts.at(-1).x + ',' + pts.at(-1).y
  return `<g role="button" tabindex="0" data-act="edge:${i}" class="edge ${type}" aria-label="${title(e.from)} → ${title(e.to)}">
    <path class="hit" d="${d}"/><path class="wire" d="${d}" marker-end="url(#${type})"/>
    <rect x="${mid.x-w/2}" y="${mid.y-13}" width="${w}" height="26" rx="7"/>
    <text x="${mid.x}" y="${mid.y+5}" text-anchor="middle">${esc(text)}</text></g>`
}
function nodeGraphic(n, i, position) {
  const {x,y,width:w,height:h} = position
  const selected = n.id === selection && !isReview()
  const bad = attention.has(n.id)
  const label = bad ? '需处理' : owner(n.id) ? '写入所有者' : ''
  return `<g class="node ${selected?'selected':''} ${bad?'bad':''}" tabindex="0" role="button" aria-label="${title(n.id)}" data-act="module:${i}" transform="translate(${x-w/2} ${y-h/2})">
    <rect class="tile" width="${w}" height="${h}" rx="14"/>
    <g transform="translate(14 19)" class="tint t${i%6}"><rect width="34" height="34" rx="9"/>
    <g transform="translate(6 6)">${icon(glyph(n.id),22)}</g></g>
    <title>${title(n.id)} · ${esc(n.id)}</title>
    <text x="58" y="42" class="name">${esc(shortLabel(n.title||n.id,11))}</text>
    <text x="16" y="79" class="slug">${esc(shortLabel(n.id,12))}</text>
    <text x="151" y="79" text-anchor="end" class="qty">${n.files.length} 文件</text>
    ${label ? `<g class="badge" transform="translate(77 -13)"><rect width="82" height="25" rx="7"/><text x="41" y="17" text-anchor="middle">${label}</text></g>` : ''}
    </g>`
}
function canvas() {
  const view=layout || neighborhood()
  const {width:w,height:h} = view.size
  return `<section class="canvas card ${layout?'':'local'}">
  <div class="top"><h2>${icon('workflow',19)} ${layout?'模块关系':'上下游关系'}</h2>
    <div class="controls">${button('minus','minus','缩小')}<button class="scale" data-act="fit">100%</button>${button('plus','plus','放大')}${button('full','expand','展开地图')}</div>
  </div>${view.bar||''}
  <div class="viewport" style="--ratio:${w}/${h};--ideal:${Math.ceil(h*.94)}px"><svg id="graph" viewBox="0 0 ${w} ${h}" aria-label="架构关系图"><defs>
  ${['write','read','call','danger'].map(t => `<marker class="${t}" id="${t}" markerWidth="7" markerHeight="7" refX="6.5" refY="3.5" orient="auto"><path d="M0 0 7 3.5 0 7z" fill="currentColor"/></marker>`).join('')}
  </defs>${view.graphic??(edges.map((e,i)=>edgeGraphic(e,i,layout.paths[i])).join('')+
    modules.map((n,i)=>nodeGraphic(n,i,layout.nodes[i])).join(''))}</svg></div>
  <div class="legend">${[['call','业务调用'],['write','受保护路径'],['read','读取路径'],['danger','需处理']].map(([k,v]) => (view.visible??edges).some(e => styleOf(e)===k) ? `<span class="${k}"><b></b>${v}</span>`:'').join('')}
  <small>${icon('layers',15)} 已折叠 ${m.counts.internalCalls} 个内部调用</small></div></section>`
}

function sourceBtn(site, text, caption = '') {
  if (!site || fileNum(site.file) < 0) return ''
  return `<button class="row" data-act="source:${fileNum(site.file)}:${site.line}:${site.column||1}"><span class="mini">${icon('code-xml')}</span>
  <span><strong>${esc(text)}</strong><small>${esc(caption || site.file + ':' + site.line)}</small></span>${icon('chevron-right')}</button>`
}
function modulePanel() {
  const n = mod(selection)
  const api = entities.filter(e => e.owner === n.id).flatMap(e => e.targets).map(sym).filter(Boolean)
  const inbound = edges.filter(e => e.to === n.id).flatMap(e => e.evidence.map(a => a.to)).filter(Boolean)
  const symbols = facts.symbols.filter(s => fileOf(s.file)===n)
  const useful = new Set([...inbound,...entities.map(e=>e.binding)])
  const heads = api.length ? [...new Set(api)] : symbols.filter(s => useful.has(s.id))
  const exported=new Set(Object.values(facts.exports))
  const display = heads.length ? heads : symbols.filter(s => exported.has(s.id))
  return `<aside class="card inspector${display.length+n.files.length>10?' many':''}">
    <div class="pad"><div class="identity"><div class="big t${uid(n.id)%6}">${icon(glyph(n.id),26)}</div><div><h2>${title(n.id)}</h2><code>${esc(n.id)}</code></div>
      ${owner(n.id) ? '<span class="tag">'+icon('shield-check',15)+' 所有者</span>':''}</div>
    ${n.note.state === 'current' ? `<p>${esc(n.note.text)}</p>` : `<p class="warning">${n.note.state === 'stale'?'源码或边界已变化，旧解说已隐藏，待复核。':'尚未补充业务解说。'}</p>`}
    <div class="numbers"><span>${icon('files',15)} ${n.files.length} 个文件</span><span>${icon('braces',15)} ${symbols.length} 个符号</span></div></div>
    <div class="pad"><h3>${api.length?'公开入口':'关键符号'}<em>${display.length}</em></h3>
    ${display.slice(0,50).map(s => sourceBtn(s, s.name + (s.kind === 'function' ? '()':''), s.doc?.slice(0,150) || s.file+':'+s.line)).join('')}
    ${display.length>50?'<button class="inline" data-act="search">还有 '+(display.length-50)+' 个，按名称查找</button>':''}</div>
    <div class="pad"><h3>源码文件</h3>${n.files.slice(0,50).map(file => `<button class="file" data-act="source:${fileNum(file)}:1">${icon('file-code',16)}${esc(file)}${icon('arrow-up-right',15)}</button>`).join('')}
    ${n.files.length>50?'<button class="inline" data-act="search">还有 '+(n.files.length-50)+' 个，按路径查找</button>':''}</div>
    </aside>`
}

function diff(patch, focus) {
  if (!patch) return ''
  const heading=`<div class="filename">${icon('file-diff',16)}${esc(patch.file)}</div>`
  if(patch.omitted) return `<div class="diff">${heading}<div class="pad">
    <p class="warning">差异过大，已省略逐行对照。门禁检查使用了完整源码。</p>
    <small>变更前后摘要　${short(patch.beforeHash)} → ${short(patch.afterHash)}</small>
    </div></div>`
  if(!patch.hunks.length) return `<div class="diff">${heading}<p class="pad">文件已变更，没有文本行差异。</p></div>`
  const html = patch.hunks.map(h => {
    let a = h.oldStart, b = h.newStart
    return h.lines.map(raw => {
      if(raw.startsWith('\\')) return '<div class="skip">文件末尾没有换行</div>'
      const sign = raw[0], old = sign==='+' ? '' : a++, now = sign==='-' ? '' : b++
      const cls = sign==='+' ? 'add' : sign==='-' ? 'del' : ''
      const hit = now === focus
      return `<div class="line ${cls} ${hit?'hitline':''}"><i>${old}</i><i>${now}</i><b>${sign==='-'?'−':esc(sign)}</b><span>${esc(raw.slice(1))}</span></div>`
    }).join('')
  }).join('<div class="skip">···</div>')
  return `<div class="diff">${heading}<div class="lines">${html}</div></div>`
}
function policyChanges(change) {
  if(!change?.changed)return ''
  const sections=[]
  if(change.proposedHash!==change.baseHash) sections.push(diff({...change,file:'invaria.json'}))
  if(change.analysis)sections.push(diff(change.analysis))
  for(const item of change.tests??[])sections.push(diff(item))
  return `<div class="pad"><h3>${icon('lock')} 规则变更须单独审批</h3>
    <p>当前门禁沿用基线规则。候选规则${change.error?'无效，'+esc(change.error):'下有 '+change.candidate.length+' 条诊断'}。</p>
    ${policyEffects(change.effects)}
    <details ${allIssues.length?'':'open'}><summary>查看规则差异</summary>${sections.join('')}</details></div>`
}
function reviewPanel() {
  const d = allIssues[activeIssue]
  const contracts=d?.proposed ? d.variant && d.variant!=='default' ?
    pr.policy.contractVariants?.find(v=>v.variant===d.variant)?.contracts : pr.policy.contracts : m.contracts
  const patch = pr?.patches.find(p => p.file === d?.file) || ((!d || d.contract) && pr?.patches[0])
  const entity = entities.find(e => e.id === d?.entity)
  const reason = d?.rule === 'OWNER_WRITE' && entity && !d.proposed
    ? `${fileOf(d.file)?title(fileOf(d.file).id):'未归属模块的代码'}直接修改了 ${esc(d.entity)}，绕过了${title(entity.owner)}的公开入口。` : esc(d?diagnosticText(d):'')
  const headline={OWNER_WRITE:'越权写入',PRIVATE_ENTRY:'访问了非公开入口',ENTRY_SCOPE:'入口写错了实体',
    DEPENDENCY:'越过依赖边界',LAYER:'依赖方向颠倒',CYCLE:'模块相互依赖',
    SIGNATURE:'公开入口已改变',SIGNATURE_UNKNOWN:'入口签名待确认',
    TEST_REQUIRED:'业务行为待验证',TEST_FAILED:'业务测试未通过',
    LOST_WRITE_PATH:'写入路径已中断',UNOWNED:'文件尚未划分模块',
    UNRESOLVED:d?.proof?.candidates?'调用目标待确认':unboundClient(d?.proof)?'数据访问待核实':'静态证据不足'}
  return `<aside class="card inspector audit">
    ${policyChanges(pr?.policy)}
    ${d ? `<div class="pad"><div class="diagnostic"><h2>${icon('shield-alert',21)} ${headline[d.rule]||'静态证据不足'}</h2><code>${esc(d.rule)}</code></div><small class="issue-id">诊断编号 <code>${esc(d.id)}</code></small>
      <p>${d.proposed?'候选规则 · ':''}${reason}</p><button class="loc" data-act="source:${fileNum(d.file)}:${d.line}:${d.column}" ${fileNum(d.file)<0 ? 'disabled':''}>${icon('file-code',16)}${esc(d.file)}:${d.line}:${d.column} ${icon('arrow-up-right',15)}</button>
      ${d.proof?`<div class="why"><strong>${esc(why(d.proof))}</strong>${proofLinks(d.proof)}</div>`:''}</div>` :
      m.checks?'<div class="pad"><h2>此配置未发现违规</h2><p>门禁按所有配置的检查结果判断。选择下方诊断可切换到对应构建。</p></div>':
        `<div class="pad"><h2>基线检查通过</h2><p>未发现违反当前规则的源码。</p></div>`}
    ${d?.contract?contractCard(contracts?.find(c=>c.id===d.contract)):''}
    ${d?.dependency?dependencyCard(d.dependency):''}
    ${diff(patch,d?.file===patch?.file?d?.line:undefined)}
    ${d?.trace?.length?`<div class="pad"><h3>违规路径 <em>${d.trace.length} 步</em></h3>${steps(d.trace,'violation')}</div>`:''}
    ${entity ? `<div class="pad"><h3>${d.proposed?'基线':''}允许的入口</h3>${entity.targets.map((t,i)=>{
      const s=sym(t)
      if(!s)return ''
      const path=entity.paths?.[i]
      return sourceBtn(s,s.name+'()',s.doc)+(path?`<button class="path" data-act="path:${entities.indexOf(entity)}:${i}">${icon('route',17)}
        查看写入路径 <span>${path.calls.length+1} 步</span> ${icon('chevron-right',15)}</button>`:'')
    }).join('')}</div>` : ''}
    ${otherPatches(patch)}
  </aside>`
}
function evidence() {
  if (isReview()) {
    return `<section class="card pad"><h3>门禁结果${pr ? `<small>新增 ${pr.added.length}　保留 ${pr.retained.length}　修复 ${pr.fixed.length}</small>` : ''}</h3>
      ${diagnosticList()}${resolvedList()}
      ${changeImpact()}
      ${pr?.policy.changed?'<p class="warning">规则变更待审批 · 以基线为准</p>':''}
      </section>`
  }
  const choices = relatedRules()
  if(!choices.length) return '<section class="card pad"><h3>写入规则</h3><p>未发现这个模块直接访问受保护实体或调用其公开入口。</p></section>'
  const e = choices[ruleIndex] || choices[0] || entities[0]
  const entry = sym(e.targets[entryIndex])
  const shortName = e.entries[entryIndex]?.split('#')[1]
  const argument = e.entries.filter(s=>s.endsWith('#'+shortName)).length===1 ? shortName : e.entries[entryIndex]
  const token=argument?.includes('$')?"'"+argument+"'":argument
  const hint = 'invaria route '+e.id+(entry?' '+token:'')+(m.sourceRoots?' --sources '+m.sourceRoots.join(','):'')+(m.variant?' --variant '+m.variant:'')
  return `<section class="card rule pad"><div class="rulehead"><span class="mini">${icon('shield-check',20)}</span>
    <h3>写入规则</h3>${choices.length > 1 ? `<select aria-label="选择实体">${choices.map((x,i)=>`<option value="${i}" ${x===e?'selected':''}>${esc(x.id)}</option>`).join('')}</select>` : `<code>${esc(e.id)}</code>`}
    ${sourceBtn(sym(e.binding),'查看声明','')}</div>
    <p>只有<button class="inline" data-act="module:${uid(e.owner)}">${title(e.owner)}</button>可以写入 <code>${esc(e.id)}</code>。其他模块需调用 ${e.entries.map((k,i)=>`<button class="entry" aria-pressed="${i===entryIndex}" data-act="entry:${i}">${esc(k.split('#')[1])}()</button>`).join(' 或 ')}。</p>
    ${e.paths?.[entryIndex]?`<button class="path" data-act="path:${entities.indexOf(e)}:${entryIndex}">${icon('route',17)}
      查看写入路径 <span>${e.paths[entryIndex].calls.length+1} 步</span> ${icon('chevron-right',15)}</button>`:'<p class="warning">未确认此入口的完整写入路径，请复核。</p>'}
    ${(m.contracts??[]).filter(c=>c.entity===e.id && c.target===entry?.id).map(contractCard).join('')}
    <div class="terminal">${icon('terminal')}<code>${esc(hint)}</code>${button('copy','copy','复制导航命令')}</div></section>`
}
function openEdge(index) {
  const e = edges[index]
  if (breach(e)) {
    const found = e.evidence.map(a=>issuesById.get(a.diagnostic)).find(Number.isInteger) ??
      allIssues.findIndex(d => (!d.variant||d.variant===m.variant) && e.evidence.some(a => a.file === d.file && a.line === d.line && a.column===d.column))
    if (found !== -1) {
      ruleFilter='';patchPage=0;activeIssue = found; panel = 'review'; draw()
      $('.inspector').scrollIntoView({block:window.innerWidth<=960?'start':'nearest'})
      return
    }
  }
  modal(`<div class="top">${back()}<h2>${title(e.from)} ${icon('arrow-right')} ${title(e.to)}</h2>${button('close','x','关闭')}</div><div class="pad sites"></div>`)
  siteList('调用点与源码证据',e.evidence,40,a=>sourceBtn(a,
    a.kind==='call' ? (sym(a.from)?.name||'模块初始化') + ' → ' + sym(a.to)?.name + '()' + via(a) : access(a,a.entity)))
}
function resize() {
  $('#graph').style.width = zoom*100+'%'
  $('#graph').style.height = zoom*100+'%'
  $('.scale').textContent = Math.round(zoom*100)+'%'
}
function draw() {
  const stale = modules.filter(n=>n.note.state==='stale').length
  app.innerHTML = header() + `<div class="page">
  <div class="heading"><div><h1>${isReview() ? pr?'PR 变更审查':'架构检查':'系统全景'}</h1>
    <div class="meta">${isReview() && pr ? `${pr.patches.length} 个源码文件变更 <b>·</b> ${pr.policy.changed?'规则待审批':'规则未变'}` :
      `${modules.length} 个模块 <b>·</b> ${edges.length} 条跨模块关系 <b>·</b> ${files.length} 个源码文件`}</div></div>
    ${stale?`<button class="stale" data-act="stale">${icon('clock-alert')}${stale} 份解说待复核</button>` : ''}
    <button class="search" data-act="search">${icon('search')} 查找模块或符号 <kbd>/</kbd></button></div>
  ${buildBar()}<div class="grid ${isReview()?'compare':''}"><div class="left">${canvas()}${evidence()}</div>
    ${isReview()?reviewPanel():modulePanel()}</div></div><dialog></dialog>`
  resize()
}
function action(el) {
  const [cmd,a,b,c] = el.dataset.act.split(':')
  if (['patchPage','fixedPage','issuePage','policyPage'].includes(cmd)) { reviewPage(cmd,+a); return }
  if (cmd==='modules' || cmd==='listPage') { directory(+a||0); return }
  if (cmd==='neighbors') { changeNeighbors(+a);return }
  if (['source','path','edge','search','back','jump','skipped'].includes(cmd)) { navigate(cmd,+a,+b,+c); return }
  if (cmd==='close') { $('dialog').close(); return }
  if (cmd==='entry') {
    entryIndex=+a
    draw()
    $('.entry[aria-pressed=true]')?.focus({preventScroll:true})
    return
  }
  if (cmd==='stale') {
    modal(`<div class="top"><h2>待复核的解说</h2>${button('close','x','关闭')}</div><div class="pad"><p>源码、关联证据或规则摘要已变化。复核业务含义后再更新 guide.json。</p>${modules.filter(n=>n.note.state==='stale').map(n=>`<button class="file" data-act="module:${uid(n.id)}">${title(n.id)} ${icon('chevron-right')}</button>`).join('')}</div>`)
    return
  }
  if (cmd==='full') {
    const full = $('.canvas').classList.toggle('expanded')
    el.innerHTML = icon(full?'shrink':'expand')
    el.title = full?'收起地图':'展开地图'
    el.setAttribute('aria-label',el.title)
    return
  }
  if (cmd==='copy') {
    const node = $('.terminal code')
    const select = () => { const range = document.createRange(); range.selectNodeContents(node); getSelection().removeAllRanges(); getSelection().addRange(range) }
    if (!navigator.clipboard) select()
    else navigator.clipboard.writeText(node.textContent).then(()=>{el.innerHTML=icon('check')}).catch(select)
    return
  }
  if (['minus','plus','fit'].includes(cmd)) {
    zoom = cmd==='fit'?1:Math.min(3,Math.max(.75,zoom + (cmd === 'plus' ? .25 : -.25)))
    resize()
    return
  }
  if (cmd==='issue') {if(changeIssue(+a))return}
  if (cmd==='module' || cmd==='home') { ruleIndex = 0; entryIndex=0 }
  if (cmd==='module') selection = modules[a].id
  if (cmd==='home') selection = entities[0].owner
  panel = ['review','issue'].includes(cmd)?'review':'module'
  draw()
  if (['module','issue'].includes(cmd)) $('.inspector').scrollIntoView({block:window.innerWidth<=960?'start':'nearest'})
}
listen(app,'change',e=>{
  if(e.target.matches('.builds select')) {
    showBuild(e.target.value,panel)
    $('.builds select')?.focus({preventScroll:true})
    return
  }
  if (e.target.matches('.filter select')) {
    ruleFilter=e.target.value
    reviewPage('issuePage',0)
    $('.filter select')?.focus({preventScroll:true})
    return
  }
  if (e.target.matches('.rule select')) {
    ruleIndex = Number(e.target.value)
    entryIndex=0
    draw()
    $('.rule select')?.focus({preventScroll:true})
  }
})
listen(app,'click',e=>{
  const el = e.target.closest('[data-act]')
  if (el) action(el)
  else if (e.target === $('dialog')) e.target.close()
})
listen(document,'keydown', e=>{
  if (e.key==='Escape' && !$('dialog').open && $('.canvas.expanded')) action($('[data-act=full]'))
  if (e.key==='/' && !$('dialog').open) { e.preventDefault(); navigate('search') }
  if (['Enter',' '].includes(e.key) && e.target.matches('g[data-act]')) { e.preventDefault(); action(e.target) }
})
