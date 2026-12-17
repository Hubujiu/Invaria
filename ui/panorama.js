const projectChains=DATA.project.chains, businessSteps=DATA.project.steps;
const auditCases=DATA.changes.map(r=>({...r,...analyzeReview(DATA.project,r,r.record.files)}));
const getChain=id=>projectChains.find(c=>c.id===id);
const getAudit=id=>auditCases.find(r=>r.id===id)||(incoming?.review?.id===id?incoming?.review:undefined);
const auditNumber=r=>r.local?'本地补丁':r.record.pr?'#'+r.record.pr:'TLA+';
const byChain=(id,node)=>auditCases.filter(r=>r.impacts.some(p=>p.chain===id&&(!node||p.affected.includes(node))));
const changeAt=(p,id)=>p.changes.find(d=>d.id===id);
const auditNode=(r,p)=>changeAt(p,p.focus||r.focus)||changeAt(p,p.affected[0]);
const auditPlace=(r,p)=>{const d=auditNode(r,p);return '第 '+(d.to||d.from)+' 步 · '+(d.after||d.before).label;};
const pageLabels={entities:'实体与表',standards:'测试与规则',overview:'项目全景',impact:'变更定位',chains:'功能链路',reviews:'变更审查',modules:'模块与文件',proofs:'规则与证据',files:'文件索引',path:'支付分支',change:'库存验证',route:'源码路径'};
const catalogGroups=[
  ['商品与营销','package','purple',['product','attribute','channel','discount','giftcard','menu','page','seo','thumbnail','translations']],
  ['交易与履约','shopping-bag','blue',['checkout','order','payment','warehouse','shipping','tax','invoice']],
  ['账号与集成','blocks','teal',['graphql','account','auth','permission','app','webhook','plugins']],
  ['平台与工程','server','orange',['core','asgi','site','csv','schedulers','static','json_schemas','tests','other']]
];
Object.assign(saleorLabels,{app:'应用',asgi:'服务入口',attribute:'属性',auth:'认证',csv:'数据导出',invoice:'发票',json_schemas:'数据结构',menu:'菜单',page:'内容页面',permission:'权限',schedulers:'任务调度',seo:'搜索优化',site:'站点设置',static:'静态资源',tests:'公共测试',thumbnail:'缩略图',translations:'多语言'});
const B={
  map:'business',actor:'all',term:'',category:'all',auditQuery:'',group:'',chain:'cart',node:'',review:'cart',
  side:'both',context:false,patch:0,sample:0,frame:4,timer:null,mobile:false,openModule:null,
  saved:readLocal('savedChains',[]),resolve:readLocal('reviewNotes',{}),back:null
};
const pageFrame=(html,cls='')=>`<div class="page-scroll pg ${cls}"><div class="pg-wrap">${html}</div></div>`;
function saleorTitle(){
  if(isLensPage())return lcTopics[LC.topic][0];
  if(S.saleorMode==='chain')return getChain(B.chain)?.title||'功能链路';
  if(S.saleorMode==='review')return getAudit(B.review)?.title||'变更审查';
  return pageLabels[S.saleorMode]||'项目全景';
}
function crumbs(parent,title) {
  const arrow=icon('chevron-right',13);
  return `<div class="crumbs">${btn('saleor-mode:overview','项目全景')}${parent?arrow+btn('saleor-mode:'+parent[0],parent[1]):''}${arrow}<span>${esc(title)}</span></div>`;
}
function heading(title,sub,actions='') {
  return `<header class="pg-title"><div><h1>${esc(title)}</h1>${sub?'<p>'+sub+'</p>':''}</div>${actions?'<div class="page-actions">'+actions+'</div>':''}</header>`;
}
function menuTabs(list,value,prefix,label) {
  return `<div class="pg-tabs" role="group" aria-label="${esc(label)}">${list.map(([id,title,i])=>btn(prefix+':'+id,(i?icon(i,15):'')+title,id===value?'on':'','','aria-pressed="'+(value===id)+'"')).join('')}</div>`;
}
function saleorSide(){
  const section=({review:'reviews',impact:'reviews',chain:'chains',files:'modules',path:'chains',change:'reviews',route:'modules'})[S.saleorMode]||S.saleorMode;
  const pages=[['overview','layout-dashboard'],['chains','workflow'],['reviews','git-pull-request'],['entities','database'],['modules','folder-tree'],['standards','flask-conical'],['proofs','shield-check']];
  const saved=B.saved.filter(id=>getChain(id));
  const links=[...new Set([...saved,'publish','checkout','cart','fulfill'])].slice(0,Math.max(4,saved.length));
  const quick=(id,cls='')=>{
    const c=getChain(id);
    return btn('chain:'+id,icon(c.icon,16)+'<span>'+c.title+'</span>'+(saved.includes(id)?icon('bookmark',13,'pinned'):''),
      'quick-chain '+cls+(S.saleorMode==='chain'&&B.chain===id?' selected':''));
  };
  return `<nav class="primary">${pages.map(([k,i])=>btn('saleor-mode:'+k,icon(i,18)+'<span>'+pageLabels[k]+'</span>'+(k==='reviews'?'<span class="rail-count">'+auditCases.length+'</span>':''),
    'nav-item '+(k===section?'active':''),pageLabels[k],k===section?'aria-current="page"':'')).join('')}</nav>
    <div class="side-divider"></div>
    ${btn('atlas',icon('book-open-text',18)+'<span>仓库阅读</span>','nav-item','仓库阅读')}
    ${DATA.formal?btn('formal',icon('git-fork',18)+'<span>并发分析</span>','nav-item','并发分析 · TLA+ 状态图'):''}
    ${btn('saleor-mode:lens',icon('activity',18)+'<span>实体与并发</span><small>示例</small>','nav-item lc-entry '+(section==='lens'?'active':''),'实体与并发示例',section==='lens'?'aria-current="page"':'')}
    <div class="rail-group"><div class="section-label">${saved.length?'固定与常用链路':'常用链路'}${ib('saleor-mode:chains','arrow-right','浏览全部链路','',14)}</div>
    ${links.map(id=>quick(id)).join('')}</div>
    ${section==='modules'&&['files','route'].includes(S.saleorMode)?`<div class="side-divider"></div><div class="rail-group"><div class="section-label">模块索引</div>
      ${['all',...Object.keys(S.saleor.groups).sort()].map(id=>btn('smod:'+id,icon('folder',15)+'<span>'+esc(id==='all'?'所有文件':saleorLabels[id]||id)+'</span><small>'+format(id==='all'?S.saleor.files.length:S.saleor.groups[id].length)+'</small>','quick-chain '+(id===S.saleorModule?'selected':''))).join('')}</div>`:''}
    ${S.saleorMode==='review'?`<div class="side-divider"></div><div class="rail-group"><div class="section-label">关联记录</div>${relatedAudits(getAudit(B.review)).map(r=>btn('audit:'+r.id,icon(r.record.pr?'git-commit-horizontal':'activity',16)+'<span>'+esc(r.title)+'</span>','quick-chain compact')).join('')||btn('saleor-mode:reviews','全部变更'+icon('arrow-right',14),'quick-chain')}</div>`:''}`;
}
function relatedAudits(r){
  const direct=(r.related||[]).map(getAudit);
  const other=auditCases.filter(z=>r.id!==z.id&&z.impacts.some(t=>r.impacts.some(p=>p.chain===t.chain)));
  return [...new Set([...direct,...other])].filter(Boolean);
}

