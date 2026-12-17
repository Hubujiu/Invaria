// A selection is a business vertex. B.node remains the catalog step for source,
// entity, test and review joins; the URL also carries the special vertex and visit.
const flowMap=new Map();
function businessGraph(c){
  let ix=flowMap.get(c.id);
  if(!ix){
    const graph=DATA.businessFlows[c.id];
    ix={...graphIndex(graph),graph};flowMap.set(c.id,ix);
  }
  return ix;
}
function selectBranch(c,id,scenario='',visit=-1){
  const {graph,nodes}=businessGraph(c);
  const node=nodes.get(id)||nodes.get(B.node)||nodes.get(graph.start);
  const path=graph.scenarios.find(x=>x.id===scenario&&x.walk.includes(node.id));
  lens.vertex=node.id;
  lens.scenario=path?.id||'';
  lens.visit=path?(path.walk[visit]===node.id?+visit:path.walk.indexOf(node.id)):-1;
  B.node=node.step;
  const route=path?.path||node.path;
  if(path?.family==='entry')lens.path='entry';
  else if(route&&DATA.transactions[c.id].paths.some(p=>p.id===route))lens.path=route;
  else if(lens.path==='entry')lens.path=DATA.transactions[c.id].paths[0].id;
}
function businessSelection(c){
  const ix=businessGraph(c),selected=ix.nodes.get(lens.vertex);
  return selected?.step===B.node?selected:ix.nodes.get(B.node);
}
function branchContext(){
  return !!(lens.scenario||lens.vertex&&lens.vertex!==B.node);
}
function branchSuffix(){
  if(!branchContext())return '';
  return '~via~'+[lens.vertex,lens.scenario,lens.scenario?String(lens.visit):''].join('~').replace(/~+$/,'');
}
function branchGroup(c){
  if(c.id!=='checkout'||!branchContext())return '';
  if(lens.path==='entry')return 'request';
  const group=({transaction:'create',payment:'prepare',payPhase:'pay',waitAction:'create',
    inactive:'pay',refundCheck:'create',payRefresh:'create',payAction:'create',refundPending:'create',
    concurrent:lens.scenario==='payment-missing-before'?'pay':'create',
    stockError:'response',precheckError:'response',readyOrder:'create'})[lens.vertex];
  return activePath(c).groups.some(g=>g.id===group)?group:'';
}
function changeProjection(c,tab){
  lens.tab=tab;lens.group=tab==='tx'?branchGroup(c):'';lens.lock=-1;lens.evidence=false;
}
function flowRoute(){
  if(lens.tab!=='summary'||(!lens.scenario&&lens.vertex===B.node))return '';
  const tail=['branch',lens.vertex,lens.scenario,lens.scenario?String(lens.visit):'',lens.path==='payment'?lens.path:''];
  return '/'+tail.join('~').replace(/~+$/,'');
}
function flowTabBar(tx){
  return menuTabs([['map','业务分支','git-fork'],['tx','事务与锁','lock']],tx?'tx':'map','flow-view','图的内容');
}
// A vertex is a jump. A condition follows one specific edge, including at a
// merge where both endpoints can occur in a replay without that transition.
function followFlowEdge(ix,edge,back){
  const from=back?edge.to:edge.from,to=back?edge.from:edge.to,delta=back?-1:1;
  const route=edge.path||ix.nodes.get(from).path||ix.nodes.get(to).path;
  const run=ix.graph.scenarios.find(s=>s.id===lens.scenario);
  let visit=-1;
  if(run){
    // Detail links start at this occurrence. A label elsewhere on the canvas
    // may also jump directly to the closest recorded occurrence of its edge.
    run.walk.forEach((id,i)=>{
      if(id!==from||run.walk[i+delta]!==to)return;
      if(from===lens.vertex&&i!==lens.visit)return;
      if(visit<0||Math.abs(i+delta-lens.visit)<Math.abs(visit-lens.visit))visit=i+delta;
    });
  }
  return {id:to,visit,scenario:visit<0?'':run.id,route};
}
function dispatchFlow(action,x,y){
  if(action==='flow-export-proof')return x==='exits'?download('saleor-checkout-exits.json',DATA.checkoutExits):
    download('saleor-checkout-branches.json',DATA.branchProof);
  const c=getChain(B.chain),ix=businessGraph(c);
  if(action==='flow-node'&&lens.tab==='race'){
    const {rows}=stockTraceSchedule(lens.stockTrace);
    const selected=rows.findIndex(r=>r.vertex===x);
    if(selected>=0)return openStockTrace(lens.stockTrace,selected);
  }
  if(action==='flow-json')return download('invaria-'+c.id+'.flow.json',ix.graph);
  const previous=$('.match-body')?.scrollTop||0,old=lens.tab;
  let mode='push',same=false;
  if(action==='flow-view'){
    if(lens.tab===(x==='tx'?'tx':'summary'))return;
    changeProjection(c,x==='tx'?'tx':'summary');
  }else {
    let scenario=lens.scenario,visit=-1,id=x;
    if(action==='flow-edge'){
      const edge=ix.graph.edges.find(e=>e.id===x);
      if(!edge)return;
      const next=followFlowEdge(ix,edge,y==='back');
      ({scenario,visit,id}=next);
      if(next.route)lens.path=next.route;
    }
    if(action==='flow-run'){
      const path=ix.graph.scenarios.find(z=>z.id===x);
      scenario=path?.id||'';
      id=y&&(path?.walk.includes(y)||(!path&&ix.nodes.has(y)))?y:path?.focus||lens.vertex;
    }
    if(action==='flow-visit'){
      const path=ix.graph.scenarios.find(z=>z.id===scenario);
      if(!path||!path.walk[+x])return;
      visit=+x;id=path.walk[visit];mode='replace';
    }
    if(!ix.nodes.has(id))return;
    if(visit<0&&scenario){
      const walk=ix.graph.scenarios.find(z=>z.id===scenario)?.walk;
      if(walk)visit=[lens.visit+1,lens.visit,lens.visit-1].find(i=>walk[i]===id)??-1;
    }
    const node=ix.nodes.get(id);
    same=old!=='tx';B.node=node.step;
    openLens('summary',true);
    selectBranch(c,id,scenario,visit);
    if(node.entities)setEntityFocus(node.entities[0].entity);
  }
  B.mobile=true;B.patch=0;B.sample=0;
  render();syncUrl(mode);
  if(same&&$('.match-body'))$('.match-body').scrollTop=previous;
  focusCatalog(true);
}
document.addEventListener('change',e=>{
  if(e.target.id==='flow-scenario')dispatchFlow('flow-run',e.target.value);
  if(e.target.id==='flow-locate'&&e.target.value)dispatchFlow('flow-node',e.target.value);
});

