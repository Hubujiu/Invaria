const saleorPath = [
  {m:'graphql',i:'route',c:'blue',title:'客户请求完成结账',label:'GraphQL 入口',file:'saleor/graphql/checkout/mutations/checkout_complete.py',line:364,
   summary:'结账接口将请求交给 complete_checkout。它接收订单、是否需要额外动作和动作数据。',note:'入口只负责转交请求，真正的库存决策在下游。', links:[364]},
  {m:'checkout',i:'shopping-bag',c:'purple',title:'结账服务选择支付路径',label:'支付分支',file:'saleor/checkout/complete_checkout.py',line:1790,
   summary:'结账服务按授权、交易和渠道设置选择分支。这里沿使用支付对象的路径，继续到支付后的订单创建。',note:'交易分支也可以完成结账。本次只展开支付路径。', links:[1729,1777,1790,1981,1193]},
  {m:'checkout',i:'receipt-text',c:'purple',title:'订单请求分配库存',label:'创建订单',file:'saleor/checkout/complete_checkout.py',line:847,
   summary:'结账服务在创建订单时调用 allocate_stocks，传入订单行、渠道等信息。分配失败会抛出缺货异常。',note:'修改库存分配的返回条件时，也要检查这里的异常处理。',links:[777,847,1208]},
  {m:'warehouse',i:'warehouse',c:'teal',title:'仓库核对余量并分配',label:'库存决策',file:'saleor/warehouse/management.py',line:198,
   summary:'仓库服务锁定候选库存，计算已分配量和预留量。发现不足会抛出 InsufficientStock，成功才批量创建分配记录。',note:'这里只分析跟踪库存的商品。仓库选择、渠道配置会改变候选库存。',links:[91,146,198,201,214]},
  {m:'warehouse',i:'flask-conical',c:'orange',title:'测试核对缺货时的行为',label:'测试定义',file:'saleor/warehouse/tests/test_stock_management.py',line:479,
   summary:'缺货测试期望捕获 InsufficientStock，并确认没有为这些商品新增分配记录。',note:'在「分配库存 → 测试」中可查看此版本的缺货用例和运行记录。',links:[472,479,489]}
];
const saleorLabels={graphql:'GraphQL 接口',checkout:'结账',warehouse:'仓库与库存',order:'订单',payment:'支付',product:'商品',account:'账户',webhook:'事件通知',discount:'优惠',shipping:'配送',channel:'渠道',core:'基础能力',giftcard:'礼品卡',tax:'税费',plugins:'插件',other:'根目录与其他'};
function ownerOf(file) {
  const parts=file.split('/');
  return parts[0]==='saleor'&&parts.length>2?parts[1]:'other';
}
function isTest(file){return /(^|\/)(tests?\/|test_|conftest\.py)/.test(file);}
async function unpackIndex(){
  if(S.saleor) return;
  const unpack=async raw=>{
    const stream=new Blob([Uint8Array.from(atob(raw),c=>c.charCodeAt(0))]).stream().pipeThrough(new DecompressionStream('gzip'));
    return JSON.parse(await new Response(stream).text());
  };
  const [info,extra]=await Promise.all([unpack(ARCHIVE),unpack(SUPPLEMENT)]);
  Object.assign(info.code,extra.code);
  info.orm=extra.orm;info.pg=extra.pg;info.behavior=extra.behavior;
  const reverse={},groups={},keys=new Map();
  info.files.forEach((file,i)=>{
    keys.set(file,i);
    if(extra.code[file])info.sizes[i]=extra.code[file].split('\n').length;
    const group=ownerOf(file);
    (groups[group]??=[]).push(i);
    for(const [j,line] of info.edges[i]||[]) (reverse[j]??=[]).push([i,line]);
  });
  S.saleor={...info,reverse,groups,keys};
  S.saleorFile=keys.get('saleor/warehouse/management.py');
}
function saleorPage() {
  const views={lens:lensPage,impact:importPage,overview:panorama,chains:chainDirectory,chain:chainPage,reviews:reviewDirectory,
    review:reviewPage,proofs:proofPage,modules:moduleDirectory,entities:entityPage,standards:standardsPage};
  if(Object.hasOwn(views,S.saleorMode))return views[S.saleorMode]();
  if(S.saleorMode==='change')return changePage();
  if(S.saleorMode==='route')return routePage();
  const index=S.saleor, files=S.saleorMode==='files';
  const action=files?btn('saleor-mode:modules',icon('layers',16)+'模块总览','button ghost'):
    btn('chain:checkout:paymentChoice',icon('arrow-left',16)+'返回提交订单','button ghost');
  return `<div class="page-scroll saleor-page"><div class="page-wrap wide-wrap">
    ${crumbs(files?['modules','模块与文件']:['chains','功能链路'],files?'文件索引':'提交订单 · 支付分支')}
    ${pageHeader(files?'文件索引':'结算与库存分配',`<span class="inline-stat">${icon('files',14)} ${format(index.files.length)} 个文件</span><span class="mid-dot"></span><span class="inline-stat">${format(index.parsed)} 个 Python 文件</span><span class="mid-dot"></span><span class="inline-stat">${format(index.total)} 条内部导入</span>`,action)}
    ${files?fileIndexPage():saleorGuide()}
  </div></div>`;
}
function saleorGuide(){
  const info=S.saleor, step=saleorPath[S.saleorStep], id=info.keys.get(step.file);
  const details=step.links.map(line=>btn('show-sfile:'+id+':'+line,'L'+line,'line-chip '+(line===step.line?'current':''))).join('');
  const inbound=info.reverse[id]||[], outbound=info.edges[id]||[];
  const next=S.saleorStep<saleorPath.length-1;
  return `<div class="guide-grid">
    <section class="page-card path-card">
      <div class="path-header">
        <div class="eyebrow">${icon('route',16)} 业务路径 · 支付分支</div>
        <h2>结账时，谁决定库存够不够？</h2>
        <p>这条路径只展开 4 个文件，另有 ${format(info.files.length-4)} 个文件收在索引中。</p>
      </div>
      <div class="path-list">
        ${saleorPath.map((s,i)=>btn('sstep:'+i,`<span class="step-pin">${tile(s.i,s.c,19)}</span><span class="pair"><strong>${s.title}</strong><small>${filename(s.file)} · L${s.line}</small></span>${icon('chevron-right',16)}`,'path-node '+(S.saleorStep===i?'selected':'')+(i===4?' test-link':''))).join('')}
      </div>
      <div class="map-caption">${icon('info',14)}前四步是源码路径，虚线连接相关测试。</div>
    </section>
    <div class="guide-right">
      <section class="page-card focus-story">
        <div class="block-heading">${tag(step.label,step.c)}<span>0${S.saleorStep+1} / 05</span></div>
        <h2>${step.title}</h2><p>${step.summary}</p>
        <div class="mini-code">
          <div>${icon('file-code',16)}<span>${esc(step.file)}</span>${ib('show-sfile:'+id+':'+step.line,'expand','打开源文件','',15)}</div>
          ${codeLines(info.code[step.file],step.line,3)}
        </div>
        <div class="line-links">关键行 ${details}</div>
        <div class="learning-note">${icon('lightbulb',16)}<p>${step.note}</p></div>
        <div class="page-actions">
          ${btn('sfile:'+id,icon('network',16)+'追踪依赖','button ghost')}
          ${S.saleorStep>0&&S.saleorStep<4?btn('route:'+id+':'+info.keys.get(saleorPath[0].file),icon('waypoints',16)+'找入口与测试','button soft'):''}
          <div class="grow"></div>
          ${S.saleorStep?ib('sstep:'+(S.saleorStep-1),'arrow-left','上一步'):''}
          ${btn(next?'sstep:'+(S.saleorStep+1):'chain:checkout:paymentChoice',(next?'下一步':'返回提交订单')+icon('arrow-right',15),'button primary-button')}
        </div>
      </section>
      ${btn('sfile:'+id,icon('git-fork',16)+'<span>此文件被 <b>'+inbound.length+'</b> 个文件导入，直接导入 <b>'+outbound.length+'</b> 个内部文件</span>'+icon('arrow-right',16),'guide-deps')}
    </div>
  </div>
  <div class="map-caption">${icon('git-commit-horizontal',15)} ${short(info.rev)} · 源码阅读导览与静态导入索引，不代表运行时调用或验证结果。${btn('dialog:repoInfo','查看范围与来源','text-link')}</div>`;
}
function fileIds(){
  const data=S.saleor, term=S.saleorQuery.trim().toLowerCase();
  const ids=S.saleorModule==='all'?data.files.map((_,i)=>i):data.groups[S.saleorModule]||[];
  return ids.filter(i=>{
    const name=data.files[i];
    return name.toLowerCase().includes(term) && (!S.hotFiles||isTest(name));
  });
}
function listFilesHtml(){
  const data=S.saleor;
  const ids=fileIds();
  const pos=ids.indexOf(S.saleorFile);
  const visible=ids.slice(0,S.saleorLimit);
  if(pos>=S.saleorLimit)visible.unshift(S.saleorFile);
  return `<div class="index-list-header"><strong>${esc(S.saleorModule==='all'?'全部文件':saleorLabels[S.saleorModule]||S.saleorModule)}</strong>
    <span class="grow"></span><span>${format(ids.length)} 项</span></div>
    <div class="index-list">${visible.map(i=>{
      const name=data.files[i];
      return btn('pick-file:'+i,icon(isTest(name)?'flask-conical':'file-code',16)+
        '<span class="pair"><strong>'+esc(filename(name))+'</strong><small>'+esc(name)+'</small></span>'+icon('chevron-right',14),'file-row '+(S.saleorFile===i?'selected':''),name);
    }).join('')||emptyPanel('search','没有匹配的文件','可清空搜索，或切换到全部模块。','smod:all','全部文件')}
    ${ids.length>S.saleorLimit?btn('more-files','再加载 '+Math.min(40,ids.length-S.saleorLimit)+' 个文件','button full soft'):''}</div>`;
}
function fileIndexPage(){
  return `<div class="index-grid">
    <section class="page-card index-files">
      <label class="file-filter">${icon('search',16)}<input id="file-filter" placeholder="按路径或文件名筛选" value="${esc(S.saleorQuery)}" autocomplete="off"></label>
      <label class="check-filter"><input type="checkbox" id="test-only" ${S.hotFiles?'checked':''}> 只看测试文件</label>
      <div id="file-list">${listFilesHtml()}</div>
    </section>
    <section class="page-card index-detail" id="file-detail">${saleorFileDetail()}</section>
  </div>`;
}
function saleorFileDetail() {
  const info=S.saleor, id=S.saleorFile, name=info.files[id];
  if(!name) return emptyPanel('file-search','请选择文件','从左侧文件索引展开静态依赖。');
  const from=info.reverse[id]||[], to=info.edges[id]||[], count=info.sizes[id];
  const filtered=from.filter(([i])=>isTest(info.files[i]));
  function links(arr,reverse){
    const groups={};
    for(const [index,line] of arr) (groups[ownerOf(info.files[index])]??=[]).push({index,line});
    return Object.entries(groups).sort((a,b)=>b[1].length-a[1].length).map(([m,list])=>
      `<details class="dep-folder"><summary>${icon('chevron-right',15)}${icon('folder',16)}${esc(saleorLabels[m]||m)}<span>${list.length}</span></summary>
      ${list.map(({index,line})=>`<div class="dep-file">
        ${btn('sfile:'+index,icon('file-code',15)+'<span>'+esc(info.files[index])+'</span>','dep-path',info.files[index])}
        ${btn('show-sfile:'+(reverse?index:id)+':'+line,'L'+line,'line-chip','查看导入语句')}</div>`).join('')}</details>`).join('')||'<p class="no-links">未提取到直接关系，动态调用和外部依赖未覆盖。</p>';
  }
  return `<div class="block-heading">${tag(saleorLabels[ownerOf(name)]||ownerOf(name),'purple','folder')}<span>${count?format(count)+' 行 · ':''}${short(info.rev)}</span></div>
    <h2>${esc(filename(name))}</h2><div class="file-path">${esc(name)}</div>
    <div class="page-actions">
      ${name.endsWith('.py')?btn('route:'+id,icon('waypoints',16)+'找入口与测试','button primary-button'):''}
      ${btn('show-sfile:'+id+':1',icon('code-xml',16)+'查看源码','button soft')}
      <a class="button ghost" href="${esc(saleorURL(id))}" target="_blank" rel="noopener noreferrer">GitHub ${icon('external-link',15)}</a>
    </div>
    ${entityFileLinks(name)}${fileFunctions(name)}
    <div class="dependency-banner">${icon('network',18)}<p>改动此文件时，先看 <b>${from.length} 个直接导入方</b>，其中 ${filtered.length} 个是测试文件。按模块展开可追踪下一层。</p></div>
    <div class="dep-groups">
      <h4>谁导入了它 <span>${from.length}</span></h4>${links(from,true)}
      <h4>它依赖哪些文件 <span>${to.length}</span></h4>${links(to,false)}
    </div>
    <div class="map-caption">${icon('info',14)}按 Python 语法树提取导入关系，包含条件导入。不能据此排除其他影响。</div>`;
}
function saleorURL(id,line=0) {
  const info=S.saleor;
  return info.source+'/blob/'+info.rev+'/'+info.files[id].split('/').map(encodeURIComponent).join('/')+(line?'#L'+line:'');
}

function entityFileLinks(file){
  const {classes,entities}=S.saleor.orm;
  const list=Object.entries(classes).filter(([,c])=>c.file===file).flatMap(([key,cl])=>{
    const owner=entities[key]?key:Object.keys(entities).find(k=>classes[k].parents.includes(key));
    if(!owner)return [];
    return [btn('dm-open:'+owner+(key===owner?'':':tree:'+key),icon(key===owner?'database':'list-tree',13)+esc(key)+(cl.abstract?' · 抽象类':''),'d-chip')];
  });
  const rules=DATA.quality.rules.filter(rule=>rule.refs.some(r=>r.file===file));
  const tests=Object.values(DATA.quality.tests).filter(t=>t.file===file);
  return (list.length?'<div class="d-section"><h3>这个文件中的实体与父类</h3><div class="d-flex">'+list.join('')+'</div></div>':'')+
    (rules.length?btn('dm-standards:rules',icon('list-checks',15)+'该文件关联 '+rules.length+' 条项目检查','action-path'):'')+
    (tests.length?'<div class="d-section domain-pane"><h3>已收录的测试</h3>'+tests.map(t=>testDefinition(t.id,false,true)).join('')+'</div>':'');
}