// Vector artwork is part of the header. All business interactions are in the
// semantic map underneath, so the illustration can disappear on smaller screens.
function shopDrawing(){
  return `<svg aria-hidden="true" class="shop-drawing" viewBox="0 0 344 166" fill="none">
    <defs>
      <linearGradient id="roof" x1="0" x2=".9" y1=".1" y2=".8"><stop stop-color="#e3dfff"/><stop offset="1" stop-color="#ae9dff"/></linearGradient>
      <linearGradient id="block" x1="0" y1=".3" x2=".9" y2=".7"><stop stop-color="#ae9bff"/><stop offset="1" stop-color="#694bf0"/></linearGradient>
      <linearGradient id="sheet" x1="0" y1=".3" x2="1" y2=".8"><stop stop-color="#fff"/><stop offset="1" stop-color="#f1eeff"/></linearGradient>
      <pattern id="sq" patternUnits="userSpaceOnUse" width="40" height="20"><path d="M0 0 40 20M40 0 0 20" stroke="#d6ceff" stroke-width=".65"/></pattern>
    </defs>
    <path d="M0 94 181 4l163 80-176 86z" fill="url(#sq)" opacity=".58"/>
    <path d="m48 94 113 57 136-68M68 54l133 67 103-51" stroke="#9a87f8" stroke-dasharray="4 4"/>
    <g stroke-linejoin="round">
      <path d="m85 94 100 49 88-44-99-49z" fill="#6248eb" opacity=".13"/>
      <path d="M79 86v7l103 52v-8z" fill="#e1dbff" stroke="#b7acf5"/>
      <path d="m182 137 87-44v7l-87 45z" fill="#c4b7ff" stroke="#b7acf5"/>
      <path d="m79 86 87-44 103 51-87 44z" fill="url(#sheet)" stroke="#c1b5ff"/>
      <path d="m112 49 69 34v46l-69-34z" fill="url(#sheet)" stroke="#9c8aef"/>
      <path d="m181 83 55-28v46l-55 28z" fill="#d1caff" stroke="#9887ef"/>
      <path d="m121 65 29 14v25l-29-14z" fill="url(#roof)" stroke="#ad9cf5"/>
      <path d="m126 76 11 5m-11 0 18 9" stroke="#fff" stroke-width="2" stroke-linecap="round"/>
      <path d="m156 82 17 8v35l-17-8z" fill="url(#block)"/><path d="m168 104 1 .5v4l-1-.5z" stroke="#fff"/>
      <path d="m190 85 36-18v23l-36 18z" fill="#a294f3"/><path d="m199 81v21m9-26v21m9-25v21" stroke="#e3dfff" stroke-width="2"/>
      <path d="m105 46 58-29 77 38-58 29z" fill="url(#sheet)" stroke="#ab99f3"/>
      <path d="m123 45 39-19 59 29-39 20z" fill="url(#roof)"/>
      <path d="m182 84 58-29v7l-58 29z" fill="#9c8df0" stroke="#9988ed"/>
      <path d="m105 46 77 38-13 12-76-38z" fill="#fff" stroke="#b4a4fc"/>
      ${Array.from({length:7},(_,i)=>`<g transform="translate(${i*11} ${i*5.5})"><path d="m105 46 11 5.5-12 12L93 58z" fill="${i%2?'#f8f7ff':'url(#block)'}"/><path d="m93 58 11 5.5v4q-5 6-11-5z" fill="${i%2?'#e3ddff':'#6248e8'}"/></g>`).join('')}
      <g transform="translate(69 83)"><path d="m0 8 16-8 18 9-16 8z" fill="#b8a8ff"/><path d="m0 8 18 9v17L0 25z" fill="url(#block)"/><path d="m18 17 16-8v17l-16 8z" fill="#634de3"/><path d="m7 4 18 9v6" stroke="#f5f1ff" stroke-width="3"/></g>
      <g transform="translate(248 88)"><path d="m0 8 16-8 18 9-16 8z" fill="#b7eddb"/><path d="m0 8 18 9v17L0 25z" fill="#83d8bf"/><path d="m18 17 16-8v17l-16 8z" fill="#40b79c"/><path d="m7 4 18 9v6" stroke="#e9fff9" stroke-width="3"/></g>
      <path d="m259 35 33-15q5-2 5 3v31q0 6-5 8l-33 15q-5 2-5-3V42q0-5 5-7Z" fill="#fff" stroke="#b6a6ff" stroke-width="1.4"/>
      <path d="M264 52v8m7-17v14m7-8v4m8-19v15" stroke="#7a65ec" stroke-width="4" stroke-linecap="round"/>
    </g>
    <g stroke="#8c79f6" stroke-width="1.7" stroke-linecap="round"><path d="M77 36h9m-4.5-4.5v9M294 108h7m-3.5-3.5v7"/></g>
    <circle cx="51" cy="94" r="3.5" fill="#ac9afb"/><circle cx="304" cy="70" r="3" fill="#7a64ec"/>
  </svg>`;
}
const mapNodes=[
  ['publish','product','商品与渠道','blue'],['cart','checkout','规格与数量','purple'],
  ['checkout','checkout','结算与分仓','purple'],['fulfill','order','分仓处理发货','teal'],
  ['promotion','discount','orange'],['coupon','checkout','orange'],['cancel','order','blue'],['refund','order','teal']
];
function panoramaMap(){
  const code=B.map==='modules';
  const buttons=mapNodes.map(([id,mod,sub,tone],i)=>{
    const c=getChain(id);
    const primary=i<4;
    const caption=code?mod:sub;
    return btn(code?'smod:'+mod:'chain:'+id,`${tile(primary&&code?'folder-open':c.icon,primary?tone:sub,primary?21:16)}
      <span><strong>${c.title}</strong>${primary||code?'<small class="'+(code?'mono':'')+'">'+(code?'saleor/'+mod:caption)+'</small>':''}</span>
      ${icon('chevron-right',15,'map-go')}`,'cap-node '+(primary?'main-node':'opt-node')+' node-'+i,(code?'打开 '+mod+' 模块 · ':'')+c.title);
  });
  const connectors=Array.from({length:3},()=>`<div class="cap-arrow" aria-hidden="true"><i></i>${icon('chevron-right',15)}</div>`);
  return `<section class="atlas panel-paper"><div class="band-title"><div><h2>核心能力</h2><span class="minor">从商品上架到订单履约</span></div>
    ${menuTabs([['business','业务视图','workflow'],['modules','模块视图','blocks']],B.map,'map-mode','全景视图')}</div>
    <div class="atlas-map ${code?'map-code':''}">
      ${buttons.slice(0,4).map((b,i)=>`<div class="cap-col">${b}<div class="cap-drop"></div>${buttons[i+4]}</div>${connectors[i]||''}`).join('')}
    </div>
    <div class="atlas-foot"><div><span><i></i>主要流程</span><span><i class="dashed"></i>关联能力</span></div>
      ${btn(code?'saleor-mode:modules':'saleor-mode:chains',(code?'查看全部模块':'全部 '+projectChains.length+' 条功能链路')+icon('arrow-right',15),'text-link')}</div>
  </section>`;
}
function panorama(){
  const data=S.saleor;
  return pageFrame(`<section class="pg-intro">
    <div class="intro-main"><div class="intro-kicker">项目全景</div>
      <h1>Saleor <span>电商交易后端</span></h1>
      <p>为网店和商家后台提供统一的 GraphQL 接口。商家管理商品、促销和库存，顾客可以加购、下单，订单随后进入发货或售后流程。</p>
      <div class="intro-stats"><span>${icon('code-xml',15)}Python · Django</span>
        ${btn('saleor-mode:modules',icon('blocks',15)+Object.keys(data.groups).length+' 个模块分组')}
        ${btn('smod:all',icon('files',15)+format(data.files.length)+' 个文件')}
        ${btn('show-sfile:'+data.keys.get('README.md')+':1',icon('book-open',15)+'README'+icon('arrow-up-right',13))}</div>
    </div>${shopDrawing()}</section>
    ${panoramaMap()}
    ${lcEntryLinks()}
    <div class="home-bottom">
      <section class="panel-paper home-activity">
        <div class="band-title"><div><h2>变更审查</h2></div>${btn('saleor-mode:reviews','查看全部'+icon('arrow-right',14),'text-link')}</div>
        ${auditCases.slice(0,3).map(r=>{
          const p=r.impacts.find(t=>t.chain===r.primary);
          return btn('audit:'+r.id,`${auditStamp(r)}<span class="pair"><strong>${r.title}</strong><small>${getChain(r.primary).title} ${icon('chevron-right',12)} ${auditPlace(r,p)}</small></span>${icon('chevron-right',16)}`,'activity-link');
        }).join('')}
      </section>
      <section class="panel-paper home-doors"><div class="band-title"><h2>探索仓库</h2></div>
        ${[['chains','route','purple','功能链路','按顾客、商家和系统浏览'],['modules','folder-tree','blue','模块与文件','从模块职责追到源码'],['proofs','shield-check','teal','规则与证据','查看检查范围和已知风险']].map(([k,i,t,n,sub])=>btn('saleor-mode:'+k,tile(i,t,17)+'<span class="pair"><strong>'+n+'</strong><small>'+sub+'</small></span>'+icon('chevron-right',16),'activity-link')).join('')}
      </section>
    </div>
    <div class="pg-foot">${icon('git-commit-horizontal',15)} ${short(data.rev)} · 业务链路由人工标注，模块索引从源码生成。${btn('dialog:repoInfo','查看范围','text-link')}</div>`,'home-pg');
}
function pgSearch(id,placeholder,value){
  return `<label class="pg-search">${icon('search',16)}<input type="search" autocomplete="off" aria-label="${placeholder}" id="${id}" placeholder="${placeholder}" value="${esc(value)}"></label>`;
}
function chainDirectory(){
  return pageFrame(heading('功能链路','按想完成的事查找，从触发动作追到业务结果。')+
    `<div class="pg-filter">${menuTabs([['all','全部 '+projectChains.length],['顾客','顾客'],['商家','商家'],['系统','系统']],B.actor,'actor','按角色筛选')}
      ${pgSearch('chain-search','搜索功能或步骤',B.term)}</div><div id="chain-list">${chainListing()}</div>`);
}
function chainListing(){
  const items=projectChains.filter(c=>(B.actor==='all'||c.actor===B.actor)&&(c.title+c.summary+c.steps.map(id=>businessSteps[id].label+businessSteps[id].file).join(' ')).toLowerCase().includes(B.term.trim().toLowerCase()));
  if(!items.length)return emptyPanel('search','没有匹配的链路','试试其他角色、功能或步骤。')+btn('clear-filters','清空筛选','button ghost');
  return `<div class="chain-cards">${items.map(c=>{
    const updates=byChain(c.id).length;
    return `<div class="chain-tile panel-paper">${btn('chain:'+c.id,`<span class="chain-tile-top">${tile(c.icon,c.actor==='系统'?'orange':c.actor==='商家'?'blue':'purple',19)}<strong>${c.title}</strong><small>${c.actor}</small></span><p>${c.summary}</p>
      <span class="mini-route">${businessSteps[c.steps[0]].label} ${icon('move-right',16)} ${businessSteps[c.steps.at(-1)].label}</span>`,'chain-click','打开'+c.title)}
      <div class="chain-tile-foot"><span>${c.steps.length} 个步骤</span>${updates?btn('chain-audits:'+c.id,icon('git-compare',14)+updates+' 条关联变更','text-link'):''}<i class="grow"></i>${ib('pin-chain:'+c.id,'bookmark',B.saved.includes(c.id)?'取消固定'+c.title:'固定'+c.title,B.saved.includes(c.id)?'is-fixed':'',16)}</div></div>`;
  }).join('')}</div>`;
}
function moduleDirectory(){
  return pageFrame(heading('模块与文件','按职责归类 Saleor 的 '+Object.keys(S.saleor.groups).length+' 个目录分组，选择一个模块浏览实际文件。',
    btn('smod:all',icon('files',16)+'全部 '+format(S.saleor.files.length)+' 个文件','button ghost'))+
    `<div class="module-catalog">${catalogGroups.map(([name,i,t,keys],index)=>{
      const open=B.openModule===index;
      const allFiles=keys.reduce((n,k)=>n+(S.saleor.groups[k]?.length||0),0);
      return `<section class="panel-paper module-family">${btn('module-family:'+index,tile(i,t,19)+`<span class="pair"><strong>${name}</strong><small>${keys.length} 个分组 · ${format(allFiles)} 个文件</small></span><span class="family-preview">${keys.slice(0,4).map(k=>saleorLabels[k]).join('、')}等</span>${icon(open?'chevron-up':'chevron-down',17)}`,'family-toggle','','aria-expanded="'+open+'"')}
        ${open?`<div class="mod-grid">${keys.map(k=>btn('smod:'+k,icon('folder',17)+'<span class="pair"><strong>'+esc(saleorLabels[k]||k)+'</strong><small>'+esc(k)+'</small></span><span>'+format(S.saleor.groups[k].length)+'</span>'+icon('chevron-right',14),'mod-card')).join('')}</div>`:''}</section>`;
    }).join('')}</div><div class="pg-foot">${icon('info',15)}目录按功能分组，文件关系来自 Python 静态导入。${btn('dialog:repoInfo','查看分析范围','text-link')}</div>`);
}
function orbitHome(){
  const flows=[['normal','提交订单','预占成功后才能进入待支付。','shopping-bag'],['empty','处理缺货','没有库存时，阻止支付。','package-x'],['cancel','取消订单','归还库存，重复取消只释放一次。','undo-2']];
  return pageFrame(`<section class="pg-intro"><div class="intro-main"><div class="intro-kicker">项目全景</div><h1>orbit-shop <span>订单与库存服务</span></h1><p>接收订单、预占商品库存，并根据订单状态决定能否支付。取消时释放库存。这个本地仓库用 Node.js 和 SQLite 处理订单，不会发起真实支付。</p>
    <div class="intro-stats">${btn('go:map',icon('blocks',15)+'3 个模块')}${btn('dialog:files',icon('folder',15)+'仓库文件')}${btn('go:rules',icon('shield-check',15)+rules.length+' 条规则')}</div></div>${shopDrawing()}</section>
    <section class="panel-paper orbit-feature"><div class="band-title"><h2>核心能力</h2>${btn('go:map','查看模块与依赖'+icon('arrow-right',14),'text-link')}</div><div class="orbit-links">
    ${flows.map(([id,name,desc,i])=>btn('scenario:'+id,tile(i,'purple',19)+'<span class="pair"><strong>'+name+'</strong><small>'+desc+'</small></span>'+icon('chevron-right',16),'activity-link')).join('')}</div></section>
    ${lcEntryLinks(true)}
    <div class="home-bottom"><section class="panel-paper home-activity"><div class="band-title"><h2>变更审查</h2></div>
    ${['risk','fixed','payment','criteria'].map((id,i)=>btn('rev:'+id,tag(['内部变化','内部变化','判断条件','规则变化'][i],i===3?'purple':'orange')+'<span class="pair"><strong>'+meta[id].title+'</strong><small>'+['提交订单 · 预占库存','提交订单 · 写入余量','处理缺货 · 允许支付','库存预占 · 验收条件'][i]+'</small></span>'+icon('chevron-right',15),'activity-link')).join('')}</section>
    <section class="panel-paper home-doors"><div class="band-title"><h2>质量检查</h2></div>
    ${[['go:rules','shield-check','检查规则','库存、服务边界与支付准入'],['go:history','history','验证记录','按提交查看实测结果'],['coverage','scan-eye','覆盖范围','取消多件商品的边界条件'],['dialog:repoInfo','terminal','运行环境','查看本地合并预检命令']].map(([a,i,t,s])=>btn(a,tile(i,'blue',17)+'<span class="pair"><strong>'+t+'</strong><small>'+s+'</small></span>'+icon('chevron-right',15),'activity-link')).join('')}</section>
    </div>`,'home-pg');
}