const checkoutFamilies={entry:'入口与重试',stock:'普通库存',payment:'支付与提前返回',preorder:'预购与混合订单'};
const checkoutPathLabel=v=>v.entry?'入口校验':v.path==='payment'?'支付对象':'交易记录';
function flowToolbar(c,ix,selected,run){
  const graph=ix.graph;
  const option=p=>`<option value="${p.id}" ${p.id===run?.id?'selected':''}>${esc(p.title)}</option>`;
  const options=c.id==='checkout'?Object.entries(checkoutFamilies).map(([key,label])=>
    `<optgroup label="${label}">${graph.scenarios.filter(p=>p.family===key).map(option).join('')}</optgroup>`).join(''):
    graph.scenarios.map(option).join('');
  const scenarios=graph.scenarios.length?`<label class="fl-select">${icon('route',14)}<select id="flow-scenario" aria-label="选择业务情景">
    <option value="">${c.id==='checkout'?'全部路径 · '+graph.scenarios.length+' 组实测':'全部路径 · 可回放循环'}</option>
    ${options}</select></label>`:'';
  const outcomes=graph.nodes.filter(n=>n.id!==n.step);
  const jump=`<label class="fl-select">${icon('locate-fixed',14)}<select id="flow-locate" aria-label="跳到业务分支">
    <option value="">定位分支</option>${outcomes.map(n=>`<option value="${n.id}">${esc(n.label)}</option>`).join('')}</select></label>`;
  const seek=run?`<div class="fl-walk"><div class="d-flex">${tag(run.illustration?'示意路径':'实测路径',run.illustration?'purple':'teal')}
    ${btn('flow-visit:0','从头看','text-link')}<span class="grow"></span>
    ${btn('flow-visit:'+(lens.visit-1),icon('chevron-left',14),'fl-control','上一个经过的节点',!lens.visit?'disabled':'')}
    <small>第 ${lens.visit+1} 步，共 ${run.walk.length} 步</small>
    ${btn('flow-visit:'+(lens.visit+1),icon('chevron-right',14),'fl-control','下一个经过的节点',lens.visit===run.walk.length-1?'disabled':'')}
    ${btn('flow-run:','看全图','text-link')}</div></div>`:'';
  const quick=!run&&c.id==='checkout'?btn('flow-node:short',icon('git-branch',13)+'库存不足','fl-quick'):'';
  return `<div class="match-heading flow-heading">${flowTabBar(false)}<span class="grow"></span>
      ${ib('flow-json','download','导出业务图 JSON','',15)}</div>
    <div class="fl-controls">${scenarios||'<span class="fl-detail">'+esc(c.actor)+'发起</span>'}<span class="grow"></span>${quick}${jump}</div>${seek}`;
}

