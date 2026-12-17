// Standalone design review. Keep the reading skill and the ordinary reader
// independent of the assessment, its scores and this presentation.
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, lstatSync } from 'node:fs';
import { join, resolve, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { atlasRoot, readDocument } from '../lib/atlas.mjs';
import { measure, taskGraphs } from './atlas-evaluation.mjs';

const read = name => readFileSync(join(atlasRoot, name), 'utf8').replaceAll('\r\n', '\n');
const doc = name => readDocument(join(atlasRoot, 'docs/atlas', name));
const insist = (condition, why) => { if (!condition) throw new Error(why); };
const dimensions = [
  ['diagram', '图上理解', 30, '图上能否看懂入口、改变结果的条件、失败或例外？'],
  ['source', '源码对应', 30, '谁做判断，先后顺序是什么，哪些结果取决于外部服务？'],
  ['context', '必要上下文', 25, '关键的自写方法能否查到？删去一段会误判什么？'],
  ['navigation', '查证与返回', 15, '从图到实现再回原位，需要记住几层跳转？']
];
const labels = {
  scau: ['套餐期限', 'laptop'], 'scau-logs': ['日志筛选', 'laptop'],
  'scau-reconnect': ['定时重连', 'laptop'], pi: ['工具终止', 'terminal'],
  harness: ['手动压缩', 'blocks'], deepseek: ['批量生成', 'sparkles'],
  redis: ['读取集合', 'layers'], mysql: ['分页跳行', 'database'],
  cover: ['取消导出', 'layout-grid'], java: ['检查格式', 'file-code-2']
};
const iconNames = ['arrow-up-right','arrow-left','arrow-right','chevron-right','chevron-down',
  'circle-help','git-fork','code-xml','workflow','x','git-compare','info','book-open','list-filter',
  ...Object.values(labels).map(([,key])=>key)];

export function checkScores(scores, ids) {
  insist(Object.keys(scores).length === ids.length && ids.every(id=>Object.hasOwn(scores,id)),
    'The reviewed graph IDs must match ratings.json');
  for (const id of ids) {
    const rating = scores[id];
    let sum = 0;
    for (const [field,,limit] of dimensions) {
      insist(Number.isInteger(rating[field]) && rating[field]>=0 && rating[field]<=limit,
        'Invalid '+id+' rating for '+field);
      sum+=rating[field];
    }
    insist(sum===rating.total && typeof rating.reason==='string' && rating.reason.trim(),
      'Incorrect total or missing assessment for '+id);
  }
}

// The route includes the path, so the implementation opens with a working
// breadcrumb back to the actual node. Prefer the shortest documented path.
export function routeFor(row, ref) {
  const trail = row.paths.filter(path=>path.includes(ref)).map(p=>p.slice(0,p.indexOf(ref)+1))
    .sort((a,b)=>a.length-b.length)[0];
  const owner = trail && row.from.find(f=>f.id===trail[0]);
  insist(owner, 'No reader path to '+row.id+' / '+ref);
  return '#atlas/'+row.id+'/'+owner.node+'/'+trail.join('~');
}

function trials() {
  const rows = read('docs/atlas/cover.md').split('\n').filter(s=>/^\| [AB] \| \d+ \|/.test(s));
  insist(rows.length===2,'Expected the two original Cover Atelier assessments');
  return rows.map((row,index)=>{
    const values = row.replaceAll('*','').split('|').map(s=>s.trim());
    const letter = values[1];
    const scores = Object.fromEntries(dimensions.map(([key],i)=>[key,Number(values[i+2])]));
    scores.total = Number(values[6]);
    const brief = index===0 ? '准备、启动和清理分别呈现，细节完整。核对取消时需走过多步准备过程，行号之间没有直接的依赖链接。' :
      '把准备过程合并，按用户看见的结果分支。可从结束判断反查到弹窗。清理失败等少见情况只作概括。';
    checkScores({[letter]:{...scores,reason:brief}},[letter]);
    const raw = doc('trial/study'+(index+1)+'/cover.flow.json');
    const paths = (index===0?['cancelAfterEstimate','lateCancel']:['cancelDuringFull','late'])
      .map(id=>raw.scenarios.find(s=>s.id===id).walk.map(key=>raw.nodes.find(n=>n.id===key).label));
    return {letter,brief,scores,paths,nodes:raw.nodes.length,edges:raw.edges.length,pin:raw.pin};
  });
}

export function reviewData() {
  const questions = doc('questions.json'), ratings = doc('ratings.json');
  checkScores(ratings, Object.keys(questions));
  const icons = readDocument(join(atlasRoot,'vendor/icons.json'));
  const rows = taskGraphs(questions).map((graph)=>{
    const row=measure(graph, questions[graph.id]);
    const [label,icon]=labels[row.id]??[row.title,'book-open'];
    const first=row.first??row.details.map(d=>d.id);
    const order=[...first,...row.details.map(d=>d.id).filter(id=>!first.includes(id))];
    const details=order.map(ref=>{
      const x=row.details.find(d=>d.id===ref);
      return {...x,route:routeFor(row,x.id),primary:first.includes(ref)};
    });
    return {...row,details,icon,label,language:graph.language,rating:ratings[row.id],
      firstLines:row.firstLines??row.necessary};
  });
  const comparison=trials();
  insist(comparison.every(t=>t.pin===rows.find(row=>row.id==='cover').pin),
    'The two Cover Atelier trials must match the reviewed commit');
  return {rows,comparison,dimensions,icons:Object.fromEntries(iconNames.map(name=>{
    insist(typeof icons[name]==='string','Missing icon '+name);
    return [name,icons[name]];
  }))};
}

// Only use the project's own, current, standalone output. A saved score must
// never link into stale source snippets or an arbitrary executable HTML file.
function checkedReader(path) {
  const directory=mkdtempSync(join(tmpdir(),'invaria-review-'));
  try {
    const expected=join(directory,'reader.html');
    execFileSync(process.execPath,[join(atlasRoot,'scripts/build-atlas.mjs'),expected],
      {cwd:atlasRoot,stdio:['ignore','ignore','pipe']});
    const built=readFileSync(expected);
    if(path) insist(readFileSync(path).equals(built),
      'Reader differs from the current build. Rebuild with scripts/build-atlas.mjs.');
    insist(built.includes('"formal":{') && built.includes('"standalone":true'),
      'Use the standalone reader with its optional formal example');
    return built;
  } finally { rmSync(directory,{recursive:true,force:true}); }
}

// This function is serialized into the output. All data stays local.
function reviewPage({rows,comparison,icons,dimensions}) {
  const $=selector=>document.querySelector(selector);
  const el = s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    .replaceAll('"','&quot;').replaceAll("'",'&#39;');
  const icon=(name,width=16)=>`<svg width="${width}" height="${width}" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
  const act=(action,label,cls='',extras='')=>`<button type="button" class="${cls}" data-action="${el(action)}" ${extras}>${label}</button>`;
  const byId=new Map(rows.map(row=>[row.id,row]));
  const maxLines=Math.max(...rows.map(row=>row.visible));
  const sum=field=>rows.reduce((a,r)=>a+r[field],0).toLocaleString('en-US');
  const byScore=[...rows].sort((a,b)=>b.rating.total-a.rating.total);
  const repoColors=new Map([...new Set(rows.map(r=>r.repo))].map((name,i)=>[name,i%6]));
  const badge=r=>`<span class="badge c${repoColors.get(r.repo)}">${icon(r.icon,17)}</span>`;
  const compact=matchMedia('(max-width: 950px)');
  const state={id:byScore[0].id,mode:'lines',order:'score',tab:'table',scenario:0,selected:false};
  const reader=$('#viewer'),help=$('#help');
  const isRoute=hash=>/^#(?:atlas|formal)(?:\/[a-zA-Z0-9~/_-]*)?$/.test(hash);
  let frameURL='',restore=null,source='',previousHash='';
  function totals(score) {
    return dimensions.map(([field,label,limit])=>`<div class="subscore">
      <span>${label}</span><b>${score[field]}<small> / ${limit}</small></b>
      <div class="track"><i style="width:${100*score[field]/limit}%"></i></div>
    </div>`).join('');
  }
  const compare=(value,total)=>`<span class="bar"><i style="width:${total/maxLines*100}%">
    <i style="width:${100*value/total}%"></i></i></span>`;
  function grid() {
    const mode=state.mode==='lines';
    const items=state.order==='score'?byScore:state.order==='first'?[...rows].sort((a,b)=>a.firstLines-b.firstLines):rows;
    $('#grid').innerHTML=`<div class="row labels ${mode?'lines':'scores'}">
      <span>项目与问题</span><span>总分</span>
      ${mode?'<span class="chart-label">首层与展开范围</span><span>首层</span><span>展开</span>':
        '<span>读图</span><span>源码</span><span>上下文</span><span>往返</span>'}<span></span>
    </div>`+items.map(r=>act('case:'+r.id,`
      <span class="subject">${badge(r)}<span><b>${el(r.name)}</b><small>${el(r.label)}</small></span></span>
      <strong>${r.rating.total}</strong>
      ${mode?compare(r.firstLines,r.visible)+'<span class="first">'+r.firstLines+'</span><span>'+r.visible+'</span>':
        dimensions.map(([key])=>'<span>'+r.rating[key]+'</span>').join('')}
      ${icon('chevron-right',14)}`,'row '+(mode?'lines':'scores'),
      `aria-pressed="${r.id===state.id}" aria-label="${el(r.name+' '+r.label+'，'+r.rating.total+' 分。'+
        (mode?'首层 '+r.firstLines+' 行，展开 '+r.visible+' 行':dimensions.map(([k,v])=>v+r.rating[k]+' 分').join('，')))}"`)).join('');
    $('#notation').innerHTML=mode?
      '<span><i class="dot"></i>首层</span><span><i class="dot soft"></i>展开全部推荐片段</span><span>单位为去重源码行</span>':
      '<span>分项满分</span><span>读图 30</span><span>源码 30</span><span>上下文 25</span><span>往返 15</span>';
    for(const tab of document.querySelectorAll('[data-action^="mode:"]')) tab.setAttribute('aria-pressed',tab.dataset.action.endsWith(state.mode));
  }
  function detail() {
    const r=byId.get(state.id);
    const entry='#atlas/'+r.id+'/'+r.focus;
    const extra='<span class="muted">核对来源和例外</span>';
    $('#detail').innerHTML=`<div class="case-top">
      ${act('list',icon('arrow-left')+'全部评分','back-mobile')}
      <div class="case-name">${badge(r)}<strong>${el(r.name)}</strong><span>${el(r.language)}</span></div>
      <span class="mark">${r.rating.total}<small> / 100</small></span>
    </div>
    <h2>${el(r.question)}</h2><p class="answer">${el(r.answer)}</p>
    <div class="actions">
      ${act(entry,icon('workflow')+'打开业务图','primary')}
      ${act(entry+'/_//reading',icon('code-xml')+'关键代码','secondary')}
    </div>
    <section class="score-block"><h3>评分依据</h3><p>${el(r.rating.reason)}</p>
      <div class="subscores">${totals(r.rating)}</div></section>
    <section class="evidence"><div class="subtitle"><h3>源码阅读范围</h3><span>按文件与行号去重</span></div>
      <div class="ranges">${[['首层',r.firstLines],['全部判定',r.necessary],['完整片段',r.visible],['相关定义',r.units]]
        .map(([key,value])=>`<span><small>${key}</small><b>${value}</b> 行</span>`).join('')}</div>
      <details id="pieces"><summary>${icon('list-filter')}删掉哪一段会误读？<span>${r.details.length} 处</span>${icon('chevron-down')}</summary>
        <div class="piece-list">${r.note?'<p>'+el(r.note)+'</p>':''}
          ${r.details.map((d,i)=>`${!d.primary&&r.details[i-1]?.primary?extra:''}${act(d.route,`
            <span><b>${el(d.symbol)}</b>${d.primary?'<em>首层</em>':''}${icon('arrow-up-right',15)}</span>
            <small>${el(d.file.split('/').at(-1))} · ${el(d.lines)}</small>
            <span>${el(d.omit)}</span>`,'piece')}`).join('')}
        </div>
      </details>
    </section>`;
  }
  function board() {
    $('#table').hidden=state.tab!=='table';$('#trials').hidden=state.tab!=='trial';
    $('#table').classList.toggle('selected',state.selected);
    for(const tab of document.querySelectorAll('[data-action^="tab:"]'))tab.setAttribute('aria-pressed',tab.dataset.action.endsWith(state.tab));
    if(state.tab==='trial')return trial();
    grid();detail();
  }
  function trial() {
    const selected=state.scenario;
    $('#trials').innerHTML=`<section class="intro"><div>
      <h1>同一问题，两种读图路径</h1>
      <p>Cover Atelier 导出 AVIF 时仍显示 58%。此时点取消，还会下载吗？</p>
    </div>${act('#atlas/cover/encode',icon('workflow')+'打开评审后的图','primary')}</section>
    <div class="trial-switch"><div class="toggle">
      ${act('scenario:0','取消先到','',`aria-pressed="${!selected}"`)}
      ${act('scenario:1','成功先到','',`aria-pressed="${!!selected}"`)}
    </div><span>${selected?'主线程先收到整图，后续正常时会请求下载。':'主线程先处理取消，终止后台编码，不发起下载。'}</span></div>
    <div class="trial-cards">${comparison.map((x,i)=>`<article class="box trial">
      <div class="case-top"><span class="version">${x.letter}</span><h2>${i?'按用户结果分支':'按处理步骤展开'}</h2>
        <span class="mark">${x.scores.total}<small> / 100</small></span></div>
      <p>${el(x.brief)}</p><div class="subscores">${totals(x.scores)}</div>
      <h3>本条路径 ${x.paths[selected].length} 个节点 <small>整图 ${x.nodes} 个节点 · ${x.edges} 条边</small></h3>
      <ol>${x.paths[selected].map(label=>`<li>${el(label)}</li>`).join('')}</ol>
    </article>`).join('')}</div>
    <p class="caution">两位智能体各用一个技能版本独立解读同一提交 ${el(comparison[0].pin.slice(0,8))}，均答对行为差异。每版只试读一次，分数来自静态评审。正式图另行评分。</p>`;
  }
  function setup() {
    const best=byScore[0],last=byScore.at(-1);
    const totalRepo=new Set(rows.map(r=>r.repo)).size;
    $('#top').innerHTML=`<div class="brand"><img src="${$('link[rel=icon]').href}" alt="">Invaria</div>
      <div class="tabs">${act('tab:table',icon('list-filter')+'读图评审')}${act('tab:trial',icon('git-compare')+'同题对照')}</div>
      <div class="tools">${act('#formal/risk/ABAB/4',icon('git-fork')+'并发模型') }
      ${act('help',icon('circle-help',17)+'<span>评审方法</span>','', 'aria-label="评审方法"')}</div>`;
    $('#intro').innerHTML=`<div><h1>读懂一个结果，要看多少代码？</h1>
      <p>${totalRepo} 个仓库 · ${rows.length} 张功能图。评分只针对选定问题的图和源码，未做真人阅读测试。</p></div>
      <div class="jump">${act('case:'+best.id,'<small>最高分</small><b>'+el(best.name)+' · '+best.rating.total+'</b>'+icon('arrow-up-right',14))}
        ${act('case:'+last.id,'<small>最需补充上下文</small><b>'+el(last.name)+' · '+last.rating.total+'</b>'+icon('arrow-up-right',14))}</div>`;
    $('#browse').innerHTML=`<div class="switch-line"><div class="toggle">
      ${act('mode:lines','源码行数')}${act('mode:scores','分项得分')}</div>
      <label class="order">排序<select id="order" aria-label="排序">
      <option value="score">总分由高到低</option><option value="first">首层由少到多</option><option value="repo">按仓库排列</option></select></label>
      </div><div id="grid"></div><div id="notation"></div>`;
    help.innerHTML=`<div class="case-top"><h2>评审方法</h2>${act('dismiss',icon('x',18),'','aria-label="关闭"')}</div>
      <p>按一个问题评一张图。分数由主评审逐项给出，只适用于固定提交和题中条件。行数和分支数不会自动换算成分数。</p>
      ${dimensions.map(([,label,limit,intent])=>`<h3>${label} · ${limit} 分</h3><p>${intent}</p>`).join('')}
      <h3>四种阅读范围</h3>
      <p>先看业务图，无需读代码。点开「关键代码」先看判断和输出，共 ${sum('firstLines')} 行。展开来源与例外后，共 ${sum('necessary')} 行判定依据。继续看 ${sum('opens')} 段完整片段共 ${sum('visible')} 行，相关声明和函数的全文共 ${sum('units')} 行。</p>
      <p>按题、文件和行号去重，保留空行和注释。范围最小只针对所选依据和已收录片段。读者可能需要更多信息，行数无法预测阅读时间。</p>
      <h3>同样的八道题，补回哪些证据？</h3>
      <p>两轮独立智能体均只看给定代码。按主评审的同一标准，首轮 195 行可充分支持 2 题，另有 5 题需附加条件，1 题缺少关键数值依据。第二轮增至 410 行，6 题充分，重连和 Pi 仍要核对宿主状态与下一轮调用前的控制流。</p>
      <p>以上只比较前八题。不含另加的封面导出和 Java 格式检查。首次展示的行也只供定位，不能单独证明每个结果。</p>
      <h3>如何核查</h3><p>点一行查看理由，展开「删掉哪一段会误读」可直接打开原文。阅读器和有限并发模型已内嵌。只有打开 GitHub 原文件需联网。</p>`;
    $('#order').onchange=e=>{state.order=e.target.value;grid();};
    $('#return').innerHTML=icon('arrow-left')+'返回评审';
  }

  function updateHash(hash) {
    if(location.hash===hash)return;
    try{history.replaceState(null,'',hash);}catch{location.replace(hash);}
  }
  function showReader(route, trigger) {
    if(!isRoute(route))return;
    if(!source){
      const bytes=Uint8Array.from(atob($('#reader-bytes').textContent),c=>c.charCodeAt(0));
      const base=JSON.stringify(location.href.split('#')[0]).replaceAll('<','\\u003c');
      // Share the saved review URL, never an ephemeral blob address. Keep
      // the original unmodified file available as base64 in #reader-bytes.
      source=new TextDecoder().decode(bytes)
        .replaceAll('copyText(location.href',()=>`copyText((${base}+location.hash)`)
        .replace("addEventListener('hashchange',()=>Atlas.render());",
          "addEventListener('hashchange',()=>{ Atlas.render();parent.postMessage({reviewLocation:location.hash},'*'); });");
    }
    if(!reader.open){
      previousHash=isRoute(location.hash)?'':location.hash;
      restore=trigger;
      frameURL=URL.createObjectURL(new Blob([source],{type:'text/html;charset=utf-8'}));
      const frame=document.createElement('iframe');
      frame.title='Invaria 仓库阅读器';
      // Keep the generated reader in the same origin. Chromium rejects
      // fragment-only changes to blob URLs from opaque sandboxed frames.
      // checkedReader verifies all bytes and the document inherits our CSP.
      frame.referrerPolicy='no-referrer';
      frame.src=frameURL+route;
      reader.append(frame);
      reader.showModal();
    }else $('iframe').src=frameURL+route;
    updateHash(route);
    $('#viewer-title').textContent=route.startsWith('#formal')?'并发状态图':'仓库阅读器';
  }
  function hideReader() {
    if(!reader.open)return;
    reader.close();
    $('iframe')?.remove();
    URL.revokeObjectURL(frameURL);
    updateHash(previousHash||'#compare');
    restore?.focus({preventScroll:true});
  }
  addEventListener('message',({source,data})=>{
    if(reader.open && source===$('iframe')?.contentWindow && typeof data?.reviewLocation==='string'
        && isRoute(data.reviewLocation)){
      updateHash(data.reviewLocation);
      $('#viewer-title').textContent=data.reviewLocation.startsWith('#formal')?'并发状态图':'仓库阅读器';
    }
  });
  reader.oncancel=e=>{e.preventDefault();hideReader();};
  $('#return').onclick=hideReader;
  let previousY=0;
  function select(id) {
    if(!byId.has(id))return;
    if(compact.matches&&!state.selected)previousY=scrollY;
    state.selected=true;state.id=id;
    $('#table').classList.add('selected');
    for(const action of document.querySelectorAll('#grid button'))action.setAttribute('aria-pressed',action.dataset.action==='case:'+id);
    detail();updateHash('#compare/'+id);
    if(compact.matches){scrollTo(0,0);$('.back-mobile').focus({preventScroll:true});}
  }
  function backToList(){
    state.selected=false;$('#table').classList.remove('selected');updateHash('#compare');
    scrollTo(0,previousY);
    $('#grid [data-action="case:'+state.id+'"]').focus({preventScroll:true});
  }
  document.addEventListener('click',e=>{
    const target=e.target.closest('[data-action]');
    if(!target)return;
    const action=target.dataset.action;
    if(isRoute(action))return showReader(action,target);
    const [key,value]=action.split(':');
    if(key==='help')return help.showModal();
    if(key==='dismiss')return help.close();
    if(key==='case')return select(value);
    if(key==='list')return backToList();
    if(key==='tab'){
      state.tab=value;state.selected=false;board();updateHash(value==='trial'?'#trial':'#compare');scrollTo(0,0);
    }
    if(key==='mode'){state.mode=value;grid();}
    if(key==='scenario'){
      state.scenario=Number(value);trial();updateHash('#trial/'+value);
      $('[data-action="scenario:'+value+'"]').focus({preventScroll:true});
    }
  });
  document.addEventListener('keydown',e=>{
    if(reader.open||help.open)return;
    if(e.key==='Escape'&&state.selected&&compact.matches)return backToList();
    const row=e.target.closest('#grid button');
    if(!row||!['ArrowDown','ArrowUp'].includes(e.key))return;
    e.preventDefault();
    const sibling=e.key==='ArrowDown'?row.nextElementSibling:row.previousElementSibling;
    if(sibling?.tagName==='BUTTON'){sibling.focus();if(!compact.matches)sibling.click();}
  });
  function fromLocation() {
    const hash=location.hash;
    const [type,id]=hash.split('/');
    if(isRoute(hash)){
      if(type==='#atlas'&&byId.has(id)){state.id=id;state.selected=true;board();}
      showReader(hash,null);
    }else{
      if(reader.open){previousHash=hash;hideReader();}
      state.tab=type==='#trial'?'trial':'table';
      state.scenario=id==='1'?1:0;
      board();if(type==='#compare'&&byId.has(id))select(id);
    }
  }
  setup();fromLocation();
  addEventListener('hashchange',fromLocation);
}

