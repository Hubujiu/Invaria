// C reads a trace horizontally. Every selectable column is one event, including
// the resulting state. The adjacent flow remains a graph of the operation.
function lensCReference(target, text, glyph = 'arrow-up-right', css = 'c-link') {
  const action = 'lc-ref:' + target.entity + (target.field ? ':' + target.field : '');
  return btn(action, esc(text) + icon(glyph, 13), css);
}

function lensCCode(ctx, key, label = '实现') {
  const src = ctx.evidence[key];
  if (!src) return '';
  const name = filename(src.file) + ':' + src.line;
  return btn('lc-code:' + key, icon('code-xml', 15) + (label ? esc(label) : ''),
    label ? 'c-link c-src' : 'c-code', '查看实现 · ' + name);
}

function lensCActor(ctx, actor) {
  if (ctx.topic === 'stock') return '请求 ' + actor;
  if (ctx.topic === 'payment') return ({A:'付款方 A', B:'收款方 B'})[actor] || actor;
  return actor;
}

function lensCOwner(ctx,item) {
  const owner = ctx.entities[item.entity];
  const field = [...owner.fields,...owner.actions].find(f => f.id === item.field);
  const label = owner.name + (owner.kind === 'virtual' ? ' · 虚拟实体' : '') + (field ? ' · ' + field.name : '');
  return lensCReference(item,label);
}

function lensCRuns({mode, run, topic}) {
  if (mode.runs.length < 2) return '';
  const failed = mode.runs.filter(r => r.failed).length;
  const pick = mode.runs.map(r => {
    const label = topic === 'stock' ? r.id : r.label;
    return btn('lc-run:' + r.id, icon(r.failed ? 'triangle-alert' : 'check', 13) + esc(label),
      'c-run' + (r.failed ? ' c-bad' : ''), r.label + ' · ' + r.summary, 'aria-pressed="' + (r === run) + '"');
  }).join('');
  const {overlap} = run;
  const moment = topic !== 'stock' ? '' : overlap ?
    `<span class="c-window">${icon('git-fork',13)}第 ${overlap.start+1}–${overlap.end+1} 步 · 两个请求交错</span>` :
    `<span class="c-window">${icon('move-right',14)}串行 · ${esc(run.steps[0].actor)} 先提交</span>`;
  const count = topic === 'stock' ? mode.runs.length + ' 种顺序，' + failed + ' 种' + esc(mode.outcomeLabel) :
    '参数检查 · ' + mode.runs.length + ' 种输入';
  return `<div class="c-runs" role="group" aria-label="${topic === 'stock' ? '选择执行顺序' : '选择输入'}">${pick}</div>
    <small class="c-count">${count}${moment}</small>`;
}

// A comparison preserves the schedule and selected event. That makes it
// possible to revisit the *same* write with the protection enabled.
function lensCCompare(ctx) {
  const {topic, mode, run, index} = ctx;
  const next = {risk:'fixed', fixed:'risk', base:'risk', split:'cas', cas:'split', failed:'compensate'}[mode.id];
  const other = ctx.case.modes.find(m => m.id === next);
  if (!other) return '';
  const same = topic === 'stock';
  const selection = same ? [other.id,run.id,index].join('~') : other.id;
  const label = (same ? '对照' : '查看') + other.name;
  return btn('lc-schedule:' + topic + ':' + selection,esc(label) + icon('arrow-right',14),
    'c-compare',label + (same ? ' · 保持 ' + run.id + ' 的第 ' + (index+1) + ' 步' : ''));
}

