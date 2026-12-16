// UI state is independent of the immutable reports and pure check functions.
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
})[c]);
const icon = (name,size = 17,extra = '') => {
  if (!ICONS[name]) console.warn('Missing icon',name);
  return `<svg aria-hidden="true" class="ic ${extra}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ''}</svg>`;
};
const btn = (a,html,cls='',title='',attrs='') => `<button type="button" class="${cls}" data-act="${esc(a)}" ${title ? 'title="'+esc(title)+'" aria-label="'+esc(title)+'"' : ''} ${attrs}>${html}</button>`;
const ib = (a,i,title,cls='',size=17) => btn(a,icon(i,size),'icon-btn '+cls,title);
const tile = (i,c='purple',size=21) => `<span class="tile ${c}">${icon(i,size)}</span>`;
const tag = (t,c='neutral',i='') => `<span class="tag ${c}">${i ? icon(i,14) : ''}${t}</span>`;
const dot = c => `<span class="dot ${c}"></span>`;
const kbd = t => `<kbd>${t}</kbd>`;
const format = n => Number(n).toLocaleString('en-US');
const when = time => new Date(time).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const filename = name => name.split('/').at(-1);
const short = hash => hash?.slice(0,7) || '—';
const token = $('meta[name=invaria]').content;
const live = token !== 'offline';
const revisions = DATA.revisions;
const meta = {
  risk:{ title:'减少库存预占时的重复查询', summary:'减少下单时的库存查询次数', key:'减少读取', desc:'将扣减依据移到事务外读取。两个订单可能拿到相同的余额。', scenario:'race' },
  fixed:{ title:'修复并发下单时的库存超卖', summary:'写入时判断余量并原子扣减', key:'原子扣减', desc:'把库存条件交给数据库，在一次写入中完成检查和扣减。', scenario:'race' },
  payment:{ title:'调整订单的支付条件', summary:'为未取消的订单开放支付', key:'支付回归', desc:'缺货订单也可能出现支付入口，需验证拒绝分支。', scenario:'empty' },
  criteria:{ title:'调整库存预占的验收标准', summary:'仅检查余额是否非负', key:'规则变更', desc:'移除了成功总量与实际扣减量的关联。即使检查全绿，仍需审查验收标准。', scenario:'race' },
  base:{ title:'库存预占基线', summary:'在事务中重新读取库存', key:'稳定基线', desc:'先取得写入锁，再使用事务内的库存余量判断是否接受订单。', scenario:'race' },
  work:{ title:'本地工作区变更', summary:'读取 orbit-shop 当前文件', key:'本地工作区', desc:'读取本地示例的当前代码，与已收录的 main 基线比较。', scenario:'race' }
};
const rules = JSON.parse(revisions.base.sources['spec/rules.json']);
const scenarios = {
  race:{ title:'并发抢购', caption:'两笔订单争抢最后 1 件', i:'git-fork', r:'INV-01' },
  normal:{ title:'正常下单', caption:'库存充足，进入待支付', i:'shopping-cart', r:'ORD-01' },
  empty:{ title:'库存不足', caption:'商品售罄，拒绝支付', i:'package-x', r:'ORD-01' },
  retry:{ title:'重复请求', caption:'同一笔订单再次提交', i:'rotate-ccw', r:'INV-03' },
  cancel:{ title:'取消订单', caption:'重复取消只归还一次', i:'undo-2', r:'ORD-02' }
};
const modules = {
  orders:{ name:'订单服务', i:'shopping-bag', c:'blue', owns:'订单状态、商品数量', files:['orders/checkout','orders/cancel'],
    detail:'提交订单时向库存服务申请预占。只在预占成功后进入待支付，取消时按订单编号归还库存。', items:[['checkout','提交订单'],['cancel','取消订单']] },
  inventory:{ name:'库存服务', i:'package', c:'purple', owns:'商品余量、预占凭证', files:['inventory/reserve','inventory/index','inventory/sqlite','inventory/memory'],
    detail:'为每笔请求保留唯一凭证。库存服务拥有可用数量和写入权限，对外只提供预占、查询和释放。', items:[['reserve','预占库存'],['release','释放库存'],['balance','查询库存']] },
  payments:{name:'支付服务', i:'credit-card', c:'teal', owns:'支付准入结果', files:['payments/authorize'],
    detail:'根据订单状态决定是否开放支付。示例只生成本地支付意向，不发起任何真实交易。', items:[['authorize','允许支付']] }
};
const capabilities = {
  checkout:['orders','提交订单','orders/checkout','客户提交商品、数量和订单编号。订单服务等待库存结果，不自行更改余额。','{ id, sku, qty }','pending / out_of_stock / cancelled','normal',['ORD-01','INV-01']],
  cancel:['orders','取消订单','orders/cancel','只有待支付订单可以取消，释放是否成功由库存凭证决定。','待支付订单','是否释放成功','cancel',['ORD-02']],
  reserve:['inventory','预占库存','inventory/reserve','库存服务决定能否为订单锁定商品。订单服务收到成功结果后才开放支付。','订单编号、商品、数量','reserved / rejected / released','race',['INV-01','INV-02','INV-03']],
  release:['inventory','释放库存','inventory/sqlite','已有凭证从预占改为已释放。同一编号重复取消时不再增加可用数量。','订单编号','true / false','cancel',['ORD-02','INV-03']],
  balance:['inventory','查询库存','inventory/sqlite','读取指定商品的可用数量。查询结果只是此刻的快照，其他订单仍可能先一步扣减。','商品编号','可用件数','race',['INV-02','INV-01']],
  authorize:['payments','允许支付','payments/authorize','订单只有处于待支付状态时才能付款。预占失败、缺货或已取消都应阻止支付。','订单状态','ready / blocked','empty',['ORD-01']]
};
const navigation = {overview:['layout-dashboard','项目全景'],review:['git-pull-request','变更审查'],map:['map','仓库地图'],rules:['shield-check','规则库'],history:['history','验证记录']};
function readLocal(k,fallback) {
  try {return JSON.parse(localStorage.getItem('invaria-v1-'+k)) ?? fallback;} catch {return fallback;}
}
function saveLocal(k,value) {
  try {localStorage.setItem('invaria-v1-'+k, JSON.stringify(value));} catch { /* Private browsing is supported. */ }
}
const S = {
  rev:'risk', page:'saleor', scenario:'race', tab:'flow', expected:false,
  expanded:new Set(['inventory']), activeRule:'INV-01', detail:'', hidden:false,
  collapsed:false, mobileNav:false, mobilePanel:false, fullscreen:false, zoom:1, pan:{x:0,y:0},
  popup:null, dialog:null, report:revisions.risk.report, previous:null, error:'', busy:false,
  replay:null, filter:'all', history:readLocal('runs',[]), taskStates:readLocal('tasks',{}),
  decision:readLocal('decision',{}), mapModule:'inventory', task:'verify',
  saleor:null, saleorModule:'warehouse', saleorMode:'overview', saleorStep:0, saleorQuery:'', saleorLimit:24,
  search:'', searchIndex:0,
   hotFiles:false, eventLog:[], saleorFile:null
};
const current = () => revisions[S.rev];
const versionOf = v => short(v.commit)+((v.dirty||v.clean===false)?'* · '+short(v.fingerprint):'');
const isSaleor = () => S.page === 'saleor';
const activeRules = () => {
  try {
    const next = JSON.parse(current().sources['spec/rules.json']);
    if (Array.isArray(next) && next.length===rules.length && rules.every((r,i)=>{
      const n=next[i];
      return r.id===n?.id && r.test===n.test && ['title','owner','given','when','then','why'].every(k=>typeof n[k]==='string')
        && Array.isArray(n.files) && n.files.every(f=>typeof f==='string'&&/^[a-z0-9_/-]+$/i.test(f))
        && Array.isArray(n.scenarios) && n.scenarios.every(k=>Object.hasOwn(scenarios,k));
    })) return next;
  } catch {}
  return rules;
};
// Apply the same shape and version checks to live, offline and restored runs.
// A matching total alone is insufficient when a rule or schedule is repeated.
function matchesVersion(report,v) {
  if(!report||report.fingerprint!==v.fingerprint||report.commit!==v.commit||
    !Array.isArray(report.results)||report.results.length!==rules.length||
    !Array.isArray(report.gaps)||!Array.isArray(report.policyChanges)||
    !Array.isArray(report.runs)||report.runs.length!==6||
    !report.inputs?.['spec/rules.json'])return false;
  if(!report.browser&&(report.base!==revisions.base.commit||report.exitCode!==(report.ok?0:1)))return false;
  if(v.report&&report.inputs['spec/rules.json']!==v.report.inputs['spec/rules.json'])return false;
  return rules.every(rule=>report.results.some(t=>t?.id===rule.id&&t.test===rule.test))&&
    ['AABB','ABAB','ABBA','BAAB','BABA','BBAA'].every(seq=>report.runs.some(run=>
      run?.sequence===seq&&run.trace?.length===4&&run.trace.every((t,i)=>t.client===seq[i]&&
        t.op===(seq.indexOf(t.client)===i?'read':'commit'))));
}
const validReport = () => matchesVersion(S.report,current())?S.report:null;
const getResult = id => validReport()?.results?.find(r => r.id === id);
const passed = () => (validReport()?.results || []).filter(r => r.status === 'pass' && r.count > 0).length;
const policyChanged = () => current().policyChanges?.length > 0||validReport()?.policyChanges.length>0;
function gateState() {
  const report=validReport();
  if(S.busy) return ['验证中','purple','loader-circle','running'];
  if(S.error) return ['验证异常','red','circle-alert','error'];
  if(policyChanged()) return ['规则待审查','orange','shield-alert','policy'];
  if(!report) return [S.previous ? '证据已过期' : '待验证','orange','clock-3','stale'];
  if(!report.ok || passed() !== rules.length || report.results?.length !== rules.length || report.gaps?.length)
    return ['合并阻塞','red','circle-x','fail'];
  if(typeof extraGate==='function'){
    const gate=extraGate();
    if(gate)return gate;
  }
  if(report.browser||(typeof currentRecipes==='function'&&currentRecipes()?.browser)) return ['离线检查通过','blue','circle-check','offline'];
  return ['本地检查通过','green','circle-check','pass'];
}
const statusColor = s => ({pass:'green', fail:'red',error:'red',running:'purple',stale:'orange',policy:'orange'})[s]||'neutral';
const statusWord = s => ({pass:'通过',fail:'失败',error:'异常',running:'验证中',stale:'已过期',policy:'待审查'})[s]||'待验证';
const statusIcon = s => ({pass:'circle-check',fail:'circle-x',error:'circle-alert',running:'loader-circle',stale:'clock',policy:'shield-alert'})[s]||'circle-minus';
const checkIcon = (s,size=18) => icon(statusIcon(s),size,'status-icon '+statusColor(s)+(s==='running'?' spinning':''));
const ruleStatus = id => S.busy ? 'running' : S.error ? 'error' : (getResult(id)?.status || (S.previous ? 'stale':'idle'));
function ruleBy(id) { return activeRules().find(r => r.id===id) || rules[0]; }
const changedPath = file => current().changed.some(f=>f.path === file);
const pathFor = id => 'src/'+id+'.mjs';
function summaryDelta() {
  const files=current().changed;
  return `<span class="diff-count"><b>+${files.reduce((n,f)=>n+f.add,0)}</b> <em>−${files.reduce((n,f)=>n+f.del,0)}</em></span>`;
}
function listRun(id,report) {
  return { id, report, key:id+'-'+report.at };
}
function latestHistory() {
  const embedded=Object.entries(revisions).filter(([id,r])=>id!=='work' && r.report).map(([id,r])=>listRun(id,r.report));
  return [...S.history,...embedded].sort((a,b)=>b.report.at.localeCompare(a.report.at));
}
async function api(path,id,params={},body=undefined) {
  if(!live) throw new Error('需要在本地服务中运行');
  const search = new URLSearchParams({ id,...params });
  const response = await fetch('/api/'+path+'?'+search, { method:'POST',headers:{'x-invaria':token},body:body===undefined?undefined:JSON.stringify(body) });
  const data = await response.json();
  if(!response.ok) throw new Error(data.error || '本地服务未返回结果');
  return data;
}
function toast(message,i='check') {
  const node=$('#toast');
  node.innerHTML=icon(i,17)+esc(message);
  node.classList.add('visible');
  clearTimeout(toast.timer);
  toast.timer=setTimeout(()=>node.classList.remove('visible'),3000);
}
function download(name, data, type = 'application/json') {
  const blob=new Blob([typeof data==='string'?data:JSON.stringify(data,null,2)],{type});
  const a=document.createElement('a');
  a.href=URL.createObjectURL(blob); a.download=name; a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1200);
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const area=document.createElement('textarea'); area.value=text;
    document.body.append(area);area.select();
    const ok=document.execCommand('copy');area.remove();
    if(!ok) return toast('请手动选择内容复制','info');
  }
  toast('已复制到剪贴板');
}