const styles=`
:root{--ink:#17203a;--text:#34425e;--sub:#596984;--line:#dfe4f0;--light:#f5f7fc;--lav:#f0edff;--purple:#573adf;--deep:#4027ba;
  color:var(--ink);font:14px/1.5 Inter, InvariaSC, "PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif;
  font-variant-numeric:tabular-nums;background:var(--light);-webkit-font-smoothing:antialiased}
*{box-sizing:border-box}
[hidden]{display:none!important}
body,h1,h2,h3,p,ol{margin:0}
body:has(dialog[open]){overflow:hidden}
button,select,summary{color:inherit;font:inherit;cursor:pointer}
button,select{border:0;background:none}
button,.case-top,.case-name,.actions,.subtitle,.intro,.jump,.toggle,.switch-line,#notation,#top,.brand,.tabs,.tools,.subject,.trial-switch,summary{display:flex;align-items:center;gap:8px}
button{padding:0;justify-content:center}
svg{display:block;flex:none}
button:focus-visible,select:focus-visible,summary:focus-visible{outline:3px solid #a69bff;outline-offset:-2px;border-radius:6px}
p{color:var(--sub);line-height:1.7}
b,strong,h1,h2,h3{font-weight:640}
h1{font-size:24px;letter-spacing:-.7px}
h2{font-size:17px;line-height:1.55;letter-spacing:-.2px}
h3{font-size:14px}
small{font-size:12px;color:var(--sub);font-weight:460}
header{background:white;border-bottom:1px solid var(--line)}
#top,main{max-width:1380px;margin:0 auto;padding:0 3.2%}
#top{height:58px;gap:34px}
.brand{font-size:21px;letter-spacing:-.9px;font-weight:740}
.brand img{height:30px;width:30px}
.tabs,.tabs button{height:100%}
.tabs button,.tools button{font-size:13px;color:var(--sub);padding:0 12px;font-weight:560}
.tabs button{border-bottom:2px solid transparent}
.tabs button[aria-pressed=true]{color:var(--purple);border-bottom-color:var(--purple)}
.tools{margin-left:auto}
.tools button{height:33px;border-radius:7px}
.tools button:hover,.tabs button:hover{background:var(--light);color:var(--purple)}
.tools button:first-child{border:1px solid var(--line);color:var(--purple)}
.intro{justify-content:space-between;margin:22px 0 19px}
.intro p{font-size:13px;margin-top:4px}
.jump{gap:14px}
.jump button{display:grid;grid-template-columns:1fr auto;justify-items:start;gap:0 6px;text-align:left;padding:2px 12px 2px 22px;border-left:1px solid #d5daea}
.jump button:hover b,.jump svg{color:var(--purple)}
.jump small{grid-column:1/-1;font-size:11.5px}
.jump b{font-size:14px;margin-top:2px}
.columns{display:grid;grid-template-columns:minmax(0,1.29fr) minmax(0,1fr);align-items:start;gap:18px}
.box{background:#fff;border:1px solid var(--line);border-radius:15px;box-shadow:0 3px 8px #1e245003;min-width:0}
.switch-line{justify-content:space-between;padding:13px 17px}
.toggle{background:#f0f2f8;border-radius:9px;padding:3px;gap:2px}
.toggle button{font-size:13px;font-weight:570;color:var(--sub);padding:6px 13px;border-radius:7px}
.toggle [aria-pressed=true]{color:var(--purple);background:white;box-shadow:0 1px 4px #24326619}
.order{font-size:12px;color:var(--sub)}
.order select{font-weight:510;color:var(--ink);margin-left:4px;padding:6px 2px}
.row{position:relative;display:grid;gap:9px;align-items:center;width:100%;padding:0 17px;text-align:center;min-height:45px;border-top:1px solid #edf0f6;font-size:13px;color:var(--text)}
.row.lines{grid-template-columns:minmax(215px,1.3fr) 44px minmax(80px,1fr) 40px 40px 15px}
.row.scores{grid-template-columns:minmax(215px,1.1fr) 44px repeat(4,minmax(40px,.3fr)) 15px}
.row strong{font-size:15px;color:var(--ink)}
.labels{color:var(--sub);font-size:12px;min-height:33px;background:#fafbfe}
.labels span:first-child,.chart-label{text-align:left}
.subject{text-align:left;gap:10px}
.subject span+span{display:flex;flex-wrap:wrap;gap:0 7px;align-items:center}
.subject b{font-size:13px;font-weight:610;letter-spacing:-.2px;color:var(--ink)}
.subject small{font-size:12px}
.badge{display:grid;place-items:center;border-radius:8px;width:28px;height:28px;flex:none}
.c0{background:#eeecff;color:#6049e5}.c1{background:#e1f7f2;color:#09796d}.c2{background:#fff0e8;color:#ad441c}
.c3{background:#e8f1ff;color:#245acb}.c4{background:#ffecf1;color:#c82d51}.c5{background:#eef1f7;color:#3e5475}
.bar{height:9px;position:relative}
.bar i{height:100%;border-radius:3px;display:block;background:#dce1f1}
.bar i i,.dot{background:#7359ed}
.first{color:var(--purple);font-weight:650}
.row>svg{color:#9da7bb}
.row:hover{background:#f8f8ff}
.row[aria-pressed=true]{background:#f1efff;box-shadow:inset 3px 0 var(--purple)}
.row[aria-pressed=true] :is(strong,b,svg){color:var(--purple)}
.row[aria-pressed=true] .badge{background:#6146e8}
.row[aria-pressed=true] .badge svg{color:white}
#notation{font-size:12px;gap:17px;color:var(--sub);border-top:1px solid var(--line);padding:12px 17px;flex-wrap:wrap}
#notation>span{display:flex;align-items:center;gap:6px}
.dot{width:10px;height:10px;border-radius:3px}
.soft{background:#dce1f1}
#detail{padding:18px 21px 14px;overflow-wrap:anywhere}
.case-name{font-size:14px}
.case-name>span:last-child{font-size:12px;color:var(--sub);border-left:1px solid var(--line);padding-left:9px}
.mark{margin-left:auto;color:var(--purple);font-size:25px;line-height:1.3;font-weight:680;white-space:nowrap}
#detail h2{margin:14px 0 7px}
#detail p,.trial p,#help p{font-size:13px;color:#465773}
.actions{gap:10px;margin:15px 0}
.primary,.secondary{padding:9px 15px;font-size:13px;border-radius:8px;font-weight:580}
.primary{background:var(--purple);color:white;border:1px solid var(--purple)}
.primary:hover{background:var(--deep)}
.secondary{color:var(--purple);border:1px solid #dcd5ff;background:#f8f7ff}
.secondary:hover{background:var(--lav)}
.score-block,.evidence{padding-top:14px;border-top:1px solid var(--line)}
.score-block p{margin-top:5px}
.subscores,.ranges{display:grid;grid-template-columns:repeat(4,1fr);gap:16px}
.subscores{margin:12px 0 17px}
.subscore{display:grid;gap:2px}
.subscore span,.subtitle span{font-size:12px;color:var(--sub)}
.subscore b{font-size:16px}
.track{height:4px;background:#ebedf5;border-radius:3px;margin-top:4px}
.track i{display:block;background:#8b79ed;height:100%;border-radius:3px}
.subtitle{justify-content:space-between}
.ranges{margin:10px 0;padding:11px;background:#f6f7fc;border-radius:9px;gap:0}
.ranges span{border-left:1px solid var(--line);padding-left:12px;font-size:11px;color:var(--sub)}
.ranges span:first-child{border:none;padding-left:2px}
.ranges small{display:block}.ranges b{color:var(--ink);font-size:17px}
.ranges span:first-child b{color:var(--purple)}
summary{padding:9px 2px;color:var(--purple);list-style:none;font-size:13px;font-weight:560}
summary::-webkit-details-marker{display:none}
summary span{margin-left:auto;font-size:12px;color:var(--sub)}
details[open] summary svg:last-child{transform:rotate(180deg)}
.piece-list{display:grid;gap:9px}
.piece,.piece-list p{font-size:12px}
.piece-list p{padding:9px 0}
.piece{display:grid;width:100%;justify-content:stretch;text-align:left;gap:4px;border:1px solid var(--line);padding:10px 12px;border-radius:9px;color:var(--sub)}
.piece:hover{background:var(--light);border-color:#c8c5f6}
.piece span:first-child{display:flex;align-items:center;gap:7px;color:var(--ink)}
.piece small{font-family:Consolas,monospace;color:var(--purple)}
.piece svg{margin-left:auto;color:var(--purple)}
.piece em{background:var(--lav);color:var(--purple);padding:1px 4px;border-radius:4px;font-size:11px;font-style:normal;white-space:nowrap}
.muted,.caution{font-size:12px;color:var(--sub);margin:9px 0 4px}
.caution{margin:16px 0 24px}
footer{margin:16px 0 24px;font-size:12px;color:var(--sub);display:flex;align-items:flex-start;gap:7px}
footer svg{margin-top:2px}
.trial-switch{margin:0 0 15px;font-size:13px;color:var(--sub);gap:15px}
.trial-cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;align-items:start}
.trial{padding:18px 22px}
.version{border-radius:8px;padding:4px 9px;color:var(--purple);background:var(--lav);font-weight:650}
.trial p{margin-top:12px}
.trial h3{border-top:1px solid var(--line);padding-top:16px}
.trial h3 small{margin-left:12px}
ol{padding:0 0 0 16px;list-style:none;counter-reset:path;margin-top:13px}
li{border-left:1px solid #d4cffd;color:var(--text);padding:3px 0 13px 23px;position:relative;counter-increment:path;font-size:13px}
li:last-child{border-color:transparent;padding-bottom:0}
li:before{content:counter(path);position:absolute;left:-13px;top:0;font-size:11px;border:1px solid #ddd7ff;border-radius:50%;width:25px;height:25px;display:grid;place-items:center;background:#f7f5ff;color:var(--deep)}
li:last-child:before{background:#e6f7ef;color:#19764a;border-color:#bde7d0}
dialog{background:#fff;border:none;color:var(--ink);border-radius:16px;max-width:calc(100% - 24px);padding:0}
dialog::backdrop{background:#141e3c60;backdrop-filter:blur(3px)}
#help{padding:23px 25px;width:520px}
#help h3{margin-top:16px}
#help p{margin-top:6px}
#help button{padding:5px;margin-left:auto}
#viewer{position:fixed;inset:0;width:100%;max-width:100%;height:100%;max-height:100%;margin:0;border-radius:0;overflow:hidden}
#viewer[open]{display:grid;grid-template-rows:38px 1fr}
#viewer>div{display:flex;align-items:center;padding:0 18px;background:#f2f0ff;border-bottom:1px solid #dfdcff;gap:16px}
#return{font-size:13px;color:var(--purple);font-weight:650}
#viewer-title{font-size:12px;color:#575f80;border-left:1px solid #cec9eb;padding-left:16px}
iframe{border:none;display:block;width:100%;height:100%;min-height:0}
.back-mobile{display:none}
@media(min-width:1550px){.row:not(.labels){min-height:50px}}
@media(max-width:1120px){
  #top,main{padding-inline:2.4%}.row{padding-inline:11px;gap:5px}
  .columns{gap:12px}.subject span+span{display:grid;gap:0}
}
@media(max-width:950px){
  .columns{display:block}.intro{margin:17px 0}
  #detail,.selected #browse,.selected #intro,.selected footer{display:none}
  .selected #detail{display:block;margin:16px 0 26px}
  #top,main{max-width:735px;padding-inline:16px}
  .jump{display:none}.back-mobile{display:flex;font-size:13px;color:var(--purple)}
  .case-top{flex-wrap:wrap}#detail .back-mobile{width:100%;justify-content:start;margin-bottom:9px}
  .subject span+span{display:flex;gap:6px}
  .row[aria-pressed=true]{background:transparent;box-shadow:none}
  .row[aria-pressed=true] :is(strong,b){color:var(--ink)}
  #top{gap:12px}.trial-cards{grid-template-columns:1fr}
}
@media(max-width:650px){
  .brand{font-size:18px;gap:5px}.brand img{width:25px;height:25px}
  #top{height:auto;flex-wrap:wrap;gap:3px;padding-top:10px;justify-content:space-between}
  .tabs{order:3;width:100%;height:40px;gap:16px}
  .tabs button{padding-inline:5px}.tools{gap:3px}.tools button{padding-inline:7px}.tools span{display:none}
  #top,main{padding-inline:12px}
  .row{gap:3px;padding-inline:9px}.row.lines{grid-template-columns:minmax(134px,1fr) 30px .43fr 29px 29px 13px}
  .row.scores{grid-template-columns:minmax(124px,1fr) 31px 28px 28px 38px 28px 13px}
  .row:not(.labels){min-height:55px}
  .subject{gap:6px}.subject b{font-size:12px;line-height:1.3}.subject span+span{display:grid;text-align:left;gap:1px}
  .subject small,.labels,#notation,.order select{font-size:11px}
  .badge{width:24px;height:24px}.subject .badge svg{width:15px}.row strong{font-size:14px}
  .chart-label{font-size:0}.bar{height:7px}
  #notation{padding:11px 10px;gap:8px}
  .toggle button{padding:5px 8px;font-size:12px}
  .order{font-size:0}.order select{margin:0;padding:7px 0}
  .switch-line{padding:10px 9px}
  .intro{margin:16px 2px;display:block}.intro p{font-size:12px}
  h1{font-size:19px;line-height:1.5}
  #detail,.trial{padding:14px}
  .ranges span{padding-left:6px}.ranges small,.subscore span,.subtitle span{font-size:11px}
  .subscores{gap:8px}.ranges{padding:9px 6px}
  .case-name>span:last-child{display:none}.mark{font-size:22px}
  .trial-switch{flex-direction:column;align-items:stretch;gap:8px}.trial-switch .toggle{align-self:start}
  .intro .primary{margin-top:11px}.trial .case-top h2{font-size:15px}
  .trial h3 small{margin-left:4px}.trial .case-top{gap:5px}
}
@media(max-width:360px){
  .subject .badge{display:none}.row{padding-inline:6px;gap:2px}
  .row.lines{grid-template-columns:minmax(106px,1fr) 30px .46fr 28px 28px 13px}
  .row.scores{grid-template-columns:minmax(106px,1fr) 30px 27px 27px 36px 26px 12px}
  .ranges{padding-inline:5px}.ranges span{padding-left:5px}.ranges small{font-size:10.5px}
  .primary,.secondary{padding:8px 11px}.subscores{gap:4px}
  .subscore small,.case-top small{font-size:11px}
}
`;