// The two reads alone do not violate the invariant. The other request's
// first write makes the waiting reader stale. Only the last write can show
// whether that stale value was reused, rejected or checked again.
function lensCPhases({mode,run}) {
  const phases = [];
  const {steps,overlap,failed} = run;
  if (!overlap) return phases;
  const {start,end} = overlap;
  const last = steps[end];
  if (!last.stale) return phases;
  const changed = steps.findIndex((s,i) => i > start && i < end &&
    s.op === 'commit' && s.actor !== last.actor && s.balance !== last.seen);
  if (changed < 0) return phases;
  const writer = steps[changed];
  phases[start] = {label:failed ? '风险开始' : '读数相同'};
  phases[changed] = {label:'旧值过期',detail:
    `${writer.actor} 先提交，余量由 ${writer.priorBalance} 变为 ${writer.balance}。${last.actor} 手里的读数 ${last.seen} 已经过期。`};
  phases[end] = {label:failed ? (mode.root === 'atomicStock' ? '超额扣减' : '发生超卖') :
    mode.id === 'base' ? '锁内重读' : mode.id === 'cas' ? '冲突重查' : '条件拦截'};
  if (!failed) {
    const check = mode.id === 'cas' ? 'CAS 发现原值已变，重新检查' :
      mode.id === 'base' ? '锁内重读' : '按写入时的余量检查';
    phases[end].detail = `${last.actor} 先前读到 ${last.seen} 件。${check}时只剩 ${last.priorBalance} 件，返回 false。`;
  }
  return phases;
}

function lensCTimeline(ctx) {
  const {topic, mode, run, step, index, playing, entities} = ctx;
  const atomic = mode.root === 'atomicStock';
  // Keep lanes stable when switching from A-first to B-first schedules.
  const actors = [...new Set(run.steps.map(s => s.actor))];
  const order = {stock:['A', 'B'], payment:['A', '中间层', 'B'], account:['用户', '账户']}[topic];
  actors.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const columns = run.steps.length;
  const phases = lensCPhases(ctx);
  const labels = actors.map((a,i) => {
    const entity = ({stock:atomic ? 'atomicStock' : 'request', payment:({A:'payer', B:'payee', 中间层:'transfer'})[a],
      account:a === '用户' ? 'credentials' : 'account'})[topic];
    const name = lensCActor(ctx,a);
    const field = atomic ? 'qty' : '';
    return `<span class="c-lane c-lane-${i}">${entities[entity] ? lensCReference({entity,field},name,'arrow-up-right','c-label') : esc(name)}</span>`;
  }).join('');
  // A missing receipt leaves the actual credit unknown. A zero would wrongly
  // suggest that refunding is safe, even if B already received the payment.
  const metrics = topic === 'payment' ? [
    ['payerBalance','A 余额','payer','balance'],['payeeBalance','B 余额','payee','balance'],
    ['transferState','转账状态','transfer','state']
  ] : topic === 'account' ? [['state','这一步后']] : atomic ?
    [['balance','预留','atomicStock','reserved'],['held','已扣','atomicStock',mode.id]] :
    [['balance','可用','stock','available'],['held','已占','receipt','qty']];
  const stateLabels = metrics.map(([,label,entity,field]) =>
    `<span class="c-mark">${entity ? lensCReference({entity,field},label,'arrow-up-right','c-label') : label}</span>`).join('');
  const events = run.steps.map((s, j) => {
    const failedHere = s.risk && run.failed && j === columns - 1;
    const {overlap} = run;
    const interval = overlap && j >= overlap.start && j <= overlap.end ?
      ' c-window-tick' + (j === overlap.start ? ' c-start' : j === overlap.end ? ' c-end' : '') : '';
    const lane = actors.map((a,i) => `<span class="c-lane c-lane-${i}">${s.actor === a ?
      '<span class="c-event">' + (s.risk ? icon('triangle-alert',13) : '') + esc(s.label) + '</span>' : ''}</span>`).join('');
    const value = metrics.map(([key]) => {
      const changed = j && s[key] !== run.steps[j-1][key];
      return `<span class="c-mark ${changed ? 'c-changed' : ''}">${esc(s[key] ?? '未知')}</span>`;
    }).join('');
    const after = metrics.map(([key,label]) => label + ' ' + (s[key] ?? '未知')).join(' · ');
    const phase = phases[j]?.label;
    const tick = 'T' + (j+1) + (phase ? '<small>' + esc(phase) + '</small>' : '');
    const caption = ['第 ' + (j+1) + ' 步',phase,lensCActor(ctx,s.actor),s.label,after].filter(Boolean).join(' · ');
    return btn('lc-step:' + j, `<span class="c-tick${interval}">${tick}</span>${lane}${value}`,
      'c-column' + (j === index ? ' c-now' : '') + (failedHere ? ' c-risk' : s.risk ? ' c-exposed' : ''), caption,
      j === index ? 'aria-current="step"' : '');
  }).join('');
  const control = (op,glyph,label,disabled) => btn('lc-' + op,icon(glyph,17),
    'c-control' + (op === 'play' ? ' c-play' : ''),label,disabled ? 'disabled' : '');
  const controller = `<div class="c-player">
    ${control('prev', 'step-back', '上一步', !index)}
    ${control('play', playing ? 'pause' : 'play', playing ? '暂停' : index === columns-1 ? '重播' : '播放')}
    ${control('next', 'step-forward', '下一步', index === columns-1)}
    <span>${index+1} / ${columns}</span></div>`;
  const title = {stock:'并发时序', payment:'支付时序', account:'参数传递'}[topic];
  const detail = phases[index]?.detail || step.detail;
  return `<section class="c-trace" aria-label="${title}">
    <div class="c-section-head"><h2 data-lc-panel="record" tabindex="-1">${icon('activity',18)}${title}</h2>${controller}</div>
    ${lensCRuns(ctx)}
    <div class="c-viewport">
      <div class="c-chart c-${topic}" style="--n:${columns};--lanes:${actors.length};--rows:${metrics.length}">
        <div class="c-axis"><span class="c-tick">时间${icon('move-right',15)}</span>${labels}${stateLabels}</div>
        ${events}
      </div>
    </div>
    <div class="c-reading">
      <div class="c-reading-title"><b>${esc(lensCActor(ctx,step.actor))} · ${esc(step.label)}</b>
      ${lensCOwner(ctx,step)}${lensCCode(ctx,step.code)}</div>
      <p>${esc(detail)}</p>
      ${btn('lc-jump:flow',icon('workflow',14)+'查看对应流程'+icon('arrow-down',13),'c-panel-jump')}
    </div>
    <div class="c-result ${run.failed ? 'c-bad' : ''}">${icon(run.failed ? 'triangle-alert' : 'circle-check',17)}
      <span><b>最终结果</b>${esc(run.summary)}</span>${lensCCompare(ctx)}</div>
  </section>`;
}

