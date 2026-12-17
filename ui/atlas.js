// The same reader runs in the standalone file and in the existing app.
// The address stores only stable graph, node, reference and visit IDs.
const Atlas = (() => {
  const graphs=DATA.atlas;
  const index=new Map();
  const projects=new Map();
  let current, archive='', flash='', collapsed=false, focusTarget='', mobileTab='path';
  const navCache=new Map();
  const bundles=new Map();
  const entry=g=>g.repo||g.name;
  const extNames={standard:'标准库',library:'外部库',service:'外部服务',dynamic:'动态目标'};
  for (const g of graphs) {
    const key=entry(g);
    if (!projects.has(key)) projects.set(key,[]);
    projects.get(key).push(g);
    const nodes=new Map(g.nodes.map(n=>[n.id,n]));
    const refs=new Map([...g.nodes.flatMap(n=>n.refs),...g.context].map(r=>[r.id,r]));
    const links=new Map(),back=new Map(),origin=new Map();
    for (const n of g.nodes) {
      links.set(n.id,g.edges.filter(e=>e.from===n.id));
      for(const r of n.refs) origin.set(r.id,[n.id]);
    }
    for(const r of refs.values())for(const {to,why} of r.deps||[])if(to) {
      if(!back.has(to))back.set(to,[]);
      back.get(to).push({ref:r,why});
    }
    // Resolve a shortest known way into extra implementation details. An edge is
    // a documented reading relationship. It need not be a direct function call.
    const paths=new Map();
    for(const n of g.nodes)for(const r of n.refs)paths.set(r.id,[r.id]);
    for(const [id,path] of paths)for(const dep of refs.get(id)?.deps||[]) {
      if(!dep.to || paths.has(dep.to))continue;
      paths.set(dep.to,[...path,dep.to]); origin.set(dep.to,[...origin.get(id)]);
    }
    index.set(g.id,{g,nodes,refs,links,back,origin,paths});
  }
  const action=(key,body,cls='',title='',extra='')=>`<button type="button" data-at="${esc(key)}" class="${cls}"${title?' aria-label="'+esc(title)+'" title="'+esc(title)+'"':''} ${extra}>${body}</button>`;
  const control=(key,i,title,cls='')=>action(key,icon(i,16),'at-icon '+cls,title);
  const pressed=b=>'aria-pressed="'+(!!b)+'"';
  const codeName=ref=>filename(ref.file)+' · '+ref.line;
  const strong=t=>'<strong>'+esc(t)+'</strong>';
  const num=i=>String(i).padStart(2,'0');
  const active=()=>!!$('#root.at-shell');
  const isNarrow=()=>innerWidth<=820;
  const walkState=s=>s.run?s.run.id+'~'+s.visit:'_';
  const link=(s,extra={})=>{
    const x={...s,...extra};
    let route='#atlas/'+x.g.id+'/'+x.node.id+'/'+(x.chain.join('~')||'_')+'/'+walkState(x);
    if(x.full)route+='/full';
    if(x.via && x.chain.length)route+='/card~'+x.via;
    if(x.bundle)route+='/reading';
    return route;
  };
  function parse(hash) {
    const [,id,nodeId,trail,walk,...modes]=hash.split('/');
    const ctx=index.get(id)||index.get(graphs[0].id);
    const {g,nodes,refs,origin,paths}=ctx;
    let invalid=!!id&&!index.has(id);
    const [scenario,step]=walk?.split('~')||[];
    let run=walk==='_'?null:g.scenarios.find(s=>s.id===scenario) || g.scenarios.find(s=>s.walk.includes(nodeId||g.focus)) || g.scenarios[0];
    let node = nodes.get(nodeId) || nodes.get(g.focus);
    if(nodeId&&!nodes.has(nodeId)) invalid=true;
    const chain=[];
    if(trail&&trail!=='_') {
      const ids=trail.split('~');
      if (ids.length>64 || !ids.every(r=>refs.has(r))) invalid=true;
      else {
        // A direct link to a related implementation recovers its owning node.
        if(!node.refs.some(ref=>ref.id===ids[0])) {
          node=nodes.get(origin.get(ids[0])?.[0])||node;
          chain.push(...(paths.get(ids[0])||[]).slice(0,-1));
        }
        for(const ref of ids) {
          const top=chain.at(-1);
          if(top && ![...(refs.get(top).deps||[]).map(d=>d.to),...(ctx.back.get(top)||[]).map(d=>d.ref.id)].includes(ref)) {
            invalid=true;break;
          }
          chain.push(ref);
        }
      }
    }
    if (run && !run.walk.includes(node.id))run=g.scenarios.find(s=>s.walk.includes(node.id));
    const visit=run&&run.walk[+step]===node.id&&/^\d+$/.test(step)?+step:(run?.walk.indexOf(node.id)??-1);
    if(invalid)flash='链接里的位置不存在，已保留最近的可读位置。';
    const card=modes.find(t=>t.startsWith('card~'))?.slice(5);
    const via=chain.length&&g.question?.required.some(item=>item.ref===card)?card:'';
    const bundle=!!g.question&&modes.includes('reading');
    return {...ctx,run,node,visit,chain,via,bundle,full:modes.includes('full')&&chain.length>0};
  }
  function select(s,id,pos=-1,run=s.run) {
    if(run&&!run.walk.includes(id))run=s.g.scenarios.find(sc=>sc.walk.includes(id));
    const visit=run?.walk[pos]===id?pos:run?.walk.indexOf(id)??-1;
    return {...s,node:s.nodes.get(id),visit,run,chain:[],full:false,via:'',bundle:false};
  }
  function refLink(ctx,id) {
    const root=ctx.origin.get(id)?.[0];
    return link({...select(ctx,root,-1,ctx.g.scenarios.find(run=>run.walk.includes(root))||null),chain:ctx.paths.get(id)});
  }
  function sourceHref(g,ref) {
    if (!g.repo||g.indexed)return '';
    const file=ref?'/'+ref.file.split('/').map(encodeURIComponent).join('/')+'#L'+ref.line:'';
    return 'https://github.com/'+g.repo+'/'+(ref?'blob':'tree')+'/'+g.pin+file;
  }
  function external(href,body,cls='',title=''){
    return href?`<a class="${cls}" href="${esc(href)}" target="_blank" rel="noopener noreferrer" title="${esc(title)}">${body}</a>`:'';
  }
  function repoIcon(g,i){
    const icons={scau:'laptop',deepseek:'sparkles',pi:'terminal',harness:'blocks',redis:'layers',mysql:'database',cover:'layout-grid',java:'file-code-2'};
    return `<span class="at-project-icon at-color-${i%6}">${icon(icons[g.id]||'folder-git-2',17)}</span>`;
  }

  function navigation(s,formal=false){
    const chosen=formal?null:entry(s.g);
    return `<nav class="at-rail" aria-label="仓库导航">
      <div class="at-label">仓库<span>${projects.size}</span></div>
      <div class="at-project-list">${[...projects.values()].map(([g,...rest],i)=>{
        const selected=entry(g)===chosen;
        return `<div class="at-group ${selected?'at-here':''}">
          ${action('repo:'+g.id,repoIcon(g,i)+`<span>${strong(g.name)}<small>${esc(g.language)}</small></span>`+
            (rest.length?icon(selected?'chevron-down':'chevron-right',14):''),'at-project',g.name+' · '+g.category,selected?'aria-current="true"':'')}
          ${selected && rest.length?`<div class="at-children">${[g,...rest].map(f=>action('feature:'+f.id,esc(f.shortTitle||f.title),'at-feature '+(s.g===f?'at-on':''),f.title,s.g===f?'aria-current="page"':'')).join('')}</div>`:''}
        </div>`;
      }).join('')}</div>
      ${DATA.formal?`<div class="at-label at-method">分析方法</div><a class="at-formal-link ${formal?'at-here':''}" href="#formal">${icon('git-fork',17)}并发状态图<span>TLA+</span></a>`:''}
      ${archive?`<a class="at-home" href="${esc(archive)}">${icon('arrow-left',15)}返回库存历史对照</a>`:''}
      ${!DATA.standalone?`<a class="at-home" href="#saleor/overview">${icon('arrow-left',15)}返回项目全景</a>`:''}
      ${action('about',icon('info',15)+'来源与范围','at-home')}
    </nav>`;
  }
  function header(s,formal=false){
    const g=s.g;
    return `<header class="at-top">
      <div class="at-brand-wrap">
        ${control('menu','menu','切换仓库','at-nav-open')}
        ${action('home',MARK+'<span>Invaria</span>','at-brand','仓库阅读首页')}
        ${control('compact',collapsed?'panel-left-open':'panel-left-close',collapsed?'展开侧栏':'收起侧栏','at-compact')}
      </div>
      <div class="at-here-line">
        ${formal?`${icon('git-fork',18)}<b>并发状态图</b>`:
          action('menu',icon('folder-git-2',17)+`<b>${esc(g.name)}</b>${icon('chevron-down',14)}`,'at-picker','仓库与功能')+
          `<span class="at-slash">/</span>${action('about',icon('git-commit-horizontal',15)+'<code>'+esc(short(g.pin))+'</code>','at-pin','当前版本与证据范围')}`}
      </div>
      ${action('search',icon('search',16)+'<span>搜索功能、符号、文件</span>'+kbd('Ctrl K'),'at-search','搜索 · Ctrl K')}
      ${control('link','link-2','复制当前位置链接')}
      ${action('help',icon('book-open',17)+'<span>阅读指南</span>','at-guide','阅读指南')}
    </header>`;
  }
  function layout(s,body,formal=false) {
    return header(s,formal)+navigation(s,formal)+`<main class="at-main ${formal?'at-formal':''}">${body}</main>
      <dialog class="at-dialog" aria-labelledby="at-dialog-title"></dialog>`;
  }

  function scenarios(s) {
    const {g,run}=s;
    const options=[[null,'全部分支'],...g.scenarios.map(r=>[r.id,r.label||r.title||r.id])];
    return `<div class="at-paths"><div class="at-scenarios" role="group" aria-label="选择阅读路径">
      ${options.map(([key,label])=>action('run:'+(key||''),esc(label),'at-choice '+((run?.id||null)===key?'at-selected':''),'',pressed((run?.id||null)===key))).join('')}
    </div>${options.length>1?action('paths',options.length+icon('chevron-down',14),'at-all-paths','展开全部 '+options.length+' 条阅读路径'):''}</div>`;
  }
  function nodeIcon(n) {
    return n.kind==='decision'?'git-fork':n.kind==='error'?'circle-alert':n.terminal?'circle-check':'layers';
  }
  function nodeClass(n) {return n.kind==='error'?'at-err':n.terminal?'at-ok':n.kind==='decision'?'at-test':'at-step';}
  function nodeButton(s,node,pos,all=false) {
    const on=s.node===node && (!s.run||s.visit===pos);
    const repeats=s.run?.walk.slice(0,pos).filter(id=>id===node.id).length||0;
    const note=repeats?'第 '+(repeats+1)+' 次':node.entity||'';
    return action('node:'+node.id+':'+pos,
      `<span class="at-n-icon">${icon(nodeIcon(node),16)}</span><span>${strong(node.label)}${note&&!all&&note!==node.label?'<small>'+esc(note)+'</small>':''}</span>`,
      'at-block '+nodeClass(node)+(on?' at-node-focus':''),node.label,pressed(on)+' data-node="'+node.id+'"');
  }
  function edgeButton(s,e,compact=false,from=-1) {
    const target=s.nodes.get(e.to);
    const chosen=s.run&&s.run.walk[(from<0?s.visit:from)+1]===e.to;
    const marker=e.kind==='loop'?'rotate-ccw':'arrow-right';
    return action('edge:'+e.id+':'+from,`<span>${esc(e.when)}</span>${icon(marker,14)}${strong(target.label)}`,
      'at-route-edge '+(compact?'at-small-edge ':'')+(chosen?'at-chosen ':'')+nodeClass(target),
      e.when+'，转到'+target.label,'data-edge="'+e.id+'"');
  }
  function routeDiagram(s) {
    const {run,nodes,links}=s;
    const items=run?.walk || [...nodes.keys()];
    const graph=items.map((id,pos)=>{
      const n=nodes.get(id), outs=links.get(id);
      if (!run) return `<div class="at-row at-list-row">${nodeButton(s,n,pos,true)}
        <div class="at-options">${outs.map(e=>edgeButton(s,e,true,pos)).join('')||`<span class="at-exit">结果</span>`}</div></div>`;
      const next=outs.find(e=>e.to===items[pos+1]), alternatives=outs.filter(e=>e!==next);
      return `<div class="at-path-item">
          <div class="at-row">
            ${nodeButton(s,n,pos)}
            ${alternatives.length?`<div class="at-options">${alternatives.map(e=>edgeButton(s,e,true,pos)).join('')}</div>`:''}
          </div>
          ${next?`<div class="at-connector"><span>${next.kind==='loop'?icon('rotate-ccw',12):''}${esc(next.when)}</span></div>`:''}
        </div>`;
    }).join('');
    return `<section class="at-flow" aria-label="业务路径">
      <div class="at-cap"><h2>${icon('workflow',17)}业务图</h2>
        ${run?`${action('start','起点','at-endpoint','转到起点',s.visit===0?'disabled':'')}
          ${action('prev',icon('chevron-left',15),'at-icon','上一步',s.visit===0?'disabled':'')}<span>${s.visit+1} / ${items.length}</span>${action('next',icon('chevron-right',15),'at-icon','下一步',s.visit===items.length-1?'disabled':'')}
          ${action('end','结果','at-endpoint','转到结果',s.visit===items.length-1?'disabled':'')}`:
          `<span>${items.length} 个节点 · ${s.g.edges.length} 条分支</span>`}
      </div>
      <div class="at-path-scroll" tabindex="-1">
        <div class="at-column-names at-row"><span>${run?'当前路径':'业务节点'}</span><span>${run?'其他可能':'条件与去向'}</span></div>
        <div class="at-plot ${run?'':'at-all'}">${graph}</div>
      </div>
      ${action('notes',`<span>${strong(s.node.label)}${esc(s.node.summary)}</span>${icon('chevron-right',16)}`,'at-now','查看'+s.node.label+'的说明与源码')}
      </section>`;
  }
  const bundleButton=s=>s.g.question?action('bundle',icon('code-xml',16)+'关键代码','at-bundle-button','关键代码 · '+s.g.question.required.length+' 处'):'';
  function graphHead(s) {
    return `<div class="at-heading">
        <div><h1>${esc(s.g.title)}</h1>
        <p>${esc(s.g.purpose)}</p></div>
        <div class="at-heading-tools">${bundleButton(s)}
          ${action('about',icon('git-commit-horizontal',15)+'静态解读'+icon('chevron-down',13),'at-range','解读范围与来源')}
        </div>
      </div>
      ${scenarios(s)}`;
  }
  function details(s) {
    const {node:n,run,visit,nodes}=s;
    const context=run?.walk[visit-1];
    const incoming=context && s.links.get(context).find(e=>e.to===n.id);
    const next=s.links.get(n.id);
    return `<section class="at-notes" aria-label="节点说明">
      <div class="at-cap"><h2>${icon('book-open-text',17)}节点说明</h2>
        ${n.entity? action('entity',icon(n.virtual?'circle-dashed':'box',15)+esc(n.entity)+(n.virtual?' · 虚拟实体':'')+icon('chevron-down',13),'at-entity'):''}
      </div>
      <div class="at-aside-scroll">
        <div class="at-fact">
          ${incoming?`<div class="at-prior">${action('prev',esc(nodes.get(context).label),'at-prev-node')}${icon('arrow-right',13)}${esc(incoming.when)}</div>`:''}
          <h2>${esc(n.label)}</h2><p>${esc(n.summary)}</p>
        </div>
        ${next.length?`<div class="at-ways">${next.map(e=>edgeButton(s,e)).join('')}</div>`:''}
        <div class="at-links">
          <h3>${icon('code-xml',17)}对应源码 <small>${n.refs.length}</small></h3>
          ${n.refs.map(r=>action('source:'+r.id,`<span>${esc(r.why)}<small>${esc(codeName(r))} · ${r.lines.length} 行</small></span>${icon('chevron-right',16)}`,'at-ref','查看 '+r.symbol+'，'+r.why,'data-ref="'+r.id+'"')).join('')}
        </div>
      </div>
    </section>`;
  }

  // Collapse the shared indentation visually. Keep the text nodes intact, so
  // copying an excerpt still returns its original spacing.
  function commonIndent(rows) {
    let prefix;
    for(const line of rows) {
      if(!line.trim())continue;
      if(prefix==null)prefix=line.match(/^[ \t]*/)[0];
      while(prefix&&!line.startsWith(prefix))prefix=prefix.slice(0,-1);
      if(!prefix)break;
    }
    return prefix||'';
  }
  function codeLine(r,line,num,indent,interactive) {
    const prefix=indent&&line.startsWith(indent)?indent:'';
    const hidden=prefix?`<span class="at-indent">${prefix}</span>`:'';
    const visible=lineHtml(r,line.slice(prefix.length),num,interactive);
    return `<div class="at-line ${num===r.line?'at-mark':''}" data-line="${num}"><span>${num}</span><code>${hidden}${visible}</code></div>`;
  }
  // Match only literal, reviewed anchors from the graph. Never invent a link
  // because two files happen to contain a method with the same short name.
  function lineHtml(r,line,num,interactive=true) {
    const found=[];
    if (interactive)for(const d of r.deps||[]) {
      if(!d.to||!d.symbol|| (d.line && d.line!==num))continue;
      const pos=line.indexOf(d.symbol);
      if(pos>=0)found.push({pos,d});
    }
    let out='',cursor=0;
    for(const {pos,d} of found.sort((a,b)=>a.pos-b.pos||b.d.symbol.length-a.d.symbol.length)) {
      if(pos<cursor)continue;
      out+=highlight(line.slice(cursor,pos))+action('dep:'+d.to,esc(d.symbol),'at-inline',d.why);
      cursor=pos+d.symbol.length;
    }
    return out+highlight(line.slice(cursor));
  }
  function block(g,r,interactive=true) {
    const indent=commonIndent(r.lines);
    return `<section class="at-snippet" data-piece="${esc(r.id)}">
      <div class="at-location"><span>${icon('file-code',15)}<code>${esc(r.file)}</code></span>
        ${external(sourceHref(g,r),`原文件${icon('external-link',13)}`,'at-original','打开 GitHub 固定版本第 '+r.line+' 行')}</div>
      <div class="at-symbol"><strong>${esc(r.symbol)}</strong><em>${r.lines.length} 行</em>
        ${control('copy:'+r.id,'copy','复制 '+r.symbol+' 片段')}</div>
      <div class="at-code" aria-label="${esc(r.symbol)} 源码">${r.lines.map((line,i)=>codeLine(r,line,i+r.start,indent,interactive)).join('')}</div>
    </section>`;
  }
  function related(s,r) {
    const local=(r.deps||[]).filter(d=>d.to),ext=(r.deps||[]).filter(d=>d.external), incoming=s.back.get(r.id)||[];
    const owners=s.g.nodes.filter(n=>n.refs.some(x=>x.id===r.id));
    const parent=s.origin.get(r.id)?.[0];
    return `<div class="at-related">
      ${local.length?`<h3>相关源码 <small>${local.length}</small></h3><div class="at-link-set">${local.map(d=>{
        const target=s.refs.get(d.to);
        return action('dep:'+d.to,`<span>${esc(d.why)}<small>${esc(target.symbol)} · L${target.line}</small></span>${icon('arrow-up-right',14)}`,
          'at-dep',d.why+' · '+target.symbol,'data-dep="'+d.to+'"');
      }).join('')}</div>`:''}
      ${ext.length?`<h3>仓库外与未确定的部分</h3>${ext.map(d=>`<p class="at-foreign"><small>${esc(extNames[d.type])}</small><b>${esc(d.external)}</b>${esc(d.why)}</p>`).join('')}`:''}
      <div class="at-reverse">${icon('workflow',15)}<span>回到业务图</span>
        ${(owners.length?owners:[s.nodes.get(parent)]).filter(Boolean).map(n=>action('origin:'+n.id,esc(n.label)+icon('arrow-up-right',14),'at-reverse-link')).join('')}
      </div>
      ${incoming.length?`<details class="at-inbound"><summary>可从这些片段到达这里 · ${incoming.length}</summary>
        ${incoming.map(({ref,why})=>action('dep:'+ref.id,`<span>${esc(why)}<small>${esc(ref.symbol)} · L${ref.line}</small></span>${icon('corner-up-left',14)}`,'at-ref')).join('')}</details>`:''}
    </div>`;
  }
  function codeView(s) {
    const ids=s.chain,ref=s.refs.get(ids.at(-1)),prior=s.refs.get(ids.at(-2));
    const via=prior?.deps?.find(d=>d.to===ref.id);
    const anchor=via?.line||prior?.line;
    const question=via?.why || '';
    return `<section class="at-notes at-code-panel" aria-label="源码与相关实现">
      <div class="at-cap at-code-bar">
        ${control('back','arrow-left',prior?'返回上个片段':'返回说明')}
        <div class="at-crumbs">${action('close',esc(s.node.label),'at-crumb')}
          ${ids.length>2?action('trail','…','at-crumb','查看本次阅读路径'):''}
          ${prior?icon('chevron-right',13)+action('back',esc(prior.symbol),'at-crumb',prior.symbol):''}
          ${icon('chevron-right',13)}<b>${esc(ref.symbol)}</b></div>
        ${control('full',s.full?'shrink':'expand',s.full?'返回并排阅读':'放大源码')}
        ${control('close','x','关闭源码，回到业务图')}
      </div>
      <div class="at-aside-scroll">
        ${s.via?action('return-card',icon('corner-up-left',15)+'回到关键代码 · 第 '+
          (s.g.question.required.findIndex(item=>item.ref===s.via)+1)+' 处','at-return-card'):''}
        ${prior?`<div class="at-origin">
          <div>${action('back',icon('arrow-left',14)+esc(prior.symbol)+' · L'+anchor,'at-return')}
          ${action('compare',icon(s.full?'panel-left-close':'panels-top-left',14)+(s.full?'收起对照':'并排对照'),'at-compare')}</div>
          ${s.full?'':`<code>${esc(prior.lines[anchor-prior.start])}</code>`}
        </div>`:''}
        <div class="at-code-columns ${prior&&s.full?'at-compare-on':''}">
          ${prior&&s.full?`<div class="at-old"><p class="at-why">${esc(prior.why)}</p>${block(s.g,prior,false)}</div>`:''}
          <div class="at-new">
            <div class="at-why">${question?strong(question):''}<p>${esc(ref.why)}</p></div>
            ${block(s.g,ref)}
            ${related(s,ref)}
          </div>
        </div>
      </div>
    </section>`;
  }
  function reading(s) {
    const code=s.chain.length>0;
    return `<div class="at-body ${s.full?'at-fullscreen':''} ${mobileTab==='notes'||code?'at-details-tab':''}">
       ${graphHead(s)}
       <div class="at-view-switch">
        ${action('graph',icon('workflow',15)+'业务图','','',pressed(!code&&mobileTab!=='notes'))}
        ${action('notes',icon('book-open-text',15)+(code?'源码':'节点说明'),'','',
          pressed(code||mobileTab==='notes'))}
        ${bundleButton(s)}
       </div>
       <div class="at-work">
         ${routeDiagram(s)}
         ${code?codeView(s):details(s)}
       </div>
       <div class="at-limits">${icon('info',14)}<span>${esc(s.g.boundary)}</span></div>
    </div>`;
  }
  function about(s) {
    const g=s.g,m=g.metrics;
    return `<div class="at-meta">
      <h3>${esc(g.name)} · ${esc(g.language)}</h3>
      <p>${esc(g.boundary)}</p>
      <p>根据${g.indexed?'本地源码索引快照':'固定提交'}中的代码整理。路径为静态解读，阅读器没有运行这些应用。节点归组和片段间的关系来自图中的标注，跳转也包括声明、数据来源和测试。</p>
      <div class="at-source-id">${icon('git-commit-horizontal',16)}
        ${external(sourceHref(g),esc(g.repo)+icon('external-link',14),'at-gh','查看固定提交')}
        <code>${esc(g.pin)}</code></div>
      <h3>本图范围</h3>
      <div class="at-stats">${[[m.nodes,'节点'],[m.edges,'连线'],[m.outcomes,'结果'],[m.files,'文件'],[m.refs,'片段'],[m.lines,'去重行']].map(([number,label])=>`<div>${strong(number)}${label}</div>`).join('')}</div>
      <p>每个节点首个片段的中位长度为 ${m.medianFirstLines} 行。共标注 ${m.locals} 条本仓关联，${m.external} 条外部或待确认的依赖。</p>
      <details><summary>文件与内容指纹</summary>${Object.entries(g.files).map(([file,v])=>`<div class="at-digest">${esc(file)}<code>SHA-256 · ${esc(v.sha256)}</code></div>`).join('')}</details>
      ${g.license?`<details><summary>${esc(g.name)} · ${esc(g.license.file)}</summary><pre>${esc(g.license.content)}</pre></details>`:''}
      <details><summary>图标和字体许可</summary><pre>${esc(LICENSES)}</pre></details>
      </div>`;
  }
  function help() {
    return `<div class="at-meta"><h3>先看结果</h3>
      <p>从侧栏选仓库和问题。路径上方可切换情景，点其他分支就能改看不同结果。“全部分支”列出每个节点的全部出口，回环标出再次到达的位置。</p>
      <h3>再看实现</h3>
      <p>选中节点后，先读说明和去向。有疑问再打开对应源码，紫色行是当前依据。带下划线的标识符和相关问题都可以继续追查。“关键代码”汇集本题涉及的几处原文，省略号代表未展开的行。</p>
      <h3>保留上一步</h3>
      <p>追到下一个片段后，仍能看到上一个片段的关键行。“并排对照”可同时看两处上下文。左箭头或 Esc 返回一层，× 直接回到业务图。</p>
      <h3>查找与分享</h3>
      <p>用 Ctrl K 搜索已收录的节点、文件和符号。复制链接会保留当前情景、访问次数和阅读路径。离线链接需要同一份本地 HTML，外部原文件链接需要网络。</p></div>`;
  }
  function searchResults(term) {
    const tokens=term.toLowerCase().split(/\s+/u).filter(Boolean);
    const matches=(...parts)=>tokens.every(t=>parts.join(' ').toLowerCase().includes(t));
    const rows=[];
    const choice=(key,iconName,label,sub)=>{
      if(rows.length<80)rows.push(action(key,icon(iconName,17)+`<span>${strong(label)}<small>${esc(sub)}</small></span>`,'at-hit'));
    };
    for(const ctx of index.values()){
      const {g}=ctx;
      if(matches(g.name,g.title,g.category,g.purpose,g.language))choice('feature:'+g.id,'folder-git-2',g.title,g.name+' · '+g.language);
    }
    if(tokens.length)for(const ctx of index.values()) {
      const {g}=ctx;
      for(const n of g.nodes)if(matches(g.name,n.label,n.entity,n.summary))choice('hit:'+g.id+':'+n.id,'workflow',n.label,g.name+' · '+g.title);
      for(const r of ctx.refs.values())if(matches(g.name,r.symbol,r.file,r.why,r.match,...r.lines))
        choice('find:'+g.id+':'+r.id,'code-xml',r.symbol,g.name+' · '+codeName(r)+' · '+r.why);
    }
    return rows.join('')||'<p class="at-empty">已收录的片段中没有找到匹配项。</p>';
  }
  function show(title,body,cls='',tools='') {
    const modal=$('.at-dialog');
    modal.className='at-dialog '+cls;
    modal.innerHTML=`<div class="at-cap"><h2 id="at-dialog-title">${esc(title)}</h2>${tools}${control('dismiss','x','关闭')}</div>
      <div class="at-dialog-body">${body}</div>`;
    modal.showModal();
    $('#at-query',modal)?.focus();
    $('.at-group.at-here',modal)?.scrollIntoView({block:'nearest'});
  }
  function modalView(key,s) {
    if(key==='menu')return show('仓库与功能',navigation(s,!!s.formal),'at-menu-dialog');
    if(key==='paths')return show('切换阅读路径',scenarios(s),'at-path-dialog');
    if(key==='search')return show('搜索仓库、节点和源码',
      `<label class="at-filter">${icon('search',17)}<input id="at-query" aria-label="搜索关键词" placeholder="如 到期日、package_fee、db.c" autocomplete="off"></label>
        <div class="at-hits">${searchResults('')}</div>`,'at-search-dialog');
    if(key==='help')return show('阅读指南',help());
    if(key==='about')return show('来源与范围',s.formal?'<div class="at-meta"><p>并发状态图仅表示选定边界内的状态转换。模型、配置及源码映射可在图中分别查看。</p><details><summary>图标和字体许可</summary><pre>'+esc(LICENSES)+'</pre></details></div>':about(s));
    if(key==='trail')return show('本次阅读路径',s.chain.map((id,i)=>{
      const r=s.refs.get(id);
      return action('trail-to:'+i,strong(num(i+1))+`<span>${esc(r.symbol)}<small>${esc(codeName(r))} · ${esc(r.why)}</small></span>`,'at-hit');
    }).join(''));
    if(key==='entity')return show(s.node.entity+' · 关联节点',graphs.filter(g=>entry(g)===entry(s.g)).map(g=>{
      return g.nodes.filter(n=>n.entity===s.node.entity).map(n=>action('hit:'+g.id+':'+n.id,
        icon(nodeIcon(n),16)+`<span>${strong(n.label)}<small>${esc(g.title)} · ${esc(n.summary)}</small></span>`,'at-hit')).join('');
    }).join(''));
  }


  function referenceBundle(s) {
    const q=s.g.question;
    if(!q)return;
    const cards=q.required.map(({ref,lines},i)=>{
      const r=s.refs.get(ref);
      const indent=commonIndent(lines.map(n=>r.lines[n-r.start]));
      const visible=[];
      for(const [j,line] of r.lines.entries()){
        const n=r.start+j;
        if(lines.includes(n)){
          if(visible.length&&!lines.includes(n-1))visible.push('<div class="at-gap">…</div>');
          visible.push(codeLine(r,line,n,indent,false));
        }
      }
      const owner=s.nodes.get(s.origin.get(ref)?.[0]);
      return `<section class="at-bundle-card" data-card="${ref}" tabindex="-1" aria-label="第 ${i+1} 处 · ${esc(r.symbol)}">
        <div class="at-focus-label"><small>${num(i+1)}</small>${strong(r.symbol)}
        ${action('hit:'+s.g.id+':'+owner.id,esc(owner.label)+icon('arrow-up-right',13),'at-reverse-link')}</div>
        <p>${esc(r.why)}</p>
        <div class="at-code">${visible.join('')}</div>
        ${action('card:'+ref,esc(codeName(r))+' · 查看上下文'+icon('arrow-right',14),'at-from-source')}
      </section>`;
    });
    const first=q.startCount??Math.min(cards.length,4);
    const count=cards.length>first?'先看 '+first+' 处':cards.length+' 处';
    const extra=q.startCount?'核对来源与例外':'其余代码';
    const hidden=q.required.slice(first);
    const toggle=hidden.length?action('checks','还可核对 '+hidden.length+' 处'+icon('chevron-down',14),
      'at-checks-toggle','','aria-expanded="false" aria-controls="at-checks"'):'';
    const links=hidden.length?`<div id="at-checks" hidden>${hidden.map(({ref},i)=>
      action('jump-card:'+ref,`<small>${num(first+i+1)}</small><span>${esc(s.refs.get(ref).why)}</span>${icon('arrow-right',14)}`,'at-check-link')).join('')}</div>`:'';
    show('关键代码 · '+count,`${links}<div class="at-bundle-info"><h2>${esc(q.question)}</h2>
      <p>${esc(q.answer)}</p></div><div class="at-bundle-list">${cards.slice(0,first).join('')}</div>
      ${cards.length>first?`<details class="at-bundle-more"><summary>${extra} · 余下 ${cards.length-first} 处</summary>
        <div class="at-bundle-list">${cards.slice(first).join('')}</div></details>`:''}
      ${q.note?`<p class="at-bundle-note">${esc(q.note)}</p>`:''}`,'at-bundle',toggle);
    const saved=bundles.get(s.g.id);
    if(saved?.route===s.route){
      const more=$('.at-bundle-more');
      if(more)more.open=saved.expanded;
      const card=$('[data-card="'+saved.ref+'"] .at-from-source');
      $('.at-dialog-body').scrollTop=saved.scroll;
      card?.focus({preventScroll:true});
      card?.scrollIntoView({block:'nearest'});
    }
  }
  function toggleChecks(open) {
    const list=$('#at-checks'), button=$('.at-checks-toggle');
    const body=$('.at-dialog-body');
    if(open) {
      list.dataset.before=body.scrollTop;
      body.scrollTop=0;
    }
    list.hidden=!open;
    button.setAttribute('aria-expanded',String(open));
    if(!open)body.scrollTop=Number(list.dataset.before)||0;
  }
  function focusCard(ref) {
    toggleChecks(false);
    $('.at-bundle-more').open=true;
    const card=$('[data-card="'+ref+'"]');
    card.focus({preventScroll:true});
    card.scrollIntoView({block:'start'});
  }
  function openBundle(s) {
    bundles.delete(s.g.id);
    history.pushState({atlasParent:s.route},'',link(s,{bundle:true}));
    render();
  }
  function closeBundle(s) {
    if(history.state?.atlasParent)return history.back();
    history.replaceState(null,'',link(s,{bundle:false}));
    render();
  }
  function returnToCard(s) {
    let saved=bundles.get(s.g.id);
    if(saved?.ref!==s.via) {
      const route=link(s,{chain:[],via:'',full:false,bundle:true});
      saved={ref:s.via,route,scroll:0,expanded:true};
      bundles.set(s.g.id,saved);
    }
    if(history.state?.atlasCard===saved.route)return history.back();
    go(saved.route);
  }
  function capture() {
    if(!active()||!current?.route||current.formal)return;
    const item=document.activeElement;
    const action=item?.dataset?.at;
    const at=action&&$$('[data-at]').filter(el=>el.dataset.at===action).indexOf(item);
    const state={path:$('.at-path-scroll')?.scrollTop||0,detail:$('.at-aside-scroll')?.scrollTop||0,
      action,at,top:$('.at-body')?.scrollTop||0,tab:mobileTab};
    navCache.set(current.route,state);
    navCache.set(link(current),state);
    while(navCache.size>100)navCache.delete(navCache.keys().next().value);
  }
  let railScroll=0;
  function fitPaths() {
    const path=$('.at-body .at-paths');
    if(!path || !path.offsetWidth)return;
    const options=$('.at-scenarios',path), chosen=$('.at-selected',path);
    path.classList.toggle('at-overflow',options.scrollWidth>path.clientWidth+1);
    if(options.scrollWidth>options.clientWidth && chosen) {
      options.scrollLeft=chosen.offsetLeft-options.offsetLeft-(options.clientWidth-chosen.offsetWidth)/2;
    }
  }
  function render() {
    const route=location.hash;
    const previous=current;
    if(!active()&&!DATA.standalone)
      archive=$('.lc-archive')&&typeof lcHash==='function'?lcHash():'';
    capture();
    if(active())railScroll=$('.at-project-list')?.scrollTop||0;
    const formal=!!DATA.formal&&/^#formal(\/|$)/.test(route);
    const s=parse(formal?'#atlas':route);
    current={...s,formal,route:route||'#atlas'};
    const root=$('#root');
    root.className='at-shell'+(collapsed?' at-collapsed':'');
    const restored=navCache.get(current.route);
    const requested=focusTarget;
    focusTarget='';
    if(requested)mobileTab=requested;
    else mobileTab=restored?.tab||'path';
    const path=route.slice('#formal'.length).replace(/^\//,'');
    document.title=formal?'Invaria · 并发状态图':'Invaria · '+s.g.name+' · '+s.g.title;
    root.innerHTML=layout(s,formal?renderFormal(path):reading(s),formal);
    const rail=$('.at-project-list');
    rail.scrollTop=railScroll;
    if(formal) {
      if(typeof afterFormal==='function') afterFormal(path);
      return;
    }
    const selected=$('.at-node-focus'),pane=$('.at-path-scroll'),note=$('.at-aside-scroll');
    fitPaths();
    const currentProject=$('.at-group.at-here');
    if(currentProject?.offsetHeight)currentProject.scrollIntoView({block:'nearest'});
    if(restored){
      pane.scrollTop=restored.path;
      note.scrollTop=restored.detail;
      $('.at-body').scrollTop=restored.top;
    }else if(previous?.g===s.g && previous?.run===s.run){
      const earlier=navCache.get(previous.route);
      pane.scrollTop=earlier?.path||0;
    }
    if(selected && !s.full && selected.offsetHeight) {
      const p=pane.getBoundingClientRect(),b=selected.getBoundingClientRect();
      if(b.top<p.top+(s.visit>0?44:0)||b.bottom>p.bottom) pane.scrollTop+=b.top-p.top-Math.max(0,(p.height-b.height)/2);
    }
    let focus;
    if(restored?.action && !requested){
      const candidates=$$('[data-at]').filter(n=>n.dataset.at===restored.action);
      focus=candidates[restored.at]||candidates[0];
    }
    if(requested==='notes'&&s.chain.length)focus=$('.at-code-bar [data-at="back"]');
    if(!focus&&previous)focus=isNarrow()&&mobileTab==='notes'||s.full?$('.at-aside-scroll button'):selected;
    if(focus?.offsetHeight)focus.focus({preventScroll:true});
    if(s.bundle)referenceBundle(current);
    if(flash){toast(flash,'info');flash='';}
  }
  function go(hash,desired='') {
    focusTarget=desired;
    if(location.hash===hash)render(); else location.hash=hash;
  }
  function move(s,delta) {
    const pos=s.visit+delta, id=s.run?.walk[pos];
    if(id)go(link(select(s,id,pos)),mobileTab);
  }
  function chooseEdge(s,edge,pos) {
    const start=pos>=0?pos:s.visit;
    if(!s.run)return go(link(select(s,edge.to,-1,null)),'notes');
    const from=s.run.walk.slice(0,start+1);
    let target=null,position=-1;
    for(const run of [s.run,...s.g.scenarios]) {
      if(run.walk[start+1]===edge.to && from.every((id,i)=>run.walk[i]===id)){
        target=run;position=start+1;break;
      }
      if(target)continue;
      const at=run.walk.findIndex((id,i)=>id===edge.from && run.walk[i+1]===edge.to);
      if(at>=0){target=run;position=at+1;}
    }
    go(link(select(s,edge.to,position,target)),'notes');
  }
  function act(value) {
    const s=current;
    const [key,a,b]=value.split(':');
    const modal=$('.at-dialog');
    if(key==='dismiss'){modal.close();if(s.bundle)closeBundle(s);return;}
    if(key==='checks')return toggleChecks($('#at-checks').hidden);
    if(key==='jump-card')return focusCard(a);
    if(key==='card'){
      const scroll=$('.at-dialog-body').scrollTop;
      bundles.set(s.g.id,{route:s.route,ref:a,scroll,expanded:!!$('.at-bundle-more')?.open});
      modal.close();
      history.pushState({atlasCard:s.route},'',refLink(s,a)+'/card~'+a);
      focusTarget='notes';
      return render();
    }
    if(modal.open)modal.close();
    if(['about','menu','search','help','trail','entity','paths'].includes(key))return modalView(key,s);
    switch(key){
      case 'compact':collapsed=!collapsed;return render();
      case 'home':return go('#atlas','path');
      case 'link':return copyText(location.href);
      case 'copy':return copyText(s.refs.get(a).lines.join('\n'));
      case 'feature':case 'repo':return go('#atlas/'+a,'path');
      case 'find':return go(refLink(index.get(a),b),'notes');
      case 'hit':return go('#atlas/'+a+'/'+b,'notes');
      case 'run':{
        const run=s.g.scenarios.find(r=>r.id===a)||null;
        const id=!run||run.walk.includes(s.node.id)?s.node.id:run.walk.includes(s.g.focus)?s.g.focus:run.walk.at(-1);
        return go(link(select(s,id,run===s.run?s.visit:-1,run)),'path');
      }
      case 'node':return go(link(select(s,a,+b)),'notes');
      case 'edge':return chooseEdge(s,s.g.edges.find(e=>e.id===a),+b);
      case 'origin':return go(link(select(s,a,a===s.node.id?s.visit:-1)),'path');
      case 'source':return go(link(s,{chain:[a]}),'notes');
      case 'dep': {
        const at=s.chain.indexOf(a);
        const chain=at>=0?s.chain.slice(0,at+1):[...s.chain,a];
        if(chain.length>64)return toast('路径较长，请从当前节点重新进入。','info');
        return go(link(s,{chain}),'notes');
      }
      case 'prev':return move(s,-1);
      case 'next':return move(s,1);
      case 'start':return move(s,-s.visit);
      case 'end':return move(s,s.run.walk.length-1-s.visit);
      case 'full':case 'compare':return go(link(s,{full:!s.full}),'notes');
      case 'trail-to':return go(link(s,{chain:s.chain.slice(0,+a+1)}),'');
      case 'back':{
        if(s.via && s.chain.at(-1)===s.via)return returnToCard(s);
        return go(link(s,{chain:s.chain.slice(0,-1),full:s.chain.length>1&&s.full}),'');
      }
      case 'close':return go(link(s,{chain:[],full:false}),'');
      case 'notes':return go(link(s),'notes');
      case 'graph':return go(link(s,{chain:[],full:false}),'path');
      case 'bundle':return openBundle(s);
      case 'return-card':return returnToCard(s);
    }
  }

  document.defaultView?.addEventListener('resize',fitPaths);
  document.fonts?.ready.then(fitPaths);
  document.addEventListener('click',event=>{
    if(!active())return;
    const modal=event.target.closest('.at-dialog');
    if(modal===event.target) {
      const box=modal.getBoundingClientRect();
      if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)act('dismiss');
      return;
    }
    const item=event.target.closest('[data-at]');
    if(item&&!item.disabled){act(item.dataset.at);return;}
    const formal=event.target.closest('[data-act]');
    if(current.formal && formal?.dataset.act?.startsWith('formal-')&&!formal.disabled)
      handleFormal(formal.dataset.act,formal,event);
  });
  document.addEventListener('input',event=>{
    if(active() && event.target.id==='at-query')$('.at-hits').innerHTML=searchResults(event.target.value);
  });
  document.addEventListener('keydown',event=>{
    if(!active()||event.isComposing)return;
    const modal=$('.at-dialog');
    if(modal.open && current.bundle) {
      if(event.key==='Escape'){
        event.preventDefault();
        if($('#at-checks')?.hidden===false){
          toggleChecks(false);$('.at-checks-toggle').focus();
        } else act('dismiss');
      }
      return;
    }
    if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='k'){
      event.preventDefault();if(modal.open)modal.close();else act('search');return;
    }
    if(modal.open) {
      if(event.target.id==='at-query' && event.key==='Enter'){
        event.preventDefault();$('.at-hit',modal)?.click();
      }
      return;
    }
    if(current.formal || event.target.closest('input,textarea,select') || event.altKey||event.metaKey||event.ctrlKey)return;
    if(event.key==='Escape') {
      if(current.full)act('full');
      else if(current.chain.length)act('back');
      else if(isNarrow()&&mobileTab==='notes')act('graph');
    } else if(!current.chain.length && current.run && ['ArrowLeft','ArrowRight'].includes(event.key)){
      event.preventDefault();move(current,event.key==='ArrowLeft'?-1:1);
    }
  });
  return {render};
})();