const safeJson=x=>JSON.stringify(x).replaceAll('<','\\u003c').replaceAll('>','\\u003e').replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029');
export function buildReview(readerPath) {
  const data=reviewData(), reader=checkedReader(readerPath);
  const fonts=read('ui/base.css').split(':root')[0]
    .replace('INTER_FONT',readFileSync(join(atlasRoot,'vendor/inter.woff2')).toString('base64'))
    .replace('NOTO_FONT',readFileSync(join(atlasRoot,'vendor/noto-sc.woff2')).toString('base64'));
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-src blob:; base-uri 'none'; form-action 'none'">
<title>Invaria · 功能图评审</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(read('ui/mark.svg'))}">
<style>${fonts}${styles}</style></head>
<body><header><nav id="top" aria-label="评审导航"></nav></header>
<main>
<div id="table">
  <div id="intro" class="intro"></div>
  <div class="columns"><section id="browse" class="box" aria-label="十张图的评分"></section>
  <section id="detail" class="box" aria-live="polite"></section></div>
  <footer>${inlineInfo(data.icons.info)}首层只展示关键判断和输出。若要核实数据来源、调用条件和例外，请展开其余依据。</footer>
</div>
<div id="trials" hidden></div>
</main>
<dialog id="help" aria-label="评审方法"></dialog>
<dialog id="viewer" aria-label="展开阅读器"><div><button id="return" type="button">返回评审</button><b id="viewer-title"></b></div></dialog>
<noscript>请启用 JavaScript 以查看离线评审与功能图。</noscript>
<script id="reader-bytes" type="application/octet-stream">${reader.toString('base64')}</script>
<script>'use strict';(${reviewPage.toString()})(${safeJson(data)});</script>
</body></html>
`;
}
function inlineInfo(shape) {return '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">'+shape+'</svg>';}

if(import.meta.main){
  const usage='node scripts/atlas-review.mjs [--reader output/Invaria-reader.html] [--out output/Invaria-Review.html]';
  try {
    const args=process.argv.slice(2);
    if(args.includes('--help'))console.log(usage);
    else {
      let reader, out=join(atlasRoot,'output/Invaria-Review.html');
      while(args.length){
        const key=args.shift(), path=args.shift();
        insist(path && !path.startsWith('--'),usage);
        if(key==='--reader')reader=resolve(path);
        else if(key==='--out')out=resolve(path);
        else throw new Error(usage);
      }
      insist(extname(out)==='.html'&&out!==reader &&
        ![join(atlasRoot,'index.html'),join(atlasRoot,'ui/index.html'),join(atlasRoot,'output/Invaria-reader.html')].includes(out),
        'Choose a new HTML file for the review');
      const existing=lstatSync(out,{throwIfNoEntry:false});
      if(existing)insist(existing.isFile() && existing.nlink===1 && readFileSync(out,'utf8').includes('<title>Invaria · 功能图评审</title>'),
        'Choose a new destination, or a previously built review');
      const html=buildReview(reader);
      mkdirSync(resolve(out,'..'),{recursive:true});
      writeFileSync(out,html);
      console.log('Built',out,Math.ceil(Buffer.byteLength(html)/1024)+' KiB');
    }
  } catch(error){console.error('Review:',error.message);process.exitCode=1;}
}
