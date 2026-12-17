function header() {
  const large = isSaleor();
  const examples=isLensPage();
  return `<header class="topbar">
    <div class="brand-wrap">
      ${ib('nav','menu','展开导航','mobile-menu')}
      ${btn('home',MARK+'<span>Invaria</span>','brand','Invaria 首页')}
      ${ib('collapse',S.collapsed?'panel-left':'panel-left-close',S.collapsed?'展开侧栏':'收起侧栏','sidebar-trigger',16)}
    </div>
    <div class="repo-bar">
      ${btn('pop:repo',icon(examples?'blocks':'folder-git-2',18)+'<span>'+(examples?'交互示例':large?'saleor / saleor':'orbit-shop')+'</span>'+icon('chevron-down',14),'repo-button','切换仓库','aria-haspopup="menu"')}
      <span class="slash">/</span>
      ${examples?btn('lc-stock-trace:race',icon('arrow-left',15)+'<span>Saleor 库存分配</span>','branch-button','查看 Saleor 实测'):large ? btn('dialog:repoInfo',icon('git-commit-horizontal',17)+'<span class="mono">'+short(S.saleor?.rev)+'</span>','branch-button','快照信息') :
        btn('pop:branch',icon('git-branch',16)+'<span>'+esc(S.rev==='work'?'工作区 · '+current().branch:current().branch)+'</span>'+icon('chevron-down',14),'branch-button','切换候选版本','aria-haspopup="menu"')}
      <span class="grow"></span>
      ${btn('dialog:search',icon('search',16)+'<span>'+(large?'搜索功能、实体、文件':'搜索模块、文件、规则')+'</span>'+kbd('Ctrl K'),'search-bar','搜索 · Ctrl K')}
      <span class="v-rule"></span>
      ${btn('dialog:guide',icon('book-open',17)+'<span>使用指南</span>','guide-button','使用指南')}
    </div>
  </header>`;
}
function tree() {
  return Object.entries(modules).map(([key,mod])=>{
    const open=S.expanded.has(key);
    const hasChange=mod.files.some(file=>changedPath(pathFor(file)));
    return `<div class="tree-group">
      ${btn('tree:'+key,icon(open?'chevron-down':'chevron-right',14)+icon(mod.i,16)+'<span>'+mod.name+'</span>'+(!open&&hasChange?dot('purple'):''),
        'tree-parent','', 'aria-expanded="'+open+'"')}
      ${open?`<div class="tree-children">${mod.items.map(([id,label])=>{
        const changed=changedPath(pathFor(capabilities[id][2]));
        const active=S.detail==='cap:'+id || (S.page==='review'&&!S.detail&& ((id==='reserve'&&S.scenario==='race')||(id==='authorize'&&S.scenario==='empty')||(id==='cancel'&&S.scenario==='cancel')));
        return btn('cap:'+id,'<span>'+label+'</span>'+(changed?'<span class="change-dot" title="本次变更"></span>':''),'tree-child '+(active?'selected':''));
      }).join('')}</div>`:''}
    </div>`;
  }).join('');
}
function sideBar() {
  const large = isSaleor();
  return `<aside class="sidebar" aria-label="主导航">
    <div class="sidebar-content">
      ${large?saleorSide():`
      <nav class="primary">
        ${Object.entries(navigation).map(([key,[i,label]])=>btn('go:'+key,icon(i,18)+'<span>'+label+'</span>','nav-item '+(key===S.page?'active':''),label,key===S.page?'aria-current="page"':'')).join('')}
      </nav>
      <div class="side-divider"></div>
      <div class="tree-area">
        <div class="section-label">业务模块 ${ib('fold-tree','chevrons-down-up','收起所有模块','',14)}</div>
        ${tree()}
        ${btn('dialog:files',icon('folder-open',16)+'浏览全部文件'+icon('chevron-right',14),'tree-all')}
      </div>`}
    </div>
    <div class="side-bottom">
      ${btn('dialog:repoInfo',`<span class="connection">${dot(live?'green':'blue')}<span>${live?'本地服务已连接':'离线 HTML'}</span></span>${icon('info',14)}`,'connection-button',live?'本地服务状态':'离线模式说明')}
    </div>
  </aside>`;
}
function reviewHeader() {
  const gate = gateState();
  const n = current().changed.length;
  const status = tag(gate[0],gate[1],gate[2]);
  return `<div class="review-heading">
    <div class="review-info">
      <div class="review-main-title"><h1>${meta[S.rev].title}</h1>${btn('dialog:gate',status,'gate-toggle','查看合并依据')}</div>
      <div class="commit-meta">
        ${btn('pop:branch',icon('git-commit-horizontal',16)+'<span class="mono">'+versionOf(current())+'</span>','meta-link','版本与历史')}
        ${icon('arrow-right',13)}<span class="mono base-name">main</span>
        <span class="mid-dot"></span>
        ${btn('dialog:diff',icon('files',14)+n+' 个文件'+summaryDelta(),'meta-link','审阅文件变更')}
        <span class="mid-dot impact-summary"></span>
        ${orbitLocation()}
      </div>
    </div>
    <div class="head-actions">
      ${btn('dialog:diff',icon('code-xml',17)+'<span>代码差异</span>','button ghost','查看代码差异')}
      ${btn('verify',icon(S.busy?'loader-circle':'play',16,S.busy?'spinning':'')+'<span>'+(S.busy?'验证中…':'运行验证')+'</span>','button primary-button','',S.busy?'disabled':'')}
    </div>
  </div>`;
}
function affectedModuleKeys() {
  const changed=current().changed;
  if(!changed.length) return [];
  if(changed.some(f=>f.path.includes('/inventory/') || !f.path.startsWith('src/'))) return Object.keys(modules);
  if(changed.every(f=>f.path.startsWith('src/payments/'))) return ['orders','payments'];
  return Object.keys(modules);
}
function review() {
  return `<section class="review ${S.fullscreen?'is-full':''}">
    ${reviewHeader()}
    <div class="review-body ${S.hidden?'inspector-off':''} ${S.mobilePanel?'show-inspector':''}">
      <div class="graph-side">
        <div class="tabbar">
          ${[['flow','workflow','业务流程'],['impact','network','影响分析'],['tasks','list-checks','执行任务']].map(([id,i,label])=>btn('tab:'+id,icon(i,16)+label,'view-tab '+(S.tab===id?'current':''),'',S.tab===id?'aria-current="true"':'')).join('')}
          <div class="grow"></div>
          ${ib('inspector',S.hidden?'panel-right-open':'panel-right-close',S.hidden?'展开检查面板':'收起检查面板','panel-trigger',17)}
          ${btn('toggle-gate',icon('shield-check',16)+passed()+'/'+rules.length,'compact-inspector')}
        </div>
        ${S.replay?replayView():S.tab==='flow'?flowView():S.tab==='impact'?impactView():tasksView()}
      </div>
      <button class="mobile-shade" aria-label="关闭检查面板" data-act="hide-panel"></button>
      <aside class="inspector" aria-label="审查详情">${inspector()}</aside>
    </div>
  </section>`;
}
function setPanelAccess() {
  const rail=$('.sidebar'),panel=$('.inspector');
  if(rail)rail.inert=innerWidth<=1050&&!S.mobileNav;
  if(panel)panel.inert=innerWidth<=810&&!S.mobilePanel;
}
function render() {
  if(S.page==='atlas')return Atlas.render();
  const scroll=$('.page-scroll')?.scrollTop||0;
  const side=$('.sidebar-content')?.scrollTop||0;
  const active = document.activeElement?.dataset?.act;
  document.title='Invaria · '+(isSaleor()?saleorTitle()+(isLensPage()?' · 交互示例':' · Saleor'):navigation[S.page][1]);
  $('#root').className=`shell ${S.collapsed?'collapsed':''} ${S.mobileNav?'show-nav':''}`;
  const page={overview:orbitHome,review,map:mapPage,rules:rulesPage,history:historyPage,saleor:saleorPage}[S.page];
  $('#root').innerHTML=header()+sideBar()+
    `<button class="nav-shade" aria-label="关闭导航" data-act="nav"></button><main>${page()}</main>`;
  setPanelAccess();
  if($('.page-scroll')) $('.page-scroll').scrollTop=scroll;
  if($('.sidebar-content')) $('.sidebar-content').scrollTop=side;
  if(active&&document.body.matches(':focus-within')===false && S.keyboard) {
    $$('[data-act]').find(x=>x.dataset.act===active)?.focus({preventScroll:true});
  }
  syncGraphSize();
  if(isLensPage())lcFocus();
}
function popContent(kind) {
  function item(a,i,c,title,sub,selected=false) {
    return btn(a,tile(i,c,18)+`<span class="pair"><strong>${title}</strong><small>${sub}</small></span>`+(selected?icon('check',16):''),'pop-item '+(selected?'selected':''));
  }
  if(kind==='repo') return `<div class="pop-section">切换仓库</div>
    ${item('atlas','book-open-text','purple','仓库阅读','按业务图查看源码与相关实现')}
    ${item('open-saleor','map','blue','saleor / saleor','真实开源仓库 · 4,743 个文件',isSaleor()&&!isLensPage())}
    ${item('go:overview','folder-git-2','purple','orbit-shop','可运行的订单与库存服务',!isSaleor())}
    ${item('lc-topic:stock','activity','teal','交互示例','库存扣减、支付收款与账号更新',isLensPage())}
    <div class="pop-line"></div>
    <a class="pop-item atlas-link" href="atlas.html">${tile('map','teal',18)}<span class="pair"><strong>多仓库图纸</strong><small>功能与模块、架构检查和 PR 对照</small></span></a>`;
  if(kind==='branch') return `<div class="pop-section">选择要审查的版本</div>${['risk','fixed','payment','criteria','base'].map(id=>{
    const r=revisions[id];
    return item('rev:'+id,'git-branch',id==='criteria'?'orange':id==='payment'?'blue':'purple',r.branch,meta[id].key+' · '+short(r.commit),S.rev===id);
  }).join('')}<div class="pop-line"></div>
  ${item(live?'workspace':'dialog:repoInfo','hard-drive','teal','读取本地工作区',live?'重新扫描 orbit-shop 当前文件':'启动本地服务后可用',S.rev==='work')}`;
  if(kind==='scenario') return `<div class="pop-section">业务场景</div>${Object.entries(scenarios).map(([key,v])=>item('scenario:'+key,v.i,'purple',v.title,v.caption,S.scenario===key)).join('')}`;
  if(kind==='sequence') return `<div class="pop-section">请求交错顺序</div>${validReport()?.runs.map((run,i)=>btn('sequence:'+i,
    '<span class="mono">'+run.sequence.split('').join('  ')+'</span>'+tag(outcome(run)||'正常',outcome(run)?'red':'green')+(S.replay.index===i?icon('check',15):''),'sequence-option')).join('')}`;
  return '';
}
function closePop() { S.popup=null; $('#popover').innerHTML=''; }
function openPop(kind,anchor) {
  if(S.popup===kind) {closePop();return;}
  const rect=anchor.getBoundingClientRect();
  S.popup=kind;
  const holder=$('#popover');
  holder.innerHTML=`<div class="menu-card menu-${kind}" role="menu">${popContent(kind)}</div>`;
  const node=holder.firstElementChild;
  node.style.left=Math.max(10,Math.min(innerWidth-node.offsetWidth-10,rect.left))+'px';
  node.style.top=Math.max(10,Math.min(innerHeight-node.offsetHeight-10,rect.bottom+8))+'px';
  if(S.keyboard) $('button',node)?.focus();
}
