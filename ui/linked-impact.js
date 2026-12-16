function stepDrill(c,id){
  if(!c.steps.includes(id))return '';
  return `<div class="section-cut"><h3>查看固定版本中的这一步 <small class="mono">${short(DATA.project.pin)}</small></h3>
    <div class="d-flex drill-links">${lensTabs.slice(1).map(([tab,title])=>btn('chain:'+c.id+':'+id+':'+tab,title+icon('arrow-up-right',12),'d-chip')).join('')}</div></div>`;
}
function linkedImpactPanel(item){
  if(!item?.links?.length)return '';
  const kinds={branch:'业务分支',api:'接口参数',field:'实体字段',validation:'校验逻辑',meta:'模型配置',migration:'迁移',tx:'事务边界',lock:'锁实现',test:'测试',rule:'项目规则'};
  const rows=item.links.map((ref,i)=>{
    const [model,field]=ref.field?.split('.')||[];
    const byTable=ref.entity&&schemaOf(ref.entity),entry=ref.steps[0];
    const buttons=[];
    if(model)buttons.push(btn('dm-open:'+model+':fields:'+field,'查看属性','text-link'));
    if(ref.table)buttons.push(btn('dm-open:'+(byTable?ref.entity:model)+':db:'+(ref.column||''),icon('database',13)+esc(ref.table)+(ref.column?'.'+esc(ref.column):''),'text-link'));
    if(ref.path&&entry)buttons.push(btn('chain:'+entry.chain+':'+entry.id+':tx~'+ref.path+'~'+ref.group+'~'+(ref.lock??''),icon('lock',13)+'查看事务与锁','text-link'));
    if(ref.kind==='branch'&&entry)buttons.push(btn('chain:'+entry.chain+':'+entry.id+':branch~'+ref.branch,icon('git-branch',13)+'查看分支和触发条件','text-link'));
    if(ref.kind==='api'&&entry)buttons.push(btn('chain:'+entry.chain+':'+entry.id+':api','入口和参数','text-link'));
    if(ref.kind==='rule')buttons.push(btn('dm-standards:rules','查看规则','text-link'));
    const sourceFile=incoming.files[item.fileIndex],source=item.side==='before'?sourceFile.old:sourceFile.next;
    const link=btn('show-sfile:'+S.saleor.keys.get(source)+':'+ref.line,esc(ref.title)+' · L'+ref.line+icon('arrow-up-right',12),'text-link');
    const values=(ref.deltas||[]).map(v=>effectPair(v.key,v.before,v.after)).join('');
    const via=ref.kind==='branch'?'~via~'+ref.branch:'';
    const tests=ref.steps.map(({chain,id})=>btn('chain:'+chain+':'+id+':tests'+via,icon('flask-conical',13)+esc(getChain(chain).title)+' · '+esc(businessSteps[id].label),'d-chip')).join('');
    return `<div class="linked-evidence"><div class="d-flex">${tag(kinds[ref.kind],'purple')}${link}</div>
      ${buttons.length?'<div class="d-flex">'+buttons.join('')+'</div>':''}
      ${(ref.incoming||[]).map(e=>'<p class="d-note">'+esc(e.when)+' · '+esc(e.signal)+'</p>').join('')}
      ${values}${tests?'<div class="d-flex">'+tests+'</div>':''}</div>`;
  });
  const commands=item.checks||[];
  const more=rows.length>2?'<details class="d-fold"><summary>其余 '+(rows.length-2)+' 处关联'+icon('chevron-down',13)+'</summary><div>'+rows.slice(2).join('')+'</div></details>':'';
  const migration=item.links.some(r=>r.kind==='meta'||r.kind==='field')?
    '<p class="d-note">核对迁移文件、数据库现有值和接口兼容性。字段长度收紧时，应补查新上限及超出上限一个字符的输入。</p>':'';
  return `<div class="impact-linked"><h3>关联定义与复核位置</h3>${rows.slice(0,2).join('')}${more}${migration}${hasNameProof()?nameReport(true):''}
    ${commands.length?`<details class="d-fold"><summary>建议复跑 · ${commands.length} 个测试函数 ${icon('chevron-down',14)}</summary><div>
      <p class="d-note">按关联步骤和链路整理。需要在新版本执行，旧记录仅供定位。</p>
      ${commands.map(check=>'<p>'+esc(check.title)+'</p><pre class="d-code">'+esc(check.command)+'</pre>').join('')}</div></details>`:''}
    </div>`;
}

function openNameExample(){
  const files=parseUnifiedPatch(DATA.fieldExample);
  const result=linkDomainPatch(DATA.project,S.saleor,DATA,files,mapPatch(DATA.project,S.saleor,files));
  incoming={files,result,source:'entity',label:'示例补丁 · 调整商品名称长度',fingerprint:DATA.nameProof.patchHash,
    gitId:null,at:new Date().toISOString(),range:'all',focus:0,selected:0,limit:35,notes:{}};
  updatePatchNotes(incoming,{});refreshSuggestions(incoming);
}
function hasNameProof(){
  return matchesExperiment(DATA.project,incoming,DATA.nameProof);
}
function impactReason(item){
  return hasNameProof()?'已实测商品名称的输入和写入结果。已有长名称的迁移、更新商品及其他调用方仍需复核。':item.reason;
}
function patchEvidenceTag(){
  return hasNameProof()?tag('已实测名称边界','blue','activity'):tag('尚未验证','neutral','circle-minus');
}
function nameReport(compare){
  const p=DATA.nameProof,before=p.before,after=p.after;
  const label=t=>t.saved?'已写入':t.errors.map(e=>e.code).join('、');
  const data=before.cases.map((b,i)=>{
    const a=after.cases[i];
    return `<tr class="${compare&&a.saved!==b.saved?'outcome-changed':''}"><td>${esc(b.label)}</td><td>${esc(label(b))}</td>${compare?'<td>'+esc(label(a))+'</td>':''}</tr>`;
  }).join('');
  return `<div class="probe-result"><div class="d-flex"><b>productCreate 接口实测</b>${tag('PostgreSQL '+esc(before.postgres),'teal')}</div>
    <p>${compare?'输入 121 个字，原版写入成功，改动后返回 INVALID。仅收紧模型，迁移和表列上限均仍为 '+after.tableLimit+'。':'省略名称、传 null 或空字符串会返回 REQUIRED。单个空格能写入数据库，若业务要求有可见字符，还需增加校验。'}</p>
    <details class="d-fold"><summary>${icon('flask-conical',15)}查看 ${before.cases.length} 组请求和写入结果${icon('chevron-down',14)}</summary><div>
      <table class="probe-table"><thead><tr><th>传入名称</th><th>${compare?'修改前':'当前快照'}</th>${compare?'<th>修改后</th>':''}</tr></thead><tbody>${data}</tbody></table>
      <p class="d-note">在隔离 PostgreSQL 完整迁移后，使用授权员工、有效商品类型和固定 slug，另测一组自动生成 slug。Django 测试客户端经过 GraphQL，每次对照返回值和表内记录。商品创建通知使用模拟。</p>
      <p class="d-note">记录对应 ${short(p.pin)} 和示例补丁 ${short(p.patchHash)}。仅覆盖名称边界，未验证其他输入或下游订阅方。</p>
      ${btn('dm-name-report',icon('download',13)+'下载两版实测记录','text-link')}</div></details>
    ${compare?'':btn(incoming&&incoming.source!=='entity'?'dialog:intake':'saleor-mode:example:product-name',icon('git-compare',14)+'审查示例 · 名称上限改为 120','text-link')}</div>`;
}
