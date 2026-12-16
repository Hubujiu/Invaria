const testRuns=DATA.qualityRuns,qualityMap=DATA.quality;
function runHistory(item){
  return [...(testRuns.history||[]).map(run=>{
    const failure=run.failures.find(f=>f.node===item.node);
    return failure?.status||(!run.errors&&!run.skipped&&run.total===testRuns.total?'pass':'missing');
  }),item.status];
}
function varyingCase(item){
  const outcomes=runHistory(item);
  return outcomes.includes('pass')&&outcomes.some(s=>s==='fail'||s==='error');
}
function testTone(ids){
  const records=ids.map(id=>testRuns.cases[id]).filter(Boolean);
  if(records.some(r=>r.failed||r.errors))return 'failed';
  if(records.some(r=>r.items.some(varyingCase)))return 'unstable';
  return records.length&&records.length===ids.length&&records.every(r=>r.status==='pass')?'passed':'unrun';
}
function testChip(ids){
  const summary={failed:['有失败','red'],passed:['通过','teal'],unstable:['复跑有波动','orange'],unrun:['未完全验证','neutral']};
  return tag(...summary[testTone(ids)]);
}
const statusName={pass:'通过',fail:'失败',skip:'跳过',error:'运行错误',missing:'未知'};
function caseIssue(id,item){
  const run=runHistory(item);
  const t=qualityMap.tests[id],bad=item.problem;
  const p=item.node.indexOf('['),part=p===-1?'':item.node.slice(p);
  const checks=run.map((s,i)=>'<span class="test-state '+s+'">'+(i+1)+' · '+statusName[s]+'</span>').join('');
  return `<div class="case-item"><div class="d-flex">${part?'<b class="mono">'+esc(part)+'</b>':''}${checks}${varyingCase(item)?tag('复跑有波动','orange'):''}</div>
    ${bad?(item.line?btn('show-sfile:'+S.saleor.keys.get(t.file)+':'+item.line,esc(bad)+icon('arrow-up-right',12),'test-failure'):'<p class="test-failure">'+esc(bad)+'</p>'):''}</div>`;
}
function linkedTests(id){
  return projectChains.flatMap(c=>{
    const q=qualityMap.chains[c.id];
    const steps=c.steps.filter(node=>q.steps[node].tests.includes(id));
    if(!steps.length&&q.tests.includes(id))return [btn('chain:'+c.id+':'+c.steps[0]+':tests',esc(c.title)+icon('arrow-up-right',12),'d-chip')];
    return steps.map(node=>btn('chain:'+c.id+':'+node+':tests',esc(c.title)+' · '+esc(businessSteps[node].label)+icon('arrow-up-right',12),'d-chip'));
  }).join('');
}
function testDefinition(id,expanded=false,backlinks=false){
  const test=qualityMap.tests[id],run=testRuns.cases[id];
  const tone=testTone([id]);
  return `<details class="d-fold test-definition" ${expanded?'open':''}><summary>${tag(esc(test.kind),test.kind==='端到端'?'purple':'blue')}<b>${esc(test.title)}</b>${testChip([id])}${icon('chevron-down',14)}</summary><div>
    <p>${esc(test.summary)}</p>${run?run.items.map(item=>caseIssue(id,item)).join(''):'<p>尚未运行此定义。</p>'}
    ${tone==='failed'||tone==='unstable'?btn('dm-standards:runs','查看各轮失败记录'+icon('arrow-up-right',12),'text-link'):''}
    ${originRows([{file:test.file,line:test.line,label:test.name}])}
    ${originFold(test.refs,'断言与关键步骤')}
    <details class="cmd-fold"><summary>显示原仓库命令</summary><pre class="d-code">${esc(test.command)}</pre></details>
    ${backlinks?'<div class="d-flex">'+linkedTests(id)+'</div>':''}</div></details>`;
}
function observedBranches(c){
  if(c.id!=='checkout')return '';
  const groups=checkoutChoices(businessSelection(c).id);
  return `<div class="d-section"><h3>这一分支的实测请求</h3>
    <p class="d-note">${groups?'在这个节点重放 checkoutComplete，核对返回值和提交结果。使用独立 PostgreSQL 和模拟支付。':'已收录的请求没有经过这个分支。下方列出关联步骤的测试。'}</p>${groups}</div>`;
}
function stepTests(c,id){
  const q=qualityMap.chains[c.id],step=q.steps[id],endToEnd=q.tests.filter(t=>qualityMap.tests[t].kind==='端到端');
  const tests=step.tests.filter(t=>!endToEnd.includes(t));
  const extra=q.tests.filter(t=>!step.tests.includes(t)&&!endToEnd.includes(t));
  const shown=tests.length?tests:step.tests;
  return `${observedBranches(c)}<div class="d-intro">
    <div class="d-flex"><b>本步如何验证</b>${testChip(step.tests)}</div><p>${esc(step.summary)}</p>
    ${step.gap?'<div class="test-gap">'+icon('info',15)+'<span>'+esc(step.gap)+'</span></div>':''}</div>
    <div class="d-section"><div class="d-flex"><h3>整条链路</h3>${endToEnd.length?testChip(endToEnd):tag('未收录完整端到端用例')}</div>
      <p>${esc(q.summary)}</p>${endToEnd.map(t=>testDefinition(t)).join('')}</div>
    <div class="d-section"><h3>本步关联用例 · ${step.tests.length} 项</h3>
      ${shown.map(t=>testDefinition(t)).join('')}${step.tests.some(t=>endToEnd.includes(t))&&tests.length?'<p class="d-note">还包含上方的端到端用例。</p>':''}</div>
    ${extra.length?'<div class="d-section"><h3>链路补充验证</h3>'+extra.map(t=>testDefinition(t)).join('')+'</div>':''}
    ${id==='productInput'?nameReport(false):''}
    <div class="d-section"><h3>项目级检查</h3><p class="d-note">${esc(testRuns.engine)}。记录对应 ${short(testRuns.pin)} 的选定用例。端到端用例通过进程内 Django 客户端访问 GraphQL，外部依赖有模拟。</p>
    ${lintByStep(id)}
    <div class="d-flex">${btn('dm-standards:rules',icon('list-checks',14)+'Lint 与静态检查','button ghost')}${btn('dm-standards:runs','全部运行记录'+icon('arrow-up-right',13),'text-link')}</div></div>`;
}
function standardsPage(){
  const tabs=[['runs','运行记录','activity'],['coverage','按链路查看','workflow'],['rules','Lint 与静态检查','list-checks']];
  return pageFrame(heading('测试与规则','区分已执行的测试、尚未验证的行为和仓库配置的检查。',btn('dm-export-tests',icon('download',15)+'下载测试记录','button ghost'))+
    `<div class="d-flex quality-controls">${menuTabs(tabs,lens.rule,'dm-rules','质量证据')}<span class="grow"></span>${tag(short(testRuns.pin),'neutral','git-commit-horizontal')}</div>
    <section class="quality-dashboard">${lens.rule==='rules'?lintCatalog():lens.rule==='coverage'?testCoverage():testHistory()}</section>`);
}
const lintNames={
  ASYNC:'异步调用',B:'常见编程错误',C:'集合与推导式',D:'文档字符串',DTZ:'时区与日期',E:'代码风格',
  F:'名称与导入',FURB:'简化表达式',G:'日志格式',I:'导入顺序',ISC:'字符串拼接',LOG:'日志调用',
  PGH:'屏蔽检查与异常',PIE:'冗余代码',PT:'pytest 测试写法',PYI:'类型存根',RET:'返回值',T:'调试输出',
  UP:'Python 版本兼容',W:'空白与格式'
};
function lintByStep(id){
  if(!DATA.lintSteps.includes(id))return '';
  const report=DATA.lintRun,path=businessSteps[id].file;
  const problems=report.issues.filter(issue=>issue.path===path);
  const check=problems.length?'报告 '+problems.length+' 项':'未报告问题';
  const style=report.unformatted.includes(path)?'需要格式化':'格式通过';
  return `<p class="d-note">本步实现文件 <code>${esc(filename(path))}</code> 已用 Ruff ${esc(report.version)} 检查，${check}，${style}。文件检查无法验证业务分支。</p>`;
}
function ruleResults(input=''){
  const r=DATA.lintRun,needle=input.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const found=(...parts)=>needle.every(term=>parts.join(' ').toLowerCase().includes(term));
  const ignored=r.ignored.filter(v=>found('忽略',v.code,v.reason,lintNames[v.code.match(/^[A-Z]+/)[0]]));
  const groups=new Map();
  for(const [code,name] of Object.entries(r.enabled)){
    const prefix=code.match(/^[A-Z]+/)[0],group=lintNames[prefix]||prefix;
    if(!found('启用',group,code,name))continue;
    if(!groups.has(group))groups.set(group,[]);
    groups.get(group).push([code,name]);
  }
  if(!groups.size&&!ignored.length)return '<p class="d-note">没有匹配的 Ruff 规则。可搜索编号、英文名称或类别。</p>';
  const active=[...groups].map(([group,items])=>`<details class="d-fold" ${needle.length?'open':''}>
    <summary><b>${esc(group)}</b><small>启用 ${items.length} 条</small>${icon('chevron-down',12)}</summary>
    <div>${items.map(([code,name])=>'<div class="d-flex"><code>'+esc(code)+'</code><span>'+esc(name)+'</span></div>').join('')}</div></details>`).join('');
  const excluded=ignored.length?`<details class="d-fold" ${needle.length?'open':''}><summary><b>明确忽略</b><small>${ignored.length} 条</small>${icon('chevron-down',12)}</summary>
    <div>${originRows(ignored.map(v=>({file:'pyproject.toml',line:v.line,label:v.code+' · '+v.reason})))}</div></details>`:'';
  return excluded+active;
}
function lintExecution(){
  const r=DATA.lintRun,count=Object.keys(r.enabled).length;
  const problems=[...r.issues.map(v=>({file:v.path,line:v.line,label:v.rule})),...r.unformatted.map(file=>({file,line:1,label:'需要格式化'}))];
  return `<div class="panel-paper quality-page">
    <div class="d-flex"><h2>Ruff 实测</h2>${tag('v'+esc(r.version),'neutral')}${tag(r.issues.length+' 项报告 · '+r.unformatted.length+' 个文件需要格式化',problems.length?'orange':'teal')}
      <span class="grow"></span>${btn('dm-lint-report',icon('download',13)+'下载检查记录','text-link')}</div>
    <p>按提交钩子固定的版本，检查 ${format(r.fileCount)} 个跟踪的 Python 文件。启用 ${count} 条规则，配置明确忽略 ${r.ignored.length} 条。</p>
    <p class="d-note">${when(r.at)} · 已排除 .semgrep/ 和 vendored/。在固定提交副本上运行 ruff check --no-fix 和 ruff format --check，未改写源码。</p>
    ${problems.length?originRows(problems):''}
    <details class="d-fold"><summary>${icon('search',15)}<b>查规则与忽略原因</b><small>编号、名称或类别</small>${icon('chevron-down',13)}</summary><div>
      ${pgSearch('lint-query','F401、E501、日志、pytest','')}
      <div id="lint-results">${ruleResults()}</div>${originRows([{file:'pyproject.toml',line:279,label:'启用的规则组'},{file:'.pre-commit-config.yaml',line:18,label:'Ruff 版本与提交钩子'}])}
    </div></details></div>`;
}
function lintCatalog(){
  const rules=qualityMap.rules;
  return lintExecution()+`<div class="panel-paper quality-page"><h2>仓库中的 ${rules.length} 项检查</h2>
    <p class="d-note">提取自当前提交的钩子、工作流、配置和规则文件。下面列出各项检查的触发方式与命令。Ruff 的结果见上方，其余工具仅核对了配置或规则定义。部分命令会改写文件。</p>
    ${rules.map(r=>`<details class="d-fold"><summary>${tag(esc(r.kind),'blue')}<b>${esc(r.title)}</b>${icon('chevron-down',14)}</summary><div>
      <p>${esc(r.summary)}</p>${r.command?'<pre class="d-code">'+esc(r.command)+'</pre>':''}${originRows(r.refs,true)}</div></details>`).join('')}</div>`;
}
function testCoverage(){
  return `<div class="panel-paper quality-page"><h2>功能链路和测试的对应关系</h2>
    <p class="d-note">同一条用例可关联多个步骤。这里按业务场景整理，不能据此推断代码覆盖率。</p>
    ${projectChains.map(c=>{
      const q=qualityMap.chains[c.id],tests=[...new Set([...q.tests,...Object.values(q.steps).flatMap(s=>s.tests)])];
      const e2e=q.tests.filter(t=>qualityMap.tests[t].kind==='端到端');
      return `<details class="d-fold"><summary>${icon(c.icon,16)}<b>${esc(c.title)}</b>${tag(e2e.length?'有端到端':'分步验证',e2e.length?'purple':'neutral')}<small>${tests.length} 个测试函数</small>${testChip(tests)}${icon('chevron-down',14)}</summary>
        <div><p>${esc(q.summary)}</p>${c.steps.map(id=>btn('chain:'+c.id+':'+id+':tests',`<span>${esc(businessSteps[id].label)}<small>${esc(q.steps[id].summary)}</small></span>${testChip(q.steps[id].tests)}${icon('chevron-right',14)}`,'d-line')).join('')}</div></details>`;
    }).join('')}</div>`;
}
function orderingTrials(){
  const proof=DATA.orderingProof;
  const count=rows=>{
    const passed=rows.filter(r=>r.status==='pass').length;
    return tag(passed+' / '+rows.length,passed===rows.length?'teal':'red');
  };
  const table=Object.entries(proof.cases).filter(([key])=>!key.startsWith('added-')).map(([key,rows])=>{
    const [stamp,order]=key.split('-');
    return `<tr><td>${stamp==='tied'?'相同':'相差 1 微秒'}</td><td>${order==='forward'?'升序':'降序'}</td>
      <td>${count(rows)}</td><td>${count(proof.cases['added-'+key])}</td></tr>`;
  }).join('');
  const failures=Object.values(proof.cases).flat().filter(r=>r.status==='fail').map(r=>{
    const test=qualityMap.tests[r.id],param=r.node.match(/\[.*\]$/)?.[0]||'';
    return btn('show-sfile:'+S.saleor.keys.get(test.file)+':'+r.line,
      esc(test.title+param)+'<small>'+esc(r.problem)+'</small>','run-problem');
  }).join('');
  return `<div class="d-section ordering-trials">
    <h3>为什么同一用例会有不同结果</h3>
    <p>购物车行和订单行按创建时间、主键排序。用例按返回位置识别商品或请求履约数量。先控制 5 项用例的前两行，再单独控制购物车追加的两行。原查询、业务代码和断言保持不变。</p>
    <table class="probe-table"><thead><tr><th>两行创建时间</th><th>按准备顺序分配 UUID</th><th>首次通过数</th><th>追加通过数</th></tr></thead><tbody>${table}</tbody></table>
    <p>两行时间相同且 UUID 降序时，购物车首次返回的商品顺序为 2、1。单独让追加的两行逆序，返回顺序为 1、2、4、3，分别触发第 142 和 181 行的断言。履约用例按位置请求 3 件、2 件，实际读到 2 件、3 件。</p>
    <p class="d-note">这 24 次对照单独计数。实验复现了触发条件，历史各轮缺少完整的时间和主键记录，无法逐次归因，也不能据此认定线上故障。</p>
    <details class="d-fold"><summary>对照实验的失败位置${icon('chevron-down',13)}</summary><div>${failures}</div></details>
    ${originFold(domain.sortingEvidence,'构造数据、排序与请求位置')}
    <div class="d-flex">${tag(esc(proof.engine),'neutral')}${btn('dm-export-ordering',icon('download',13)+'下载对照实验记录','text-link')}</div>
  </div>`;
}
function testHistory(){
  const q=testRuns,tests=Object.keys(qualityMap.tests);
  const volatile=tests.filter(id=>q.cases[id]?.items.some(varyingCase));
  const rows=[...(q.history||[]),q],latest=rows.length-1;
  const issues=tests.filter(id=>q.cases[id]?.status!=='pass'||volatile.includes(id));
  const variants=volatile.reduce((n,id)=>n+q.cases[id].items.filter(varyingCase).length,0);
  const e2e=tests.filter(t=>qualityMap.tests[t].kind==='端到端');
  return `<div class="panel-paper quality-page">
    <h2>最近一轮通过 ${q.passed} 项，失败 ${q.failed} 项</h2>
    <p>选取 ${q.functions} 个测试函数，展开为 ${q.total} 项。端到端用例通过 ${e2e.filter(id=>q.cases[id]?.status==='pass').length} / ${e2e.length}。${q.skipped} 项跳过，${q.errors} 项运行错误。</p>
    <div class="run-history">${rows.map((run,i)=>`<details class="run-tile"><summary>第 ${i+1} 轮${run.clock?' · '+esc(run.clock.platform):''} <small>${when(run.at)}</small><strong>${run.passed} / ${run.total} 通过</strong><span class="${run.passed===run.total?'all-passed':''}">${run.failed} 项失败 ${icon('chevron-down',12)}</span></summary>
      <div>${run.passed===run.total?'<p class="d-note">本轮全部通过。</p>':''}${(i===latest?Object.entries(q.cases).flatMap(([id,v])=>v.items.filter(s=>s.status!=='pass').map(s=>({...s,id}))):run.failures).map(t=>{
        const d=qualityMap.tests[t.id];
        return btn('show-sfile:'+S.saleor.keys.get(d.file)+':'+(t.line||d.line),esc(d.title)+'<small>'+esc(t.problem)+'</small>','run-problem');
      }).join('')}</div></details>`).join('')}</div>
    <p class="d-note">${esc(q.engine)} · ${format(q.migrations)} 次迁移。每轮使用独立数据库，端到端请求通过 Django 测试客户端，支付等外部依赖使用模拟。未连生产服务。</p>
    <div class="d-section"><h3>需要复核 · ${variants} 个测试项在不同轮次结果有变化</h3>
      ${issues.length?issues.map(t=>testDefinition(t,false,true)).join(''):'<p>当前收录记录未见失败或结果波动。</p>'}
    </div>
    ${orderingTrials()}
    <div class="d-section"><h3>端到端用例</h3>${e2e.map(t=>testDefinition(t,false,true)).join('')}</div>
    <details class="d-fold"><summary>全部 ${tests.length} 个测试函数${icon('chevron-down',14)}</summary><div>${tests.map(t=>testDefinition(t,false,true)).join('')}</div></details>
    <p class="d-note">执行记录仅对应当前固定提交。所列命令用于定位仓库原用例，复现实测环境请参照随附的 prove-quality.py。</p>
  </div>`;
}
