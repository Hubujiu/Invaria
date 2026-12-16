function pageHeader(title,sub,action='',extra='') {
  return `<div class="page-heading">
    <div><h1>${title}${extra}</h1><p>${sub}</p></div>
    <div class="page-actions">${action}</div>
  </div>`;
}
function emptyPanel(i,title,sub,a='',label='') {
  return `<div class="empty-panel">${tile(i)}<h3>${title}</h3><p>${esc(sub)}</p>${a?btn(a,label,'button ghost'):''}</div>`;
}
function mapPage() {
  const mod=modules[S.mapModule];
  const selectedRules=activeRules().filter(r=>r.files.some(f=>mod.files.includes(f)));
  const actions=btn('dialog:files',icon('folder-tree',16)+'全部文件','button ghost')+
    btn('open-saleor',icon('map',16)+'探索大型仓库','button primary-button');
  const moduleCards=['inventory','orders','payments'].map((id,i)=>{
    const m=modules[id];
    return `${i?'<div class="map-link"><span>'+(i===1?'预占结果':'订单状态')+'</span>'+icon('arrow-right',19)+'</div>':''}
    ${btn('map:'+id,tile(m.i,m.c,22)+`<strong>${m.name}</strong><small>${m.owns}</small><span class="map-card-meta">${m.files.length} 个文件 · ${m.items.length} 项能力</span>`,'module-card '+(S.mapModule===id?'selected':''))}`;
  }).join('');
  return `<div class="page-scroll"><div class="page-wrap">
    ${pageHeader('仓库地图','orbit-shop · 3 个业务模块 · 6 项业务能力 · '+Object.keys(current().sources).length+' 个跟踪文件',actions)}
    <section class="page-card map-graph">
      <div class="block-heading"><h3>${icon('workflow',17)}下单时的数据流向</h3><span>${icon('move-right',15)} 业务结果传递</span></div>
      <div class="map-nodes">${moduleCards}</div>
      <div class="map-caption">${icon('info',14)}此图按数据流向排列，库存的写入请求由订单服务发起。${btn('dialog:impact','查看调用关系'+icon('chevron-right',14),'text-link')}</div>
    </section>
    <div class="map-bottom">
      <div class="page-card">
        <div class="block-heading"><h3>${icon(mod.i,18)}${mod.name}</h3>${tag('数据归属 · '+mod.owns,mod.c)}</div>
        <p>${mod.detail}</p>
        <div class="cap-list">${mod.items.map(([id,t])=>btn('cap:'+id,icon('route',16)+t+'<span class="grow"></span><code>'+({balance:'available',authorize:'paymentFor'}[id]||id)+'()</code>'+icon('chevron-right',15),'simple-row')).join('')}</div>
        ${section('源码文件',mod.files.map(file=>sourceLink(pathFor(file))).join(''))}
      </div>
      <div class="page-card">
        <div class="block-heading"><h3>${icon('shield-check',17)}相关规则</h3><span>${selectedRules.length} 项</span></div>
        ${selectedRules.map(r=>btn('dialog:rule:'+r.id,checkIcon(ruleStatus(r.id))+esc(r.title)+icon('chevron-right',15),'simple-row spaced')).join('')}
        <div class="map-tip">${icon('compass',18)}<div><h4>第一次接手这个仓库？</h4><p>从一笔订单看起，再检查哪些异常会影响付款。</p>
        ${btn('dialog:guide','打开接手指南'+icon('arrow-right',14),'text-link')}</div></div>
      </div>
    </div>
  </div></div>`;
}
function rulesPage() {
  if(S.coverage) return coveragePage();
  if(S.regressions)return recipesPage();
  const list=activeRules().filter(r=>S.filter==='all'||r.owner===S.filter||ruleStatus(r.id)===S.filter);
  const types=['all','库存','订单','架构','fail'];
  return `<div class="page-scroll"><div class="page-wrap">
    ${pageHeader('规则库','把业务承诺关联到具体代码和可执行的检查。',btn('recipes',icon('history',15)+'回归条件'+(RB.cases.length?' · '+RB.cases.length:''),'button ghost')+btn('coverage',icon('scan-search',16)+'检查盲区','button ghost')+btn('dialog:model',icon('flask-conical',16)+'并发模型','button ghost')+btn('verify',icon('play',15)+'运行验证','button primary-button','',S.busy?'disabled':''))}
    ${policyChanged()?`<div class="inline-notice orange">${icon('shield-alert',17)}验收标准发生变化，需单独审查。${btn('dialog:diff','查看差异','text-link')}</div>`:''}
    <div class="tool-row"><div class="segmented">${types.map(type=>btn('filter:'+type,type==='all'?'全部 '+rules.length:type==='fail'?'未通过':type,S.filter===type?'selected':'')).join('')}</div><span class="grow"></span>
      <span class="table-info">${icon('git-commit-horizontal',16)} ${short(current().commit)} · ${passed()} / ${rules.length} 通过</span>
    </div>
    <div class="page-card table-card">
      <div class="table-row rules-table header-row"><span>规则编号</span><span>必须满足的条件</span><span>所属模块</span><span>检查结果</span><span></span></div>
      ${list.map(r=>btn('dialog:rule:'+r.id,
        `<code>${esc(r.id)}</code><span class="pair"><strong>${esc(r.title)}</strong><small>${esc(r.then)}</small></span><span>${esc(r.owner)}</span>
          <span class="check-result">${checkIcon(ruleStatus(r.id),17)}${statusWord(ruleStatus(r.id))}</span>${icon('chevron-right',16)}`,'table-row rules-table')).join('')||emptyPanel('check-check','没有匹配的规则','当前筛选下没有可显示的检查。','filter:all','显示全部')}
    </div>
    ${RB.cases.length?rulesLink():''}
    <div class="map-caption">${icon('info',14)}检查范围包括本地业务测试和静态边界扫描。TLC 结果单独列示。</div>
  </div></div>`;
}
function historyPage() {
  const history=latestHistory();
  return `<div class="page-scroll"><div class="page-wrap">
    ${pageHeader('验证记录','每份证据都绑定提交与源码指纹，切换版本后必须重新验证。',btn('export-history',icon('download',16)+'导出记录','button ghost')+btn('dialog:model',icon('flask-conical',16)+'模型记录','button primary-button'))}
    <div class="tool-row"><div class="table-info">${icon('history',15)} 共 ${history.length} 次运行</div><span class="grow"></span>
      ${btn('dialog:next','查看后续变更'+icon('arrow-right',15),'text-link')}</div>
    <div class="page-card table-card">
      <div class="table-row hist-table header-row"><span>运行时间</span><span>候选版本与检查环境</span><span>业务规则</span><span>检查结论</span><span></span></div>
      ${history.map(({id,report:r,key})=>{
        const isCurrent=validReport()?.at===r.at&&validReport()?.fingerprint===r.fingerprint;
        const label=r.additional&&!r.additional.ok?'回归失败':r.policyChanges?.length?'规则待审查':r.ok?(r.browser?'离线通过':'本地通过'):'阻塞';
        const color=r.additional&&!r.additional.ok?'red':r.policyChanges?.length?'orange':r.ok?(r.browser?'blue':'green'):'red';
        return btn('history:'+key,`<span class="pair"><strong>${when(r.at)}</strong><small>${isCurrent?'当前依据':revisions[id]?.report?.at===r.at?'随附记录':'本地运行'}</small></span>
          <span class="pair"><strong>${versionOf(r)} · ${meta[id]?.key||'本地代码'}</strong><small>${esc(r.engine)}</small></span>
          <span>${r.results.filter(r=>r.status==='pass').length} / ${r.results.length} 通过</span><span>${tag(label,color)}</span>${icon('chevron-right',16)}`,'table-row hist-table');
      }).join('')}
    </div>
    <div class="map-caption">${icon('database',14)}随附运行来自真实的 SQLite 检查。浏览器最多保存最近 20 次复验。</div>
  </div></div>`;
}
