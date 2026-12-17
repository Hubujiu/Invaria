function repoInfoDialog(){
  const large=isSaleor();
  const local=large?(live?'浏览当前快照的源码，或在本机重新运行已收录的模型。不会写入 Saleor 仓库。':'内含全部文件索引、链路涉及的源码、收录的补丁与证据。离线可回放已保存的结果。'):live?'服务仅监听本机。点击运行验证，服务会在临时 Git 副本中执行该候选的 SQLite 检查。选择本地工作区时，检查的是磁盘中的示例代码。':
    '此文件自带 Git 提交、SQLite 实测报告和 TLC 输出。重新运行会在浏览器内执行相同业务函数和检查，使用内存库存，不写入仓库。';
  const data=large?`<dl class="contract"><dt>来源</dt><dd><a target="_blank" rel="noopener noreferrer" href="${S.saleor.source}/tree/${S.saleor.rev}">saleor / saleor ${icon('external-link',14)}</a></dd>
    <dt>提交</dt><dd class="mono">${S.saleor.rev}</dd><dt>分析范围</dt><dd>${format(S.saleor.files.length)} 个 Git 文件，解析 ${format(S.saleor.parsed)} 个 Python 文件，${S.saleor.errors.length} 个解析错误。</dd>
    <dt>离线范围</dt><dd>包含完整文件名、导入关系和 ${Object.keys(S.saleor.code).length} 份已载入的源码。其余文件可通过本地克隆或固定版本链接打开。</dd>
    <dt>限制</dt><dd>功能链路由人工沿源码标注，范围为已收录的业务场景。导入关系由静态分析生成，包含测试与条件导入。已执行所选用例与独立数据库实测，未运行全部 Saleor 测试。证据范围见各条记录。</dd></dl>`:
    `<dl class="contract"><dt>示例仓库</dt><dd>orbit-shop · 本地 Git</dd><dt>候选版本</dt><dd class="mono">${esc(current().branch)} · ${short(current().commit)}</dd>
    <dt>内容指纹</dt><dd class="mono">${current().fingerprint}</dd><dt>验证范围</dt><dd>6 条必需规则，2 个请求的 6 种交错，以及重试、拒绝、取消和静态边界检查。</dd>
    <dt>合并策略</dt><dd>本地预检命令会拒绝失败、缺失或修改验收标准的候选。没有连接远端，也未设置分支保护。</dd></dl>`;
  return modal(large?'快照与分析范围':'仓库与运行环境',`
    <div class="inline-notice ${live?'green':'blue'}">${icon(live?'hard-drive':'laptop',18)}<div><strong>${live?'本地服务已连接':'离线 HTML'}</strong><p>${local}</p></div></div>
    ${data}
    ${large?'':section('在项目目录运行',`<pre class="command-line">node server.mjs\nnode orbit-shop/checks/gate.mjs --base main</pre>`)}
    ${rawDetails(LICENSES,'开源许可 · Lucide、Inter、Noto Sans SC 与 Saleor')}`,btn('close','完成','button primary-button'),'medium','info');
}
function guideDialog(){
  const options=isSaleor()?[
    ['saleor-mode:overview','map','purple','项目全景','了解 Saleor 为顾客和商家提供的能力。'],
    ['saleor-mode:chains','workflow','blue','功能链路','选一件事，从第一步看到结果，再追到源码。'],
    ['saleor-mode:entities','database','teal','实体与表','从表列追到属性、父类、引用和相关功能。'],
    ['lc-stock-trace:race','activity','purple','库存分配的并发时序','从预检后缺货追到仓储服务的锁和库存字段。'],
    ['lc-topic:stock','blocks','blue','交互示例','比较六种请求顺序，逐步查看支付、收款和虚拟实体。'],
    ['saleor-mode:standards','flask-conical','blue','测试与规则','查看各步骤关联测试、复跑历史和静态检查。'],
    ['saleor-mode:reviews','git-compare','teal','变更审查','从受影响的链路定位步骤，对照输入输出与 Git 补丁。'],
    ['dialog:legend','layers','orange','读懂图例','区分结构、行为、规则与新发现的情景。'],
    ['saleor-mode:proofs','shield-check','purple','规则与证据','核对结论来自实测、模型还是源码推演。']
  ]:[
    ['go:overview','map','purple','项目全景','了解购物、库存预占与支付准入。'],
    ['go:map','blocks','purple','模块与文件','沿库存、订单和支付的关系，追到源码和规则。'],
    ['replay-demo','circle-play','red','回放并发超卖','在两条泳道里观察两笔订单为何同时成功。'],
    ['dialog:next','git-branch','teal','检查后续回归','比较代码变化、证据过期和验收标准被削弱的差别。'],
    ['coverage','scan-search','orange','检查规则盲区','追踪取消多件订单时遗漏的库存。']
  ];
  return modal('使用指南',`<div class="choice-list">${options.map(([a,i,c,t,d])=>btn(a,tile(i,c,19)+`<span class="pair"><strong>${t}</strong><small>${d}</small></span>`+icon('chevron-right',16),'choice-row')).join('')}</div>
    ${isSaleor()?'':`<details class="guide-detail"><summary>如何审查工作区？</summary><p>在项目目录运行 <code>node server.mjs</code>。修改 <code>orbit-shop/src</code> 后，从顶部的分支菜单选择“读取本地工作区”，再点“运行验证”。每次重新读取都会核对文件的内容指纹。</p></details>`}
    <div class="shortcut-hint">${kbd('Ctrl K')} 快速查找 ${kbd('Esc')} 关闭弹窗</div>`,
    btn('dialog:repoInfo','环境与数据来源','text-link')+'<span class="grow"></span>'+btn('close','完成','button ghost'),'medium','book-open');
}
function searchDialog(){
  return modal('快速查找',`<label class="search-input">${icon('search',19)}<input id="quick-search" placeholder="${isSaleor()?'输入功能、接口、实体、表名或字段':'输入模块、场景、规则或文件名'}" autocomplete="off" spellcheck="false" value="${esc(S.search)}"></label>
    <div id="search-results">${searchResults()}</div>`,
    '<div class="shortcut-hint">'+kbd('↑ ↓')+' 选择 '+kbd('Enter')+' 打开 '+kbd('Esc')+' 关闭</div>','search-dialog','search');
}
function searchResults() {
  const q=S.search.toLowerCase().trim();
  let options=[];
  if(isSaleor()) {
    options=projectChains.map(c=>['chain:'+c.id,c.icon,c.title,'功能链路 · '+c.actor+' · '+c.summary]);
    options.push(...auditCases.map(r=>['audit:'+r.id,'git-compare',r.title,'变更审查 · '+auditNumber(r)+' · '+r.summary]));
    for(const c of projectChains)for(const id of c.steps)options.push(['chain:'+c.id+':'+id,'waypoints',businessSteps[id].label,c.title+' · '+businessSteps[id].file]);
    if(q&&S.saleor.orm)options.push(...domainMatches(q));
    options.push(...saleorPath.map((p,i)=>['sstep:'+i,p.i,p.title,'支付分支 · '+p.file+' · L'+p.line]));
    options.push(...Object.keys(S.saleor.groups).map(k=>['smod:'+k,'folder',saleorLabels[k]||k,k+' · 模块']));
    options.push(...S.saleor.files.map((f,i)=>['sfile:'+i,'file-code',filename(f),f]));
  } else {
    options.push(['open-saleor','map','Saleor 项目全景','saleor / saleor · 4,743 个文件']);
    options.push(['coverage','scan-search','检验规则的盲区','ORD-02 · 取消多件订单 · 回归实验']);
    options.push(...Object.entries(scenarios).map(([k,v])=>['scenario:'+k,v.i,v.title,'业务场景 · '+v.caption]));
    options.push(...Object.entries(capabilities).map(([k,v])=>['cap:'+k,modules[v[0]].i,v[1],modules[v[0]].name+' · '+v[2]]));
    options.push(...activeRules().map(r=>['dialog:rule:'+r.id,'shield-check',r.title,r.id+' · '+r.test]));
    options.push(...Object.keys(current().sources).map(f=>['source:'+f+':1','file-code-2',filename(f),f]));
    options.push(...Object.entries(meta).filter(([k])=>k!=='work').map(([k,m])=>['rev:'+k,'git-branch',m.title,revisions[k].branch+' · '+short(revisions[k].commit)]));
  }
  if(isLensPage())options.unshift(...lcSearch());
  else if(q)options.unshift(...lcSearch());
  const hits=options.filter(([,i,t,d])=>q.split(/\s+/).every(part=>(t+' '+d).toLowerCase().includes(part)));
  if(!hits.length) return emptyPanel('file-search','没有匹配项','尝试其他关键词或文件路径。');
  return `<div class="result-hint">${q?'找到 '+format(hits.length)+' 项'+(hits.length>60?' · 显示前 60 项':''):'常用入口'}</div>`+
    hits.slice(0,60).map(([a,i,t,d],j)=>btn(a,icon(i,17)+'<span class="pair"><strong>'+esc(t)+'</strong><small>'+esc(d)+'</small></span>'+icon('corner-down-right',15),'search-hit '+(j===S.searchIndex?'selected':''))).join('');
}