// Rank the supplied edges rather than deriving a branch from its caption.
// Loops, merges across rows or dense branches use explicit target links.
function lensCRows(flows) {
  const rows = [], ranks = new Map(), seen = new Set();
  for (const node of flows) {
    const rank = ranks.get(node.id) || 0;
    (rows[rank] ||= []).push(node);
    seen.add(node.id);
    for (const edge of node.branches || []) {
      if (seen.has(edge.to) || ranks.has(edge.to)) return null;
      ranks.set(edge.to, rank+1);
    }
  }
  return rows.every(row => row.length <= 2) ? rows : null;
}

function lensCConnector(from,to,selected) {
  const arrows = [], labels = [];
  const x = (i, row) => 100 * (i + .5) / row.length;
  from.forEach((node, i) => {
    for (const edge of node.branches || []) {
      const j = to.findIndex(n => n.id === edge.to);
      if (j < 0) continue;
      const a = x(i,from), b = x(j,to);
      const active = selected === edge.to ? 'c-to-active' : '';
      const hint = node.label + ' · ' + edge.when + ' → ' + to[j].label;
      arrows.push(`<path class="${active}" d="M${a} 0 V7 H${b} V34" vector-effect="non-scaling-stroke"/>`);
      labels.push(`<span class="${active}" style="left:${b}%">${btn('lc-flow:'+edge.to,esc(edge.when),'c-condition',hint)}</span>`);
    }
  });
  return `<div class="c-connect"><svg viewBox="0 0 100 34" preserveAspectRatio="none" aria-hidden="true">${arrows.join('')}</svg>${labels.join('')}</div>`;
}

