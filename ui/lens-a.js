// Presentation A. An arrow in the business graph describes a possible path.
// Only the lane events on the right are visits in the selected recording.
function renderLensA(ctx) {
  const {topic, case:subject, mode, run, step, index, entities, evidence, playing} = ctx;
  const stock = topic === 'stock', payment = topic === 'payment';
  const {flows, runs, guard} = mode;
  const selected = yes => 'aria-pressed="' + !!yes + '"';
  const target = item => 'lc-ref:' + item.entity + (item.field ? ':' + item.field : '');
  const fieldOf = item => {
    const e = entities[item.entity];
    return [...(e.fields || []), ...(e.actions || [])].find(f => f.id === item.field);
  };
  const link = (item, content, cls = 'la-link') => btn(target(item), content, cls);
  const source = (item, compact = false, showName = false) => {
    const ref = evidence[item.code];
    if (!ref) return '';
    const location = filename(ref.file) + ' · L' + ref.line;
    return btn('lc-code:' + item.code, icon('code-xml', 15) + (compact ? '' : showName ? esc(location) : '实现'),
      'la-code' + (compact ? ' la-icon' : ''), '查看实现 · ' + location);
  };
  const entity = (id, label, glyph) => {
    const e = entities[id];
    return e ? link({entity:id}, icon(glyph || 'box', 14) + esc(label || e.name)) : '';
  };
  const primary = entities[mode.root];
  const table = primary.links.find(l => entities[l.entity].kind === 'table');
  const request = primary.links.find(l => entities[l.entity].kind === 'entity');
  const principal = stock ? entity(mode.root, primary.name + ' ' + primary.symbol, 'package')
    + (request ? entity(request.entity, entities[request.entity].name, 'braces') : '')
    + (table ? entity(table.entity, entities[table.entity].name, 'database') : '')
    : payment ? entity('payer', '付款方') + entity('transfer', '中间层', 'layers') + entity('payee', '收款方')
    : entity('credentials', '更新资料 · 虚拟实体', 'braces') + entity('account', '账户', 'user');
  const modes = subject.modes.length > 1 ? `<div class="la-modes" role="group" aria-label="${stock ? '库存实现' : '业务情景'}">
    ${subject.modes.map(m => btn('lc-mode:' + m.id, esc(m.name), '', '', selected(m.id === mode.id))).join('')}
  </div>` : '';
  const origin = mode.origin || subject.origin;
  const intro = `<div class="la-intro">
    <div><div class="la-title"><h1>${esc(subject.title)}</h1><span>${icon('git-commit-horizontal', 14)}${esc(origin)}</span></div>
    <p>${esc(subject.summary)}</p></div>${modes}
  </div>`;

  function flowNode(n) {
    const current = n.id === step.node, branch = n.branches?.length > 1;
    const owner = entities[n.entity], field = fieldOf(n);
    const parameters = owner.kind === 'virtual' && n === flows[0];
    const ref = parameters ? '虚拟实体' : esc(owner.name) + (field ? '<span>·</span>' + esc(field.name) : '');
    const indicator = branch ? 'git-fork' : n.branches?.length ? 'layers' : 'arrow-right-to-line';
    const label = icon(indicator, 16) + esc(n.label);
    const predicate = n.predicate && n.predicateCode ? btn('lc-code:' + n.predicateCode,
      '<code>' + esc(n.predicate) + '</code>', 'la-predicate', '判断式 · ' + n.predicate) : '';
    const result = n.result ? (n.effect ? '<span>' + esc(n.effect) + '</span>' : '')
      + '<code>' + esc(n.result) + '</code>' : '';
    const constraint = n.constraint ? '<span>' + esc(n.constraint) + '</span>' : '';
    const params = parameters ? owner.fields.map(f => link({entity:n.entity,field:f.id},
      '<code>' + esc(f.symbol) + '</code> ' + esc(f.name), 'la-link la-param')).join('') : '';
    return `<div class="la-node${current ? ' la-current' : ''}${branch ? ' la-decision' : ''}">
      ${btn('lc-flow:' + n.id, label, 'la-hit', '', selected(current) + ' aria-describedby="la-desc-' + n.id + '"')}
      <div class="la-owner">${link(parameters ? {entity:n.entity} : n,ref)}${source(n, true)}</div>
      <small id="la-desc-${n.id}">${params || predicate || result || esc(n.detail)}${constraint}</small></div>`;
  }

  function drawing() {
    // Derive levels from explicit branch targets. A terminal on one side does
    // not acquire an implicit edge to the other side's compensation step.
    const layers = [], pending = new Set(flows), levels = new Map();
    while (pending.size) {
      const next = [...pending].filter(n => ![...pending].some(p => p.branches?.some(b => b.to === n.id)));
      if (!next.length) break;
      for (const n of next) {
        levels.set(n.id, layers.length);
        pending.delete(n);
      }
      layers.push(next);
    }
    if (pending.size) {
      // Cycles need explicit destinations instead of a fabricated linear order.
      return flows.map(n => flowNode(n) + (n.branches || []).map(b =>
        btn('lc-flow:' + b.to, esc(b.when) + icon('arrow-right', 13) +
          esc(flows.find(v => v.id === b.to)?.label), 'la-link')).join('')).join('');
    }
    const markers = [];
    const xAt = (row, i) => (i + 0.5) / row.length * 100;
    return layers.map((row, rank) => {
      const next = layers[rank + 1], paths = [], labels = [];
      for (const [i, n] of row.entries()) {
        for (const b of n.branches || []) {
          if (levels.get(b.to) !== rank + 1) {
            markers.push(btn('lc-flow:' + b.to, esc(n.label + ' · ' + b.when) + icon('arrow-right', 13)
              + esc(flows.find(v => v.id === b.to)?.label), 'la-link'));
            continue;
          }
          const x = xAt(row, i), y = xAt(next, next.findIndex(v => v.id === b.to));
          const active = b.to === step.node ? ' la-active' : '';
          paths.push(`<path class="${active}" d="M${x} 0 C${x} 18 ${y} 5 ${y} 27 V34"/>`);
          const pointer = `style="left:${y}%"`;
          const label = b.when && b.when !== '继续'
            ? btn('lc-flow:' + b.to, esc(b.when), 'la-condition' + active, '', pointer) : '';
          labels.push(label + `<i class="la-tip${active}" ${pointer}></i>`);
        }
      }
      return `<div class="la-level${row.length === 1 ? ' la-single' : ''}" style="--la-cols:${row.length}">${row.map(flowNode).join('')}</div>
        ${paths.length ? `<div class="la-edges"><svg aria-hidden="true" viewBox="0 0 100 36" preserveAspectRatio="none">${paths.join('')}</svg>${labels.join('')}</div>` : ''}`;
    }).join('') + markers.join('');
  }

  const actors = [...new Set(run.steps.map(s => s.actor))];
  const order = payment ? ['A','中间层','B'] : ['A','B'];
  actors.sort((a,b) => order.indexOf(a) - order.indexOf(b));
  const actorName = a => stock ? '请求 ' + a : payment ? ({A:'付款方 A', B:'收款方 B'})[a] || a : a;
  const controls = `<div class="la-controls">
    ${btn('lc-prev', icon('step-back', 16), '', '上一步', index ? '' : 'disabled')}
    ${btn('lc-play', icon(playing ? 'pause' : 'play', 15), 'la-play', playing ? '暂停' : '回放')}
    ${btn('lc-next', icon('step-forward', 16), '', '下一步', index === run.steps.length - 1 ? 'disabled' : '')}
    <span>${index + 1} / ${run.steps.length}</span>
  </div>`;
  const choices = runs.length < 2 ? '' : `<div class="la-choices" role="group" aria-label="${stock ? '选择交错顺序' : '选择情景'}">
    ${runs.map(r => btn('lc-run:' + r.id, icon(r.failed ? 'circle-alert' : 'circle-check', 13)
      + esc(stock ? r.id : r.label), r.failed ? 'la-warn' : 'la-ok', r.label + ' · ' + r.summary, selected(r.id === run.id))).join('')}
  </div>`;
  // Only two-client, two-operation records have a complete read/commit
  // interval. Display the overlap even when the write safely rechecks stock.
  const overlap = stock && run.overlap;
  const lane = (actor, i) => {
    const id = payment ? ({A:'payer', B:'payee', '中间层':'transfer'})[actor] : actor === '账户' ? 'account' : '';
    const label = '<i></i>' + esc(actorName(actor));
    const cls = 'la-actor la-actor-' + i;
    return id ? link({entity:id}, label, cls) : `<span class="${cls}">${label}</span>`;
  };
  const rows = run.steps.map((s, j) => {
    const current = index === j;
    const cells = actors.map((a, i) => `<span class="la-lane la-actor-${i}">${a === s.actor ? '<b>' + esc(s.label) + '</b>' : ''}</span>`).join('');
    const loss = stock && (s.held > 1 || s.balance < 0);
    const balance = payment && s.transferState
      ? 'A ' + s.payerBalance + ' · B ' + (s.payeeBalance ?? '未知') : '';
    const summary = balance ? esc(s.transferState) + '<small>' + esc(balance) + '</small>' : esc(s.state);
    const state = `<span class="la-state${loss ? ' la-loss' : s.risk ? ' la-risk' : ''}">${summary}</span>`;
    const cls = 'la-event' + (current ? ' la-current' : '') + (j > index ? ' la-future' : '')
      + (overlap && j >= overlap.start && j < overlap.end ? ' la-overlap' : '');
    return btn('lc-step:' + j, `<span class="la-time">T${j + 1}</span>${cells}${state}`, cls,
      'T' + (j + 1) + ' · ' + actorName(s.actor) + ' · ' + s.label + ' · ' +
      (balance ? s.transferState + ' · ' + balance : s.state), selected(current));
  }).join('');
  const schedule = stock ? `<div class="la-schedule"><span>交错顺序</span>
    <span>${runs.filter(r => r.failed).length} / ${runs.length} 种${esc(mode.outcomeLabel)}</span></div>` : '';
  const windowLink = overlap ? btn('lc-step:' + (overlap.end - 1), 'T' + overlap.end + ' · '
    + esc(run.steps[overlap.end - 1].actor) + ' 先扣减，' + esc(run.steps[overlap.end].actor)
    + ' 读数过期。', 'la-moment') : '';
  const narrative = `<div class="la-narrative">
    <div><b>T${index + 1} · ${esc(actorName(step.actor))}</b>${link(step, esc(fieldOf(step)?.name || entities[step.entity].name) + icon('arrow-up-right', 14))}${source(step)}</div>
    ${step.detail === run.summary ? '' : '<p>' + esc(step.detail) + '</p>'}
  </div>`;
  const model = mode.model;
  const proof = model?.code ? `<div class="la-proof">
    ${btn('lc-code:' + model.code, icon('flask-conical', 14) + esc(model.name) + icon('arrow-up-right',13), 'la-link')}
    ${btn('lc-proof:' + model.config, esc(model.summary) + icon('file-text',14), 'la-log', 'TLC 检查记录 · ' + model.summary)}
  </div>` : '';
  const emblem = stock ? runs.some(r => r.failed) ? 'shield-alert' : 'shield-check' : 'circle-help';
  const reason = `<div class="la-guard">
    <div class="la-jumps">${link(guard, icon(emblem,17) + esc(guard.title) + icon('arrow-up-right', 15), 'la-why')}
      ${source(guard, false, true)}</div>
    <p>${esc(guard.summary)}</p>
  </div>`;
  const recordTitle = stock ? '并发时序' : '事件时序';
  const phoneJump = destination => btn('lc-jump:' + destination,
    '<span>T' + (index + 1) + ' · ' + esc(actorName(step.actor)) + ' ' + esc(step.label) + '</span>'
    + (destination === 'record' ? '查看' + recordTitle + icon('chevron-down', 14) : '返回流程' + icon('chevron-up', 14)),
    'la-phone-jump');
  return `<div class="lens-a">${intro}
    <div class="la-paper">
      <section class="la-flow" aria-label="功能流程" tabindex="-1" data-lc-panel="flow">
        ${phoneJump('record')}
        <div class="la-head"><h2>${icon('workflow',18)}功能流程</h2><div class="la-entities">${principal}</div></div>
        <div class="la-grid">${drawing()}</div>${proof}
      </section>
      <section class="la-record" aria-label="事件回放" tabindex="-1" data-lc-panel="record">
        ${phoneJump('flow')}
        <div class="la-head"><h2>${icon('activity', 18)}${recordTitle}</h2>${controls}</div>
        <div class="la-body">
          ${schedule}${choices}
          <div class="la-track${run.failed ? ' la-failed' : ''}" style="--la-lanes:${actors.length}">
            <div class="la-scale"><span>时刻</span>${actors.map(lane).join('')}<span>${stock ? '库存状态' : '状态'}</span></div>
            ${rows}
          </div>
          <div class="la-result${run.failed ? ' la-warn' : ' la-ok'}">
            ${icon(run.failed ? 'triangle-alert' : 'circle-check',16)}
            <p>${windowLink}<b>终态</b> · ${esc(run.summary)}</p>
          </div>
          ${narrative}
        </div>
        ${reason}
      </section>
    </div>
  </div>`;
}
