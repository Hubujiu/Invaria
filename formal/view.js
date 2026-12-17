// Static viewer for the independently exported state graphs. A schedule plus a
// position identifies the incoming edge even at a merged state.
const FormalReader = (() => {
  const d = DATA.formal;
  const verbs = {Init:'初始',Read:'读取',Grant:'成功',Reject:'拒绝',Retry:'冲突'};
  const stages = ['未读','已读','结束','待重查'];
  const shown = n => n === -1 ? '–' : String(n);
  const phaseMark = (s,i) => s.pc[i] === 3 ? '↻' :
    s.pc[i] === 2 ? s.granted.includes(i === 0 ? 'A':'B') ? '✓' : '×' : '';
  const amount = n => n < 0 ? '−' + Math.abs(n) : String(n);
  const stateName = s => 'S' + s.id;
  const eventName = edge => edge ? edge.actor + ' ' + verbs[edge.action] : '初始';
  const lineText = (first,last) => 'L' + first + (first === last ? '' : '–' + last);
  const route = (key, order, at, panel='') => [key,order,at,...(panel ? [panel] : [])].join('/');
  let pending = null;
  let remembered = null;
  function get(path) {
    const [key,order,step,view] = (path || '').split('/');
    const model = Object.hasOwn(d.policies, key) ? d.policies[key] : d.policies.risk;
    const run = model.runs.find(r => r.order === order) || model.runs.find(r => r.order === 'ABAB');
    const at = /^\d+$/.test(step || '') ? Math.min(+step,run.links.length) : run.links.length;
    const state = model.states[run.ids[at]];
    const edge = at ? model.edges[run.links[at-1]] : null;
    const before = edge ? model.states[edge.from] : null;
    const action = edge?.action || 'Init';
    const evidenceIds = [...(model.mapping.actions?.[action] || [])];
    if (model.mapping.status === 'pinned' && action === 'Reject' && model.key === 'cas' && before.pc.includes(3)) evidenceIds.push('retry');
    const panel = ['spec','checks','bounds',...evidenceIds].includes(view) ? view : 'source';
    return {model,run,at,state,edge,before,action,refs:evidenceIds,panel,
      go:(atIndex=at,panelId='') => route(model.key,run.order,atIndex,panelId)};
  }
  function control(key, target, html, cls='', label='', selected, attrs='') {
    const state = selected == null ? '' : ' aria-pressed="' + !!selected + '"';
    return btn('formal-go',html,cls,label,
      `data-fm="${esc(target)}" data-fm-key="${esc(key)}"${state} ${attrs}`);
  }
  const modes = ctx => Object.values(d.policies).map(policy => {
    const same = policy.runs.find(r => r.order === ctx.run.order);
    const at = ctx.at === ctx.run.links.length ? same.links.length : Math.min(ctx.at,same.links.length);
    return control('mode-' + policy.key,route(policy.key,same.order,at),esc(policy.title),'','',policy === ctx.model);
  }).join('');
  function runTo(ctx, run) {
    const at = ctx.at === ctx.run.links.length ? run.links.length : Math.min(ctx.at,run.links.length);
    return route(ctx.model.key,run.order,at);
  }
  function chooseRoute(ctx, id, edgeId = null) {
    const {model,run} = ctx;
    let best = null;
    for (const r of model.runs) {
      const at = r.ids.indexOf(id);
      if (at < 0 || (edgeId != null && r.links[at-1] !== edgeId)) continue;
      // Prefer the user's current path, otherwise retain the longest common prefix.
      let same = 0;
      while (same < r.ids.length && run.ids[same] === r.ids[same]) same++;
      if (!best || same > best.same) best = { same, target:route(model.key,r.order,at) };
    }
    return best.target;
  }
  function summary(ctx) {
    const {model,run,state:s,edge,before} = ctx;
    if (!edge) return '只有 1 个名额。A 和 B 各要 1 个，尚未读取。';
    const i = edge.actor === 'A' ? 0 : 1;
    const other = i === 0 ? 'B' : 'A';
    const same = s.seen[0] === 1 && s.seen[1] === 1;
    if (edge.action === 'Read') {
      if (same) return '两个请求都读到了 1。接下来谁先提交，另一方手里的读数就会过期。';
      if (s.left === 0) return other + ' 已用完额度。' + edge.actor + ' 读取到 0。';
      return edge.actor + ' 读到 1，暂停执行。此时另一个请求也能读取。';
    }
    if (edge.action === 'Retry') return `${edge.actor} 预期值为 1，实际已是 0。交换失败，把 0 保存为新读数，同步重查。`;
    if (edge.action === 'Reject') {
      if (before.pc[i] === 3) return '冲突后读数已更新为 0，循环条件不再成立。重查和拒绝在同一次调用内完成。';
      if (before.seen[i] > before.left) return '早先读到 1，提交时重读只剩 0。额度不足，未写入。';
      return '本次读数为 0，额度不足，未写入。只有 ' + other + ' 成功。';
    }
    if (s.failed.length) return model.key === 'split'
      ? '暂停前的旧检查仍然放行。原子减法把余量从 0 减到 −1。'
      : '判断时沿用 1，又写回 0。余额看似正常，两个请求却都成功。';
    if (same) return `${edge.actor} 先成功，余量变为 0。${other} 的读数仍是 1，已经过期。`;
    return edge.actor + ' 成功，余量变为 0。' + other + ' 尚未读取。';
  }
  function timeline(ctx) {
    const {model,run,at,go} = ctx;
    const runs = model.runs.map(r => {
      const bad = r.failed.length > 0;
      return control('order-' + r.order,runTo(ctx,r),
        icon(bad ? 'circle-alert' : 'circle-check',13) + r.order,
        'fm-order ' + (bad ? 'fm-violates' : 'fm-holds'),
        r.order + (bad ? ' · 有反例' : ' · 未违规'),r === run);
    }).join('');
    const steps = run.ids.map((id,i) => {
      const edge = i ? model.edges[run.links[i-1]] : null;
      const s = model.states[id];
      const text = i && s.pc.includes(3) ? ' 冲突' : '';
      return control('step-' + i,go(i),`<span>${eventName(edge)}</span><small>${stateName(s)}</small>`,
        'fm-step' + (s.failed.length ? ' fm-violates' : ''),
        '第 ' + i + ' 步，' + eventName(edge) + '，状态 ' + stateName(s) + text,i === at);
    }).join('');
    return `<div class="fm-orders" aria-label="六种调度">${runs}</div>
      <p class="fm-timing">${run.links.length>4?'同一字母先读再恢复。冲突后的重查在同一次调用内完成。':'同一字母首次出现代表读取，再次出现代表恢复执行。'}</p>
      <div class="fm-steps" aria-label="所选调度的步骤" style="--steps:${run.ids.length}">${steps}</div>`;
  }
  function layout(model) {
    const layers = Math.max(...model.states.map(s => s.depth)) + 1;
    const pos = model.states.map(s => {
      const peers = model.states.filter(p => p.depth === s.depth);
      const i = peers.indexOf(s);
      const v = s.pc.includes(3) ? (i ? .625 : .375) : (i+.5)/peers.length;
      return {u:(s.depth+.5)/layers,v};
    });
    return {layers,pos};
  }
  function edgeVector(ctx, pos, layers, compact) {
    const prefix = compact ? 'fm-y-' : 'fm-x-';
    const defs = ['off','on'].map(style => `<marker id="${prefix+style}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path d="M0,0 L8,4 L0,8 Z" fill="${style==='on'?'#664ae8':'#a9afbf'}"/></marker>`).join('');
    const paths = ctx.model.edges.map((e,i) => {
      const a = pos[e.from], b = pos[e.to], active = ctx.run.links.includes(i);
      const start = a.u + .35/layers, end = b.u - .35/layers, mid = (start+end)/2;
      const xy = (u,v) => compact ? (v*400)+','+(u*layers*84) : (u*layers*140)+','+(v*300);
      const line = `M${xy(start,a.v)} C${xy(mid,a.v)} ${xy(mid,b.v)} ${xy(end,b.v)}`;
      const to = chooseRoute(ctx,e.to,i);
      const label = 'S' + e.from + ' → S' + e.to + ' · ' + eventName(e);
      return `<g class="fm-edge${active?' fm-edge-on':''}"><path d="${line}" marker-end="url(#${prefix}${active?'on':'off'})" vector-effect="non-scaling-stroke"/>
        <a href="#formal/${to}" tabindex="-1"><title>${label}</title><path class="fm-edge-hit" d="${line}" vector-effect="non-scaling-stroke"/></a></g>`;
    }).join('');
    return `<svg class="fm-connectors ${'fm-' + (compact?'vertical':'horizontal')}" aria-hidden="true" viewBox="0 0 ${compact?'400 '+layers*84:layers*140+' 300'}" preserveAspectRatio="none"><defs>${defs}</defs>${paths}</svg>`;
  }
  function stateGraph(ctx) {
    const {model,run,state} = ctx;
    const {pos,layers} = layout(model);
    const nodes = model.states.map(s => {
      const hit = s === state;
      const curr = run.ids.includes(s.id);
      const p = pos[s.id];
      const label = stateName(s) + '，' + ['A','B'].map((a,i) => a + ' ' + stages[s.pc[i]] +
        (s.seen[i]===-1?'':'，读数 ' + s.seen[i])).join('，') +
        '，余量 ' + s.left + '，成功 ' + s.granted.length + (s.failed.length?'，违反约束':'');
      return control('state-' + s.id,chooseRoute(ctx,s.id),
        `<b>${stateName(s)}</b><span class="fm-pair">${[0,1].map(i => `<span>${i?'B':'A'} ${shown(s.seen[i])}<em>${phaseMark(s,i)}</em></span>`).join('')}</span><span>余 ${amount(s.left)}　成 ${s.granted.length}</span>`,
        'fm-state' + (curr?' fm-on-route':'') + (s.failed.length?' fm-failed':'') + (s.terminal?' fm-terminal':''),
        label,hit,`style="--u:${p.u*100}%;--v:${p.v*100}%"`);
    }).join('');
    return `<div class="fm-legend"><b>全部可达状态</b><span>A / B 最近读数　余 · 当前量　成 · 成功数</span><span>✓ 成功　× 拒绝${model.key==='cas'?'　↻ 重查':''}</span></div>
      <div class="fm-network" style="--layers:${layers}" aria-label="点击状态或箭头查看这一步">
        ${edgeVector(ctx,pos,layers,false)}${edgeVector(ctx,pos,layers,true)}${nodes}
      </div>`;
  }


  function currentState(ctx) {
    const {state:s,edge,model,run,at,go} = ctx;
    const heading = stateName(s) + '　' + eventName(edge);
    const steps = [at-1,at+1].map((step,i) => control('move-' + i,go(step),icon('chevron-' + (i?'right':'left'),16),
      'fm-move',i?'下一步':'上一步',null,step<0||step>=run.ids.length?'disabled':'')).join('');
    const branches = (ids,forward) => ids.map(i => {
      const e = model.edges[i];
      const chosen = i === run.links[forward?at:at-1];
      const peer = forward ? e.to : e.from;
      const next = chooseRoute(ctx,e.to,i);
      // An incoming-edge choice must retain that transition for the implementation pane.
      return control((forward?'out-':'in-') + i,next,forward?`${eventName(e)} → S${peer}`:`S${peer} → ${eventName(e)}`,'',
        (forward?'到达':'来自') + ' S' + peer + ' · ' + eventName(e), chosen);
    }).join('');
    return `<div class="fm-status">
      <div class="fm-head"><h2>${heading}</h2><span>${at} / ${run.links.length}</span>${steps}</div>
      <div class="fm-counts">
        ${['A','B'].map((actor,i) => `<div><span>${actor} 读数</span><b>${shown(s.seen[i])}</b><small>${s.pc[i]===2?s.granted.includes(actor)?'成功':'拒绝':stages[s.pc[i]]}</small></div>`).join('')}
        <div><span>当前余量</span><b class="${s.left<0?'fm-bad':''}">${amount(s.left)}</b></div>
        <div><span>成功数</span><b class="${s.granted.length>1?'fm-bad':''}">${s.granted.length}</b><small>${s.granted.join('、')}</small></div>
      </div>
      <p aria-live="polite">${summary(ctx)}</p>
      ${s.incoming.length>1?`<div class="fm-relations"><span>来自</span>${branches(s.incoming,false)}</div>`:''}
      ${s.outgoing.length?`<div class="fm-relations"><span>可到</span>${branches(s.outgoing,true)}</div>`:''}
    </div>`;
  }
  function codeBlock(text, first, last, showAll=false, js=false) {
    const lines = text.trimEnd().split('\n');
    const excerpt = showAll ? lines : lines.slice(first-1,last);
    const offset = showAll ? 1 : first;
    return `<pre class="fm-code">${excerpt.map((line,i) => {
      const n = offset + i;
      const sel = n >= first && n <= last;
      return `<span class="fm-code-line${sel?' fm-code-mark':''}"><i>${n}</i><code>${js?highlight(line):esc(line)}</code></span>`;
    }).join('')}</pre>`;
  }
  function codeSlice(ctx,ref,src) {
    const {mapping,key} = ctx.model;
    const showDecision = ['Grant','Reject'].includes(ctx.action) && ['risk','base'].includes(key) && ref.key === key;
    if (!showDecision) return codeBlock(src.text,ref.first,ref.last,false,true);
    const shownLines = src.text.split('\n');
    const start = mapping.refs.read.first;
    const end = mapping.refs.write.last;
    const idAt = n => ['read','call','guard','write'].find(id =>
      mapping.refs[id].first <= n && n <= mapping.refs[id].last);
    return `<div class="fm-code fm-source-lines">${shownLines.slice(start-1,end).map((line,i) => {
      const n = start+i;
      const id = idAt(n);
      const content = `<i>${n}</i><code>${highlight(line.slice(2))}</code>`;
      if (!id || (id !== 'read' && !ctx.refs.includes(id))) return `<div class="fm-code-line">${content}</div>`;
      if (id === 'read') {
        const event = ctx.run.links.findIndex(ei => {
          const e = ctx.model.edges[ei];
          return e.actor === ctx.edge.actor && e.action === 'Read';
        });
        return control('line-'+n,ctx.go(event+1),content,'fm-code-line','回到 ' + ctx.edge.actor + ' 读取 · L' + n);
      }
      return control('line-'+n,ctx.go(ctx.at,id),content,
        'fm-code-line'+(n>=ref.first && n<=ref.last?' fm-code-mark':''),mapping.refs[id].label + ' · L' + n);
    }).join('')}</div>`;
  }
  function implementation(ctx) {
    const {mapping} = ctx.model;
    if (mapping.status !== 'pinned') return `<p>源码版本或结构变化，无法确认实现对应关系。仅显示模型结论。</p><small>${esc(mapping.reason)}</small>`;
    const current = ctx.refs.includes(ctx.panel) ? ctx.panel : ctx.refs[0];
    const ref = mapping.refs[current];
    const src = mapping.source[ref.key];
    const links = ctx.refs.map(id => control('source-' + id,ctx.go(ctx.at,id),
      esc(mapping.refs[id].label),'',mapping.refs[id].symbol + ' · ' + mapping.refs[id].label, id === current)).join('');
    const related = Object.entries(mapping.actions).filter(([act,ids]) =>
      act !== ctx.action && ids.includes(current) && ctx.model.edges.some(e => e.action === act));
    return `<div class="fm-evidence">
      <div class="fm-ref-list" aria-label="关联代码">${links}</div>
      <div class="fm-file"><strong>${esc(ref.symbol)}</strong><span>${filename(src.file)} · ${lineText(ref.first,ref.last)}</span></div>
      ${codeSlice(ctx,ref,src)}
      <p>${esc(ref.note)}</p>
      <details class="fm-detail">
        <summary>源文件与反向引用</summary>
        <p>${esc(src.commit?'Orbit Shop · '+src.commit.slice(0,9):'Invaria · 生成器示例')}<br>${esc(src.file)}</p>
        <small>SHA-256 · ${esc(src.hash)}</small>
        ${related.length?`<div class="fm-related"><span>还用于</span>${related.map(([act]) => {
          const i = ctx.model.edges.findIndex(e => e.action === act);
          const edge = ctx.model.edges[i];
          return control('also-' + i,chooseRoute(ctx,edge.to,i)+'/'+current,eventName(edge) + ' · S' + edge.to);
        }).join('')}</div>`:''}
        ${codeBlock(src.text,ref.first,ref.last,true,true)}
      </details>
    </div>`;
  }
  function specification(ctx) {
    const [first,last] = d.lines[ctx.action];
    const extra = ['Grant','Reject'].includes(ctx.action);
    const {mapping} = ctx.model;
    const observation = ctx.at ? mapping.observations?.[ctx.run.links[ctx.at-1]] : null;
    const data = `<div class="fm-file"><strong>${ctx.action}</strong><span>SharedLimit.tla · ${lineText(first,last)}</span></div>
      ${observation?`<p class="fm-observation"><b>源码对应</b>　${esc(observation)}</p>`:''}
      ${extra?codeBlock(d.spec,d.lines.Value[0],d.lines.Finish[1]):''}
      ${codeBlock(d.spec,first,last)}
      <p>1 和 2 分别代表 A 和 B。pc 表示请求阶段，seen 保存读数，left 是剩余量，granted 是已成功的请求集合。</p>`;
    return `<div class="fm-evidence">${data}
      <details class="fm-detail">
        <summary>完整定义和配置</summary>
        ${codeBlock(d.spec,first,last,true)}
        <p>${ctx.model.key}.cfg</p><pre class="fm-raw">${esc(ctx.model.config)}</pre>
      </details>
    </div>`;
  }
  function proof(ctx) {
    const {model} = ctx;
    return `<div class="fm-evidence">
      <p>先单独检查 NoStuck 并导出全图，再分别检查另外三个性质。找到反例的那次搜索会提前停止。</p>
      ${Object.entries(d.claims).map(([key,claim]) => {
        const r = model.reports[key];
        const [first,last] = d.lines[key];
        const seen = r.witness && model.runs.find(run => run.order === r.witness);
        const target = seen && route(model.key,r.witness,seen.ids.findIndex(id => r.failures.includes(id)));
        return `<details class="fm-detail fm-test">
          <summary>${esc(claim.label)} <b class="${r.status?'fm-bad':'fm-good'}">${r.status?'反例 '+r.witness:'未违规'}</b></summary>
          <p>${claim.explanation}</p>
          ${codeBlock(d.spec,first,last)}
          <p>退出码 ${r.status} · ${r.distinct} 个不同状态 · 队列剩余 ${r.remaining}</p>
          ${target?control('proof-'+key,target,'查看反例 ' + r.witness + ' ↗','fm-link'):''}
          <pre class="fm-raw">${esc(r.log)}</pre>
          <p>本次检查所用配置</p><pre class="fm-raw">${esc(model.configs[key])}</pre>
        </details>`;
      }).join('')}
      <div class="fm-download">${btn('formal-dot',icon('download',14)+'导出 DOT') + btn('formal-evidence',icon('file-text',14)+'模型与记录')}</div>
      <small>${d.version} · 日志摘录不含时间与机器路径</small>
    </div>`;
  }
  function limits(ctx) {
    const {model} = ctx;
    return `<div class="fm-evidence fm-bounds">
      <strong>为何是 6 种顺序</strong>
      <p>A 和 B 可独立启动、暂停和恢复。每个请求先读，再恢复决策。4 个位置中选 2 个给 A，其余给 B，组合数为 C(4, 2) = 6。相同状态会合并，经过它的顺序仍各自保留。S 编号标识状态，顺序按箭头读取。</p>
      <strong>调度前提</strong><p>${esc(model.boundary)}</p>
      <strong>动作边界</strong><p>${esc(model.scope)}</p>
      <strong>未覆盖的情形</strong>
      <p>仅分析 1 个名额和两个不同请求，各要 1 个。排除同号重试、归还、异常、取消和第三个写入者。调度次数不代表发生概率。</p>
      <strong>如何对应源码</strong>
      <p>人工确定抽象与声明，按词法结构区分暂停前的旧读数和恢复后的当前量。${model.mapping.observations?`已按源码逐一核对 ${model.mapping.observations.length} 条转换。`:'源码已有变化，尚未确认动作对应。'}整个过程不运行应用。版本变化或动态派发不明时需要重新核对。</p>
      <small>${d.version} · 只在重建状态图时需要 TLC</small>
    </div>`;
  }
  function evidence(ctx) {
    const tabs = {source:'实现',spec:'TLA+ 定义',checks:'检查记录',bounds:'适用范围'};
    const panel = ctx.refs.includes(ctx.panel) ? 'source' : ctx.panel;
    const views = {source:implementation,spec:specification,checks:proof,bounds:limits};
    return `<div class="fm-tabs" aria-label="当前状态的依据">
      ${Object.entries(tabs).map(([name,label]) => control('tab-'+name,ctx.go(ctx.at,name==='source'?'':name),label,'','',panel===name)).join('')}
    </div>${views[panel](ctx)}`;
  }
  function result(ctx) {
    const {model,run} = ctx;
    const compare = d.policies[model.compare];
    const other = compare.runs.find(r => r.order === run.order);
    const msg = !run.failed.length && model.counterexamples
      ? '该顺序没有重叠，其他 4 种顺序仍会超额。' : model.reason;
    return `<div class="fm-result ${run.failed.length?'fm-error':''}">
      ${icon(run.failed.length?'triangle-alert':'circle-check',16)}
      <span>${esc(msg)}</span>
      ${control('compare',route(compare.key,run.order,other.links.length),'对照' + compare.title + icon('arrow-right',14),'fm-link')}
    </div>`;
  }
  function render(path) {
    const ctx = get(path);
    remembered = ctx;
    const {model,run,at,go} = ctx;
    return `<div class="fm-root">
      <div class="fm-toolbar"><h1>最后一个名额</h1><span class="fm-badge">TLA+ 有界模型</span>
        <div class="fm-modes" aria-label="扣减策略">${modes(ctx)}</div>
      </div>
      <p class="fm-intro">A、B 各要 1 个名额。每次成功应消耗 1 个名额，剩余量不得为负。计算只使用模型与静态源码。</p>
      <div class="fm-columns">
        <section class="fm-card fm-diagram">
          <div class="fm-topline"><h2>${icon('git-fork',17)} 调度与状态</h2>
            <span>${model.states.length} 状态 · ${model.edges.length} 转换</span>
            <b class="${model.counterexamples?'fm-bad':'fm-good'}">${model.counterexamples} / ${model.runs.length} 超额</b>
          </div>
          ${timeline(ctx)}${stateGraph(ctx)}${result(ctx)}
          ${btn('formal-jump',icon('arrow-down',14)+'查看当前状态与实现','fm-jump')}
        </section>
        <section class="fm-card fm-right">
          ${btn('formal-back',icon('chevron-up',14)+'返回状态图','fm-jump')}
          ${currentState(ctx)}${evidence(ctx)}
        </section>
      </div>
      <div class="fm-footer">
        ${icon('info',15)}<span>${esc(model.scope)}</span>
        ${control('scope',go(at,'bounds'),'适用范围','fm-link')}
        ${btn('formal-copy',icon('link-2',14)+'复制定位','fm-link')}
      </div>
    </div>`;
  }
  function handle(action,button) {
    const {model,go,at,panel} = remembered;
    if (action === 'formal-go') {
      const target = button.dataset.fm;
      if (location.hash !== '#formal/' + target) {
        const container = $('.at-main') || $('.fm-root');
        pending = {key:button.dataset.fmKey,scroll:container.scrollTop,
          jump:button.dataset.fmKey === 'scope' || button.dataset.fmKey?.startsWith('also-')};
        location.hash = 'formal/' + target;
      }
    } else if (action === 'formal-dot') download(model.key + '.dot',model.dot,'text/vnd.graphviz');
    else if (action === 'formal-evidence') download(model.key + '.json',{
      version:d.version,jarSha:d.jarSha,spec:d.spec,claims:d.claims,...model
    });
    else if (action === 'formal-copy') copyText(location.href.split('#')[0]+'#formal/'+go(at,panel==='source'?'':panel));
    else if (['formal-jump','formal-back'].includes(action)) {
      const jump = action === 'formal-jump';
      const target = $(jump?'.fm-right':'.fm-diagram');
      $(jump?'.fm-right .fm-jump':'.fm-state[aria-pressed=true]').focus({preventScroll:true});
      target.scrollIntoView({block:'start'});
    }
    return true;
  }
  function after() {
    if (!pending) {
      if (remembered.panel !== 'source' && innerWidth <= 760) $('.fm-right')?.scrollIntoView({block:'start'});
      return;
    }
    const {key,scroll,jump} = pending;
    pending = null;
    const main = $('.at-main') || $('.fm-root');
    main.scrollTop = scroll;
    const next = jump ? $('.fm-tabs [aria-pressed=true]') :
      $$('.fm-root [data-fm-key]').find(b => b.dataset.fmKey === key && !b.disabled) ||
      $('.fm-step[aria-pressed=true]');
    if (next) {
      next.focus({preventScroll:true});
      const bounds = next.getBoundingClientRect();
      if (jump || bounds.bottom > innerHeight || bounds.top < 56) next.scrollIntoView({block:'nearest'});
    }
  }
  return {render,handle,after};
})();
function renderFormal(path) { return FormalReader.render(path); }
function handleFormal(action,button) { return FormalReader.handle(action,button); }
function afterFormal() { FormalReader.after(); }