function lensCFlow(ctx) {
  const {flows} = ctx.mode;
  const node = n => {
    const active = n.id === ctx.step.node;
    const code = lensCCode(ctx,n.code,'');
    const effect = n.effect ? '<small>' + esc(n.effect) + '</small>' : '';
    const result = n.result ? '<code>' + esc(n.result) + '</code>' : '';
    const constraint = n.constraint ? '<small>' + esc(n.constraint) + '</small>' : '';
    const predicate = n.predicate ? btn('lc-code:' + n.predicateCode, '<code>' + esc(n.predicate) + '</code>' + constraint,
      'c-predicate','判断条件 · ' + n.predicate + ' · 查看实现') : '';
    return `<div class="c-node ${active ? 'c-active' : ''}">
      ${btn('lc-flow:' + n.id,esc(n.label) + effect + result,'c-hit',n.label + ' · ' + n.detail,active ? 'aria-current="step"' : '')}
      ${code + predicate}</div>`;
  };
  const rows = lensCRows(flows);
  const diagram = rows ? rows.map((row, i) => `<div class="c-level">${row.map(node).join('')}</div>` +
    (rows[i+1] ? lensCConnector(row,rows[i+1],ctx.step.node) : '')).join('') :
    flows.map(n => node(n) + `<div class="c-targets">${(n.branches || []).map(edge => {
      const target = flows.find(n => n.id === edge.to);
      return btn('lc-flow:' + edge.to,esc(edge.when) + icon('arrow-right',12) + esc(target.label),'c-condition');
    }).join('')}</div>`).join('');
  const selected = flows.find(n => n.id === ctx.step.node);
  return `<section class="c-flow" aria-label="功能流程">
    <div class="c-section-head"><h2 data-lc-panel="flow" tabindex="-1">${icon('workflow',18)}功能流程</h2>
      ${selected ? lensCOwner(ctx,selected) : ''}</div>
    <div class="c-diagram">${diagram}</div>
    <p>${esc(selected?.detail)}</p>
    ${btn('lc-jump:record',icon('activity',14)+'返回时序 · T'+(ctx.index+1)+icon('chevron-up',13),'c-panel-jump')}
  </section>`;
}

function renderLensC(ctx) {
  const {case:subject, mode, run, entities, topic} = ctx;
  const {guard,model} = mode;
  const guardTitle = mode.id === 'risk' && !run.overlap ? '串行时读到新余额，交错时仍可能超卖' : guard.title;
  const modes = subject.modes.length > 1 ? `<div class="c-modes" role="group" aria-label="切换方案">${subject.modes.map(m =>
    btn('lc-mode:' + m.id,esc(m.name),'',m.name + ' · ' + m.summary,'aria-pressed="' + (m === mode) + '"')).join('')}</div>` : '';
  const ids = [mode.root, ...new Set(entities[mode.root].links.map(l => l.entity).filter(id => id !== mode.root))];
  const refs = ids.filter(id => entities[id]).map(id => {
    const entity = entities[id];
    const label = entity.name + (entity.kind === 'virtual' ? ' · 虚拟实体' : '');
    return lensCReference({entity:id},label,'arrow-up-right','c-related');
  }).join('');
  const proof = model ?
    btn('lc-code:' + model.code, icon('flask-conical',15) + esc(model.name),
      'c-link',model.name + ' · 查看模型定义') +
    btn('lc-proof:' + model.config,icon('file-text',14) + (model.status === 'fail' ? 'TLC · 有反例' : 'TLC · 未见反例'),
      'c-link','TLC 检查记录 · ' + model.summary) : '';
  return `<div class="lens-c">
    <header class="c-hero">
      <div><h1>${esc(subject.title)}</h1><span>${esc(mode.origin || subject.origin)}</span></div>
      ${modes}
    </header>
    <div class="c-brief"><p>${esc(subject.summary)}</p>
      <nav class="c-refs" aria-label="关联实体">${icon('link-2',15)}${refs}</nav>
    </div>
    <div class="c-split">
      ${lensCTimeline(ctx)}
      ${lensCFlow(ctx)}
      <aside class="c-guard">
        <div class="c-guard-icon">${icon(topic === 'stock' ? mode.runs.some(r=>r.failed) ? 'shield-alert' : 'shield-check' : 'layers',20)}</div>
        <div><div class="c-reading-title">
          <h2>${esc(guardTitle)}</h2>
          ${lensCReference(guard,'为什么') + lensCCode(ctx,guard.code,'查看实现') + proof}
        </div><p>${esc(guard.summary)}</p></div>
      </aside>
    </div>
  </div>`;
}
