// One historical change from Saleor. Matrix values are recorded ORM measurements.
let quantities=[2,2];
const caseInfo=()=>DATA.saleorCase;
function changePage() {
  const c=caseInfo();
  const actions=btn('dialog:saleorDiff',icon('code-xml',16)+'代码差异','button ghost')+
    btn('dialog:saleorEvidence',icon('flask-conical',16)+'验证证据','button primary-button');
  const inbound=S.saleor.reverse[S.saleor.keys.get(c.path)]||[];
  const testCount=inbound.filter(([id])=>isTest(S.saleor.files[id])).length;
  const ids=['saleor/graphql/order/utils.py',c.path];
  const stops=[
    ['订单检查商品行','validate_order_lines',0,193,'shopping-bag','blue'],
    ['仓库检查单件商品','check_stock_and_preorder_quantity',1,88,'warehouse','purple'],
    ['核对申请数量','check_stock_quantity',1,134,'list-checks','teal'],
    ['计算可用库存','_get_available_quantity',1,48,'database','purple']
  ];
  return `<div class="page-scroll saleor-page"><div class="page-wrap wide-wrap">
    ${btn('audit:stock:'+B.matrixChain,icon('arrow-left',15)+'返回库存变更审查','text-link matrix-back')}
    ${pageHeader('修正多仓库存少算的问题',
      '<span class="inline-stat">'+icon('git-commit-horizontal',15)+short(c.base)+' → '+short(c.commit)+'</span><span class="mid-dot"></span>2 个文件 <span class="diff-count"><b>+62</b><em>−6</em></span>',actions,tag('Saleor #19876','purple','git-pull-request'))}
    <div class="case-grid">
      <section class="page-card change-model">
        <div class="eyebrow">${icon('warehouse',17)} 业务规则</div>
        <h2>两个仓库各有 2 件，为什么买不了 3 件？</h2>
        <p>同一种商品分放在不同仓库。即使两处余量相同，也要分别计入可用库存。</p>
        <div id="quantity-board">${quantityBoard()}</div>
        <div class="case-presets">
          ${btn('preset:2:2','同量 2 + 2','scenario-link')}
          ${btn('preset:2:1','不同量 2 + 1','scenario-link')}
          <span class="grow"></span>${btn('dialog:saleorEvidence','全部 49 组'+icon('chevron-right',14),'text-link')}
        </div>
        <div class="learning-note">${icon('lightbulb',16)}<p>旧查询按数量去重。新查询先分别计算各仓可用量，再求和。上图读取实际测量记录，可以调节两个仓库的件数。</p></div>
      </section>
      <div class="case-stack">
        <section class="page-card">
          <div class="block-heading"><h3>${icon('flask-conical',17)}回归检查</h3>${tag('隔离实测','teal')}</div>
          <div class="case-checks">
            <div><span>新增用例</span><span>修复前</span><span>修复后</span></div>
            ${c.cases.map(x=>`<div><span>库存 ${x.stock.join(' + ')}</span>${['before','after'].map(k=>`<span>${checkIcon(x[k].status,16)}${x[k].observed} 件</span>`).join('')}</div>`).join('')}
          </div>
          <p class="scope-text">Django + SQLite · 使用原函数与测试体。仅限双仓、无分配和无预留的条件。</p>
          ${btn('dialog:saleorEvidence','查看 SQL 与执行范围'+icon('arrow-right',14),'text-link')}
        </section>
        <section class="page-card">
          <div class="block-heading"><h3>${icon('network',17)}可能影响谁？</h3>${tag('静态分析','blue')}</div>
          <p>有 ${inbound.length} 个文件导入了库存可用量模块，其中 ${testCount} 个是测试文件。先检查订单行校验这条路径。</p>
          <div class="symbol-path">
            ${stops.map(([title,fn,idx,line,i,c])=>btn('show-sfile:'+S.saleor.keys.get(ids[idx])+':'+line,
              tile(i,c,16)+`<span class="pair"><strong>${title}</strong><small>${fn}</small></span>${icon('chevron-right',14)}`,'symbol-step')).join('')}
          </div>
          ${btn('dialog:saleorImpact','展开其他导入方'+icon('chevron-right',14),'text-link')}
        </section>
      </div>
    </div>
    <div class="map-caption">${icon('info',14)}复盘历史提交 ${short(c.commit)}，依赖索引使用快照 ${short(S.saleor.rev)}。这三个业务源文件在两版之间内容一致。
    <a href="${S.saleor.source}/commit/${c.commit}" target="_blank" rel="noopener noreferrer">查看原提交 ${icon('external-link',13)}</a></div>
  </div></div>`;
}
function quantityBoard(){
  const c=caseInfo(), [a,b]=quantities;
  const total=a+b, before=c.matrix.before[7*a+b], after=c.matrix.after[7*a+b];
  const source=quantities.map((qty,i)=>`<div class="warehouse-box">
    <div>${icon('warehouse',18)}仓库 ${i?'B':'A'}</div>
    <div class="warehouse-units">${Array.from({length:6},(_,j)=>icon('package',19,j<qty?'stocked':'vacant')).join('')}</div>
    <div class="step-counter">
      ${btn('adjust:'+i+':-1',icon('minus',15),'icon-btn','减少仓库 '+(i?'B':'A')+' 库存',qty===0?'disabled':'')}
      <b>${qty} 件</b>
      ${btn('adjust:'+i+':1',icon('plus',15),'icon-btn','增加仓库 '+(i?'B':'A')+' 库存',qty===6?'disabled':'')}
    </div>
  </div>`).join('');
  return `<div class="measurement">
    <div class="stock-inputs">${source}</div>
    <div class="total-stock">${icon('layers',16)} 实有 <strong>${total} 件</strong><i></i>客户申请 3 件</div>
    <div class="comparison">
      ${[[before,'修复前'],[after,'修复后']].map(([qty,label])=>`<div class="stock-outcome ${qty===total?'good':'bad'}">
        <span>${label}</span><div><b>${qty}</b> 件可用</div>
        <small>${icon(qty===total?'circle-check':'circle-x',15)}${qty<3?'拒绝订单':'可接受订单'}${qty!==total?' · 少算 '+(total-qty)+' 件':''}</small>
      </div>`).join('')}
    </div>
  </div>`;
}
function saleorDiffDialog(){
  const c=caseInfo();
  return modal('Saleor #19876 · 代码差异',`<div class="compare-head"><code>${short(c.base)}</code>${icon('arrow-right',15)}<code>${short(c.commit)}</code><span class="diff-count"><b>+62</b><em>−6</em></span></div>
    <div class="change-summary"><h3>按仓库计算可用量，再汇总</h3><p>移除对数量值的去重，并增加同量与不同量两类回归用例。</p></div>
    ${diffHtml(c.diff)}`,
    btn('dialog:saleorImpact','查看影响','button ghost')+'<span class="grow"></span>'+btn('dialog:saleorEvidence','查看实测'+icon('arrow-right',15),'button primary-button'),'wide','git-compare');
}
function saleorEvidenceDialog(){
  const c=caseInfo();
  const matrix=`<div class="matrix">${['A / B',0,1,2,3,4,5,6].map(n=>'<span>'+n+'</span>').join('')}${Array.from({length:7},(_,i)=>
    '<span>'+i+'</span>'+Array.from({length:7},(_,j)=>{
      const n=i*7+j, b=c.matrix.before[n], a=c.matrix.after[n];
      return btn('cell:'+i+':'+j, b===a?''+a:b+'→'+a,b===a?'ok':'diff','仓库 A '+i+' 件，B '+j+' 件，修复前 '+b+' 件，修复后 '+a+' 件');
    }).join('')).join('')}</div>`;
  return modal('隔离回归检查 · Saleor #19876',`<div class="block-heading"><h2>相同余量也必须分别计入</h2>${tag('2 / 2 用例通过','green')}</div>
    <p>使用修复提交新增的 2 个参数化用例，对照修改前后的聚合函数。仓库各有 2 件时，旧查询会拒绝一笔购买 3 件的订单。</p>
    ${section('扩展检查 · 两仓各 0 至 6 件',matrix+'<div class="subtle-note">共 49 组额外输入。橙色显示发生变化的读数，点击任一格查看该组库存。订单准入标识按购买 3 件与实测库存比较。</div>')}
    ${section('执行与限制',`<dl class="contract">
      <dt>提交</dt><dd class="mono">${short(c.base)} → ${short(c.commit)}</dd>
      <dt>运行时间</dt><dd>${new Date(c.at).toLocaleString('zh-CN')}</dd>
      <dt>环境</dt><dd>Python ${c.python} · Django ${c.django} · SQLite ${c.sqlite}</dd>
      <dt>真实代码</dt><dd>读取固定 Git 对象，执行原聚合、库存校验函数及测试体。</dd>
      <dt>替代范围</dt><dd>两条合格库存记录和最小数据模型，未覆盖真实渠道过滤、分配、预留、完整应用与 PostgreSQL 行为。</dd>
    </dl>`)}
    ${btn('show-sfile:'+S.saleor.keys.get(c.testPath)+':'+c.testLine,icon('file-code',16)+'打开上游回归测试'+icon('chevron-right',15),'simple-row')}
    ${rawDetails(c.cases[1].before.sql,'修复前生成的 SQL')+rawDetails(c.cases[1].after.sql,'修复后生成的 SQL')}
    ${rawDetails({...c,diff:undefined},'运行记录与 Git 对象指纹')}`,
    btn('export-case',icon('download',15)+'导出记录','button ghost')+'<span class="grow"></span>'+
      btn('close','返回','button primary-button'),'medium','flask-conical');
}
function saleorImpactDialog(){
  const info=S.saleor, idx=info.keys.get(caseInfo().path), inbound=info.reverse[idx]||[];
  return modal('库存可用量 · 导入关系',`<p>这里只列出直接导入文件。导入同一个模块的代码可能调用不同函数，不能据此认定所有文件都会改变行为。</p>
    ${section('可追踪的调用路径',`<div class="learning-note">${icon('route',17)}<p>订单行校验通过单件库存校验调用聚合函数。结账入口还会调用独立的批量校验方法，需另行确认影响。</p></div>`)}
    ${section('直接导入方 · '+inbound.length,inbound.map(([i,line])=>btn('show-sfile:'+i+':'+line,
      icon(isTest(info.files[i])?'flask-conical':'file-code',16)+'<span>'+esc(info.files[i])+':'+line+'</span>'+icon('chevron-right',14),'source-link')).join(''))}`,
      btn('sfile:'+idx,'继续追踪依赖'+icon('arrow-right',15),'button primary-button'),'medium','network');
}