// x coordinates use a 1000 unit viewBox. Label text and buttons remain HTML at
// natural size, while the connector geometry scales to the available column.
function businessLayout(c,graph){
  const height=62,stride=107,extra=domain.entryPoints[c.id].slice(1);
  const insert=extra.map(entry=>({entry,rank:graph.nodes.find(n=>n.id===entry.starts)?.rank})).filter(s=>s.rank!==undefined);
  const pos=new Map();
  const y=rank=>18+rank*stride+insert.filter(item=>item.rank<=rank).length*51;
  const last=Math.max(...graph.nodes.map(n=>n.rank));
  const occupied=new Set(graph.nodes.filter(n=>n.lane==='right').map(n=>n.rank));
  const useCenter=n=>c.id!=='checkout'&&n.lane==='left'&&!occupied.has(n.rank)&&
    !graph.edges.some(e=>e.kind==='loop'||e.route==='detour');
  for(const n of graph.nodes){
    const center=n.lane==='center'||useCenter(n);
    const x=center?500:n.lane==='right'?759:241,w=center?564:393,top=y(n.rank);
    pos.set(n.id,{x,w,y:top,h:height,left:x-w/2,right:x+w/2,mid:top+height/2,bottom:top+height});
  }
  return {pos,total:y(last)+height+22,insert};
}
function edgeDrawing(e,ix,pos){
  const a=pos.get(e.from),b=pos.get(e.to);
  const split=ix.outgoing.get(e.from).length>1;
  const join=ix.incoming.get(e.to).length>1;
  let d='',labelX=0,labelY=0,side=false;
  if(e.route==='outerLeft'||e.route==='outerRight'){
    const rail=e.route==='outerLeft'?14:986,sgn=rail===14?-1:1;
    const start=a.x+sgn*a.w/2,end=b.x+sgn*b.w/2;
    const v=a.y<b.y?1:-1;
    if(e.kind==='loop'&&a.x>500){
      // An in-function loop returns above its head, past the occupied side lane.
      d=`M${a.right} ${a.mid} H972 Q986 ${a.mid} 986 ${a.mid-10} V10 Q986 4 972 4 H${b.x+12} Q${b.x} 4 ${b.x} 11 V${b.y-2}`;
      labelX=986;labelY=(a.mid+8)/2;
    }else{
      d=`M${start} ${a.mid} H${rail-11*sgn} Q${rail} ${a.mid} ${rail} ${a.mid+10*v} V${b.mid-10*v} Q${rail} ${b.mid} ${rail-11*sgn} ${b.mid} H${end+4*sgn}`;
      labelX=rail;labelY=(a.mid+b.mid)/2;
    }
    side=true;
  }else if(e.route==='detour'){
    d=`M${a.right} ${a.mid} H973 Q986 ${a.mid} 986 ${a.mid+9} V${b.mid-9} Q986 ${b.mid} 973 ${b.mid} H${b.right+4}`;
    labelX=755;labelY=b.mid-13;
  }else if(a.y===b.y){
    d=`M${a.right} ${a.mid+4} H${b.left-3}`;labelX=(a.right+b.left)/2;labelY=a.mid-10;
  }else if(a.x===b.x){
    const offset=join&&a.x<500&&ix.incoming.get(e.to).some(z=>z.kind==='join'&&!z.route)?-29:0;
    const px=a.x+offset;
    d=`M${px} ${a.bottom} V${b.y-2}`;labelX=px;labelY=(a.bottom+b.y)/2-3;
  }else{
    const direction=b.x>a.x?1:-1;
    const sx=a.x+(split&&a.x===500?direction*68:split?direction*94:0);
    const ex=b.x+(join&&e.kind==='join'?-direction*115:0);
    const mid=(a.bottom+b.y)/2;
    d=`M${sx} ${a.bottom} V${mid-8} Q${sx} ${mid} ${sx+direction*16} ${mid} H${ex-direction*16} Q${ex} ${mid} ${ex} ${mid+8} V${b.y-2}`;
    labelX=(sx+ex)/2;labelY=mid;
  }
  return {d,labelX,labelY,side,vertical:/ V[-.\d]+$/.test(d)};
}
function businessCanvas(c){
  const ix=businessGraph(c),graph=ix.graph,selected=businessSelection(c);
  const {path:run,visits,edges}=flowVisits(graph,lens.scenario,ix);
  const {pos,total,insert}=businessLayout(c,graph);
  const pointer=(x,y)=>'left:'+x/10+'%;top:'+y+'px';
  const colors={normal:'#8593ab',failure:'#cf7148',success:'#229580',active:'#7055db',muted:'#cbd1dc',loop:'#4c79b7'};
  const defs=Object.entries(colors).flatMap(([k,col])=>['x','y'].map(dir=>`<marker id="fl-arrow-${k}-${dir}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="${dir==='y'?8:18}" markerHeight="${dir==='y'?18:8}" orient="auto" markerUnits="userSpaceOnUse" preserveAspectRatio="none"><path d="M0 0 L10 5 L0 10 Z" fill="${col}"/></marker>`)).join('');
  const labels=[];
  const paths=graph.edges.map(e=>{
    const {d,labelX,labelY,side,vertical}=edgeDrawing(e,ix,pos);
    const active=run?edges.has(e.id):e.from===selected.id||e.to===selected.id;
    const tone=run&&!active?'muted':e.kind==='failure'?'failure':e.kind==='loop'?'loop':active?'active':e.kind==='success'?'success':'normal';
    const caption=ix.nodes.get(e.from).label+' → '+ix.nodes.get(e.to).label+' · '+(e.signal||e.when);
    if(e.when!=='继续'&&(!insert.some(z=>z.entry.starts===e.to)))labels.push(btn('flow-edge:'+e.id,esc(e.when),'fl-guard '+tone+(side?' side':''),caption,'style="'+pointer(labelX,labelY)+'"'));
    return `<path data-edge="${e.id}" d="${d}" fill="none" stroke="${colors[tone]}" stroke-width="${active?2.2:1.45}" ${['loop','skip','event'].includes(e.kind)?'stroke-dasharray="5 3"':''} vector-effect="non-scaling-stroke" marker-end="url(#fl-arrow-${tone}-${vertical?'y':'x'})"><title>${esc(caption)}</title></path>`;
  }).join('');
  const nodes=graph.nodes.map(n=>{
    const p=pos.get(n.id),picked=selected.id===n.id,main=n.step===n.id;
    const stage=main?String(c.steps.indexOf(n.id)+1).padStart(2,'0'):'';
    const glyph=({result:'check',error:'circle-alert',wait:'clock',decision:'git-fork',branch:'git-branch',task:'refresh-cw'})[n.kind]||'arrow-right';
    const info=main?qualityMap.chains[c.id].steps[n.id]:null;
    const key=main&&n.kind==='step'?stage:icon(glyph,13);
    const count=visits.get(n.id)?.length||0;
    const title=`<span class="fl-title"><i>${key}</i><b>${esc(n.label)}</b>${count>1?'<em>×'+count+'</em>':''}</span><span class="fl-caption">${esc(n.caption)}</span>`;
    const dim=run&&!count?' bypass':'';
    return `<div class="fl-card ${n.kind} ${picked?'current':''}${dim}" data-vertex="${n.id}" style="${pointer(p.left,p.y)};width:${p.w/10}%;height:${p.h}px">
      ${btn('flow-node:'+n.id,title,'fl-hit '+(picked?'picked':''),'','aria-pressed="'+picked+'"')}
      ${info?btn('dm-tests:'+n.id,icon('flask-conical',12),'fl-tests '+testTone(info.tests),n.label+' · '+info.tests.length+' 项关联测试'):''}</div>`;
  }).join('');
  const entryButton=e=>btn('dm-api:'+e.starts,icon('route',15)+entryTag(e)+icon('chevron-right',13),'d-entry');
  const middle=insert.map(({entry})=>`<div class="fl-insert" style="top:${pos.get(entry.starts).y-66}px">${entryButton(entry)}</div>`).join('');
  return flowToolbar(c,ix,selected,run)+`<div class="match-body fl-scroll"><div class="fl-content">
      ${entryButton(domain.entryPoints[c.id][0])}
      <div class="fl-grid" aria-label="${esc(c.title)}业务有向图" style="height:${total}px">
        <svg aria-hidden="true" viewBox="0 0 1000 ${total}" preserveAspectRatio="none"><defs>${defs}</defs>${paths}</svg>
        ${labels.join('')}${middle}${nodes}
      </div></div></div>`;
}
