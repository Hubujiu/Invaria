// The entity stays in place as the reader moves between interleavings.
// The same (entity, member) pair is used by the index, graph and inspector.
function renderLensB(ctx) {
  const {case: study, topic, entities, evidence, mode, run, step, index, playing} = ctx;
  const root = mode.root;
  const entity = entities[root];
  const kind = {class:'类', entity:'实体', table:'数据表', service:'服务', virtual:'虚拟实体'};
  const glyph = {class:'braces', entity:'box', table:'database', service:'blocks', virtual:'circle-dashed'};
  const ref = (id, field) => 'lc-ref:'+id+(field?':'+field:'');
  const member = (id, field) => {
    const item = entities[id];
    return [...item.fields,...item.actions].find(f=>f.id===field);
  };
  const reference = (item, label='') => {
    const {entity:id,field} = item;
    const target = entities[id], part = member(id,field);
    const text = label || target.name+(part?' · '+part.name:'');
    return btn(ref(id,field),esc(text)+icon('arrow-up-right',12),'lb-link',
      text+' · '+target.symbol+(part?'.'+part.symbol:''));
  };
  const source = (key, full=false) => {
    const row = evidence[key];
    if (!row) return '';
    const location = filename(row.file)+' · L'+row.line;
    return btn('lc-code:'+key,icon('code-xml',15)+(full?'<span>'+esc(location)+'</span>':''),
      'lb-source'+(full?' lb-file':''),'查看实现 · '+row.file+' · L'+row.line+' · '+row.label);
  };

  function entityIndex() {
    const selected = step.entity===root?step.field:null;
    const members = (title,items,method) => {
      if (!items.length) return '';
      return `<section class="lb-members"><h3>${title}<small>${items.length}</small></h3>
        ${items.map(m=>btn(ref(root,m.id),
          icon(method?'braces':'circle-dot',13)+'<span>'+esc(m.name)+'</span><code>'+esc(m.symbol)+'</code>',
          'lb-member'+(selected===m.id?' lb-selected':''),entity.name+' · '+m.name+' · '+m.summary)).join('')}
      </section>`;
    };
    // A reverse link is a real incoming reference. Don't reuse its field on
    // the source entity: the field is owned by the target at the other end.
    const neighbours = new Map();
    for (const link of entity.links) if (link.entity!==root) neighbours.set(link.entity,{out:link});
    for (const [key,other] of Object.entries(entities)) {
      const incoming = other.links.find(l=>l.entity===root);
      if (key!==root && incoming) neighbours.set(key,{...neighbours.get(key),incoming});
    }
    const links = [...neighbours].map(([id,{out,incoming}])=>{
      const target = entities[id];
      const relation = [out?.label,incoming?.label].filter(Boolean).join(' · ');
      const arrow = out&&incoming?'arrow-right-left':out?'arrow-right':'arrow-left';
      return btn(ref(id,out?.field),icon(glyph[target.kind]||'box',14)+
        '<span>'+esc(target.name)+'</span><small>'+esc(kind[target.kind])+'</small>'+icon(arrow,13),
        'lb-neighbour'+(step.entity===id?' lb-selected':''),target.name+' · '+relation);
    }).join('');
    const extra = members('动作',entity.actions,true)+(links?
      `<section class="lb-members lb-links"><h3>实体关系<small>${neighbours.size}</small></h3>${links}</section>`:'');
    return `<aside class="lb-profile" aria-label="实体索引">
      <div class="lb-identity">
        ${btn(ref(root),`<span class="lb-mark">${icon(glyph[entity.kind]||'box',23)}</span>
          <span><b>${esc(entity.name)}</b><small>${esc(kind[entity.kind])} · ${esc(entity.symbol)}</small></span>${icon('arrow-up-right',16)}`,
          'lb-name','查看'+entity.name+'详情')}
        <p>${esc(entity.summary)}</p>
      </div>
      ${members('属性',entity.fields,false)}
      ${extra?`<details class="lb-more" ${innerWidth>740?'open':''}>
        <summary>${entity.actions.length?'动作 '+entity.actions.length:''}${links?'　关系 '+neighbours.size:''}${icon('chevron-down',14)}</summary>${extra}
      </details>`:''}
    </aside>`;
  }

  function flowGraph() {
    const nodes = new Map(mode.flows.map(node=>[node.id,node]));
    const placed = new Set();
    // The actual edges determine the layout. Sibling exits are alternatives,
    // including the early return; a merge or a loop is an explicit jump.
    const branch = (node,narrow=false) => {
      if (placed.has(node.id)) return btn('lc-flow:'+node.id,icon('corner-down-right',13)+esc(node.label),'lb-jump');
      placed.add(node.id);
      const current = node.id===step.node;
      const edges = node.branches;
      const twin = edges.length===2 && !narrow;
      const symbol = edges.length>1?'git-fork':edges.length?'layers':'arrow-right-to-line';
      const part = member(node.entity,node.field);
      const caption = narrow?part?.name:'';
      const below = edges.map(({to,when})=>{
        const child = nodes.get(to);
        const arrow = btn('lc-flow:'+to,icon('arrow-down',14)+esc(when),'lb-edge','前往'+child.label+' · '+when);
        return '<li>'+arrow+branch(child,narrow||twin)+'</li>';
      }).join('');
      const condition = node.predicate?btn('lc-code:'+(node.predicateCode||node.code),
        '<code>'+esc(node.predicate)+'</code>','lb-condition','查看条件 · '+node.predicate):'';
      return `<div class="lb-node${current?' lb-selected':''}">
          ${btn('lc-flow:'+node.id,`<span class="lb-symbol">${icon(symbol,13)}</span><b>${esc(node.label)}</b>`,
            'lb-node-title',node.label+' · '+node.detail,'aria-pressed="'+current+'"')}
          ${source(node.code)}
          ${condition}
          ${node.result?'<code class="lb-return">'+esc(node.result)+'</code>':''}
          ${reference(node,caption)}
        </div>
        ${edges.length?'<ul class="lb-out'+(twin?' lb-split':edges.length>1?' lb-alternatives':'')+'">'+below+'</ul>':''}`;
    };
    return `<section class="lb-flow" tabindex="-1" data-lc-panel="flow" aria-label="动作流程图">
      <div class="lb-section-head">${icon('workflow',17)}<h2>动作流程</h2>
        <small>${mode.flows.length} 个节点</small>
        ${btn('lc-jump:record','查看时序'+icon('arrow-right',13),'lb-jump-panel')}</div>
      <div class="lb-diagram">${branch(mode.flows[0])}</div>
    </section>`;
  }

  function timeline() {
    const actors = [...new Set(run.steps.map(s=>s.actor))];
    // Give A and B stable lanes even when B moves first.
    if (actors.includes('A')&&actors.includes('B')) {
      actors.splice(0,actors.length,'A',...actors.filter(a=>a!=='A'&&a!=='B'),'B');
    }
    const names = actors.map(actor=>{
      const label = /^[AB]$/.test(actor)?(topic==='stock'?'请求 ':'用户 ')+actor:actor;
      const target = topic==='payment'?({A:'payer',B:'payee','中间层':'transfer'})[actor]:
        topic==='account'?({'用户':'credentials','账户':'account'})[actor]:
        root==='stock'?'request':null;
      return target?reference({entity:target},label):'<b>'+esc(label)+'</b>';
    }).join('');
    const runs = mode.runs.map(r=>{
      const selected = r.id===run.id;
      const title = r.label+' · '+r.summary;
      return btn('lc-run:'+r.id,icon(r.failed?'circle-alert':'circle-check',13)+esc(topic==='stock'?r.id:r.label),
        'lb-run'+(r.failed?' lb-failed':'')+(selected?' lb-selected':''),title,'aria-pressed="'+selected+'"');
    }).join('');
    const nav = (action,g,title,disabled=false) => btn('lc-'+action,icon(g,16),'lb-control',title,disabled?'disabled':'');
    const rows = run.steps.map((s,i)=>{
      const lanes = actors.map((actor,k)=>`<span class="lb-lane lb-lane-${k}">${s.actor===actor?'<b>'+esc(s.label)+'</b>':''}</span>`).join('');
      const collision = run.overlap?.end===i;
      const overlapping = run.overlap && i>=run.overlap.start && i<run.overlap.end;
      const point = run.overlap?.start===i?(run.failed?'竞态窗口':'请求交叠'):
        collision?(run.failed?mode.outcomeLabel:'保护生效'):overlapping?'旧值过期':'';
      const state = overlapping?' lb-window':collision?(run.failed?' lb-fault':' lb-safe'):s.risk?' lb-warning':'';
      const readings = s.state.split(' · ').map(text=>'<span>'+esc(text)+'</span>').join('');
      const cells = '<span class="lb-tick">t'+(i+1)+(point?'<small>'+esc(point)+'</small>':'')+'</span>'+lanes+
        '<span class="lb-state">'+readings+'</span>';
      return btn('lc-step:'+i,cells,'lb-row'+state+(i===index?' lb-selected':''),
        '第 '+(i+1)+' 步 · '+s.actor+' · '+s.label+' · '+s.state+(point?' · '+point:''),'aria-pressed="'+(i===index)+'"');
    }).join('');
    const failures = mode.runs.filter(r=>r.failed).length;
    return `<section class="lb-time" tabindex="-1" data-lc-panel="record" aria-label="交互时序图">
      <div class="lb-section-head">${icon('activity',17)}<h2>${topic==='stock'?'并发时序':'交互时序'}</h2>
        ${btn('lc-jump:flow','查看流程'+icon('arrow-down',13),'lb-jump-panel')}
        <div class="lb-controls">
          <small>${index+1} / ${run.steps.length}</small>
          ${nav('prev','step-back','上一步',index===0)}
          ${nav('play',playing?'pause':'play',playing?'暂停':index===run.steps.length-1?'重播':'播放')}
          ${nav('next','step-forward','下一步',index===run.steps.length-1)}
        </div>
      </div>
      <div class="lb-sequence">
        ${mode.runs.length>1?`<div class="lb-run-label"><b>${topic==='stock'?'全部交错':'输入情景'}</b><span>${topic==='stock'?mode.runs.length+' 种顺序 · '+failures+' 种'+esc(mode.outcomeLabel):''}</span></div>
          <div class="lb-runs" role="group" aria-label="${topic==='stock'?'选择交错顺序':'选择情景'}">${runs}</div>`:''}
        <div class="lb-lanes${topic==='stock'?' lb-stock':''}" style="--lb-num:${actors.length}">
          <div class="lb-lane-head"><span>时间</span>${names}<span>状态</span></div>
          ${rows}
        </div>
        <div class="lb-current">
          <div class="lb-line"><b>t${index+1} · ${esc(step.actor)}</b>${reference(step)}${source(step.code)}</div>
          ${step.detail===run.summary?'':'<p>'+esc(step.detail)+'</p>'}
        </div>
        <div class="lb-result${run.failed?' lb-failed':''}">${icon(run.failed?'triangle-alert':'circle-check',16)}<span>${esc(run.summary)}</span></div>
      </div>
    </section>`;
  }

  const modes = study.modes.map(m=>btn('lc-mode:'+m.id,esc(m.name),'lb-mode'+(m.id===mode.id?' lb-selected':''),
    m.name+' · '+m.summary,'aria-pressed="'+(m.id===mode.id)+'"')).join('');
  const {guard, model} = mode;
  const proof = model?`<div class="lb-proof">
    ${btn('lc-code:'+model.code,icon('flask-conical',14)+esc(model.name),'','查看模型 · '+model.name)}
    ${btn('lc-proof:'+model.config,icon('file-text',14)+(model.status==='fail'?'查看反例':'检查记录'),'','TLC 检查记录 · '+model.summary)}
  </div>`:'';
  const guardIcon = topic==='stock'?(mode.runs.some(r=>r.failed)?'shield-alert':'shield-check'):topic==='account'?'braces':'layers';
  const why = btn(ref(guard.entity,guard.field),esc(guard.title)+icon('arrow-up-right',14),'lb-why','为什么 · '+guard.title);
  return `<div class="lens-b">
    <div class="lb-heading">
      <div><h1>${esc(study.title)}</h1><small>${esc(mode.origin||study.origin)}</small></div>
      ${study.modes.length>1?'<div class="lb-modes" role="group" aria-label="'+(topic==='stock'?'选择实现':'选择情景')+'">'+modes+'</div>':''}
      <p>${esc(study.summary)} ${topic==='stock'?esc(mode.summary):''}</p>
    </div>
    <div class="lb-workspace">
      ${entityIndex()}${flowGraph()}${timeline()}
      <section class="lb-guard" aria-label="实现与依据">
        <div class="lb-guard-mark">${icon(guardIcon,21)}</div>
        <div><div class="lb-line"><h2>${why}</h2>${reference(guard,guard.title.endsWith('？')?member(guard.entity,guard.field)?.name:'为什么')}</div><p>${esc(guard.summary)}</p></div>
        <div class="lb-evidence">${source(guard.code,true)}${proof}</div>
      </section>
    </div>
  </div>`;
}
