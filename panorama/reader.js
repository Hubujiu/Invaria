const output = document.querySelector('#app');
const bytes = Uint8Array.from(atob(document.querySelector('#data').textContent), (c) => c.charCodeAt(0));
const payload = await new Response(
  new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
).json();
const head = payload.graph,
  pr = payload.comparison;
const session = document.body.dataset.session;
const escape = (x) =>
  String(x ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const h = escape,
  uniq = (a) => [...new Set(a)],
  short = (x) => x.slice(0, 9);
const repo = /^[\w.-]+\/[\w.-]+$/.test(head.repo) ? 'https://github.com/' + head.repo : '';
const external = (href, title) =>
  href ? `<a class="link" href="${h(href)}" target="_blank" rel="noopener noreferrer">${h(title)} ↗</a>` : '';
const badge = (label, tone = '') => `<span class="tag ${tone}">${h(label)}</span>`;
const button = (act, label, cls = 'link') => `<button class="${cls}" data-do="${h(act)}">${label}</button>`;
const box = (title, html, open = false) =>
  `<details class="box" ${open ? 'open' : ''}><summary>${title}</summary><div>${html}</div></details>`;
const empty = (msg) => `<p class="empty">${h(msg)}</p>`;
const tagRole = {
  executable: '生产入口',
  test: '测试目标',
  api: '公开 API',
  candidate: '待核对入口',
  ffi: 'FFI 导出',
  static: '静态库',
  staticlib: 'Rust 静态库',
  build: '构建任务',
  library: '库',
  registration: '入口注册',
};
const ruleRole = {
  condition: '条件',
  negative: '否定返回',
  failure: '异常分支',
  result: '结果',
  loop: '循环',
};
const kindName = {
  entry: '入口',
  entity: '实体',
  target: '构建目标',
  action: '动作',
  event: '事件',
  module: '模块',
  declaration: '声明',
};
const rel = {
  links: '链接',
  depends: '构建依赖',
  contains: '包含候选',
  compiles: '编译',
  owns: '归属',
  calls: '调用候选',
  triggers: '触发候选',
  accepts: '参数类型',
  read: '读',
  write: '写',
  artifact: '产物候选',
};
const modes = { build: '构建', candidate: '静态候选', syntax: '语法', unknown: '未确认' };
const logo = `<svg viewBox="0 0 36 36" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linejoin="round"><path d="M3 11 18 3l15 8-15 8z" fill="#d8f1e6"/><path d="m3 18 15 8 15-8M3 25l15 8 15-8"/></svg>`;
function indexed(g) {
  const incoming = {},
    outgoing = {},
    edge = {},
    nodes = { ...g.nodes, ...g.view.virtual },
    features = {};
  for (const f of g.view.features) features[f.id] = f;
  for (const e of g.edges) {
    edge[e.id] = e;
    (outgoing[e.src] ??= []).push(e);
    if (e.dst) (incoming[e.dst] ??= []).push(e);
  }
  return { g, nodes, incoming, outgoing, edge, features };
}
const sides = { head: indexed(head), ...(pr ? { base: indexed(pr.before) } : {}) };
const changes = pr?.changes.flatMap((file, fileId) => file.rows.map((r) => ({ ...r, fileId }))) || [];
const direct = changes.filter((r) => r.point),
  missed = changes.filter((r) => !r.point);
const impact = { head: {}, base: {} };
for (const r of direct) {
  const dict = impact[r.side];
  for (const i of r.possible) dict[i] ??= 'possible';
  dict[r.point] = 'direct';
}
for (const side of Object.keys(sides)) {
  for (const f of sides[side].g.view.features) {
    const hits = [...f.actions, ...(f.local || [])].filter((i) => impact[side][i] === 'direct');
    if (hits.length) impact[side][f.id] = 'direct';
    else if ([...f.actions, ...(f.local || []), ...f.related, ...f.entities].some((i) => impact[side][i]))
      impact[side][f.id] = 'possible';
  }
}
let S = history.state || { page: 'home', side: 'head', depth: 0 };
let G, V, N, I, O, F, E;
history.scrollRestoration = 'manual';
function bind() {
  const data = sides[S.side] || sides.head;
  G = data.g;
  V = G.view;
  N = data.nodes;
  I = data.incoming;
  O = data.outgoing;
  F = data.features;
  E = data.edge;
}
const label = (i) => V.aliases[i]?.text || N[i]?.name || F[i]?.title || '未绑定';
const ev = (ref) => G.evidence[ref];
const loc = (ref) => {
  const e = ev(ref);
  return e ? e.file + ':' + e.line : '';
};
const mark = (i) =>
  !S.overlay
    ? ''
    : impact[S.side][i] === 'direct'
      ? badge(F[i] ? '含直接修改' : '直接修改', 'changed')
      : impact[S.side][i]
        ? badge('可能受影响', 'possible')
        : '';
const linkPoint = (i, txt, ref = '', cls = 'link') =>
  button('point:' + i + ':' + ref, h(txt || label(i)), cls);
const evidence = (ref, txt) => (ref ? button('source:' + ref, h(txt || loc(ref)) + ' ↗', 'link mono') : '');
const links = (i, types) => (O[i] || []).filter((e) => types.includes(e.kind));
const inverse = (i, types) => (I[i] || []).filter((e) => types.includes(e.kind));
const pointRow = (i, detail = '', ref = '') =>
  button(
    'point:' + i + ':' + ref,
    `<span><strong>${h(label(i))}</strong> ${mark(i)}<small>${h(detail || loc(N[i].ref))}</small></span>↗`,
    'item',
  );
function save() {
  S.y = scrollY;
  S.open = [...document.querySelectorAll('details')].map((x) => x.open);
  S.scroll = [...document.querySelectorAll('.code,.cap,.patch,.stick')].map((x) => [
    x.scrollTop,
    x.scrollLeft,
  ]);
  history.replaceState(S, '');
}
function go(page, id = '', more = {}) {
  save();
  S = {
    page,
    id,
    depth: S.depth + 1,
    side: S.side,
    overlay: S.overlay,
    home: S.page === 'home' ? S.depth : S.home,
    ...more,
  };
  history.pushState(S, '', '#' + page + (id ? '/' + id : ''));
  render();
}
function home() {
  if (S.page !== 'home' && Number.isInteger(S.home)) history.go(S.home - S.depth);
  else if (S.page !== 'home') go('home', '', { side: 'head' });
}
window.addEventListener('popstate', (event) => {
  S = event.state || { page: 'home', side: 'head', depth: 0 };
  render();
});
function crumbs(title) {
  return `<div class="crumb">${S.depth ? button('back', '← 返回', 'outline') : ''}${button('home', '项目全景')}<span>/</span><b>${h(title)}</b>${S.side === 'base' ? badge('变更前', 'warn') : ''}${S.overlay && S.page !== 'diff' ? button('diff', '查看 PR #' + pr.number, 'link right') : ''}</div>`;
}
function buildPanel() {
  const all = Object.values(N),
    entries = all.filter((n) => n.kind === 'entry'),
    targets = all.filter((n) => n.kind === 'target');
  const prod = entries.filter((n) => n.role === 'executable'),
    tests = targets.filter((n) => n.role === 'test');
  const group = (title, list) =>
    list.length
      ? box(
          h(title) + ' ' + list.length,
          `<div class="cap">${list.map((n) => pointRow(n.id)).join('')}</div>`,
        )
      : '';
  const ffi = G.edges.filter((e) => e.binding === 'ffi');
  function entryLabel(n) {
    const id = links(n.id, ['triggers'])[0]?.dst;
    const lang = N[id]?.language;
    const host = lang === 'cpp' && ffi.some((e) => e.src === id && N[e.dst].language === 'rust');
    return [loc(n.ref), host ? 'C++ 宿主' : lang === 'cpp' ? 'C++' : lang].join(' · ');
  }
  const builds = targets.filter((n) => n.role !== 'test');
  const others = entries.filter((n) => n.scope === 'source' && !['test', 'executable'].includes(n.role));
  return `<section class="section">${box(
    '入口与构建依据 ' +
      badge(prod.length + ' 个生产入口') +
      badge(tests.length + ' 个测试目标') +
      badge(ffi.length + ' 个跨语言候选'),
    `<p class="hint">构建目标只说明编译、链接或依赖。入口和调用由静态解析获得，未观测运行时执行。</p>${prod.map((n) => pointRow(n.id, entryLabel(n))).join('')}
    ${ffi.map((e) => pointRow(e.src, N[e.src].name + ' → ' + N[e.dst].name + ' · ' + loc(e.ref), e.ref)).join('')}
    ${
      (builds.some((n) => n.role === 'staticlib') &&
        box(
          'Rust 静态库 · ' + builds.filter((n) => n.role === 'staticlib').length,
          builds
            .filter((n) => n.role === 'staticlib')
            .map((n) => pointRow(n.id, loc(n.ref) + ' · Cargo staticlib'))
            .join(''),
          true,
        )) ||
      ''
    }${group('其他入口与注册', others)}${group('构建目标', builds)}${group('测试目标', tests)}`,
  )}
    ${box(
      '证据边界与待核对项 ' + badge(G.gaps.length + ' 处解析提示', 'warn'),
      `<div class="stack"><p class="mono">${h(G.pin)}</p><p>程序提取了 ${Object.keys(G.files).length} 个文件中的声明和源码位置。${G.edges.filter((e) => e.mode === 'unknown').length} 处调用或访问未绑定，未计入确定关系。</p>
    <p>Agent 仅提供带引用的名称、用途和分组。已校验引用，业务解释仍可复核。虚拟实体只代表列出的值。</p><p>未收录 · ${h(JSON.stringify(G.excluded))}</p>
    ${V.pending.map((r) => empty('待核对 · ' + r.text)).join('')}<div class="cap">${G.gaps.map((g) => `<div>${evidence(g.ref)} · ${h(g.reason)}</div>`).join('')}</div></div>`,
    )}</section>`;
}
function overview() {
  const purpose = V.purpose;
  const name = G.repo.split('/').pop();
  const roles = V.roles.length
    ? V.roles.map((r) => button('source:' + r.refs[0], badge('使用者 · ' + r.text, 'solid'))).join('')
    : badge('使用者待核对', 'warn');
  return `<section class="hero"><div class="eyebrow">项目全景　/　${h(G.repo.split('/').length > 1 ? G.repo.split('/')[0] : '本地仓库')}</div>
    <div class="spread"><h1>${h(name)}</h1>${pr ? button('overlay', S.overlay ? '关闭变更标记' : '对照 PR #' + pr.number + ' ↗', 'outline') : ''}</div>
    <p>${h(purpose.text)}</p>
    <div class="tags">${roles}${badge(purpose.origin ? 'Agent 归纳' : '项目说明', purpose.origin ? 'agent' : '')}${evidence(purpose.ref, '查看依据')}${badge('静态分析 · 未运行')}</div></section>
    ${S.overlay ? `<div class="spread prstrip"><b>PR #${pr.number} · ${direct.length} 行直接命中，${missed.length} 行未映射</b>${button('diff', '查看前后对照 →', 'outline')}</div>` : ''}
    <section class="map panel"><div class="maptop spread"><h2>功能与核心实体</h2><input id="filter" type="search" placeholder="搜索功能、实体或符号" aria-label="搜索功能、实体或符号" value="${h(S.query || '')}"></div>
    <div id="plot" class="plot"></div><div class="spread mapfoot"><small>线表示存在关联，点击功能查看条件和结果。虚线表示静态关联。</small>${button('more', S.more ? '收起分组' : '展开全部 ' + V.features.length + ' 个分组', 'link')}</div></section>
    ${buildPanel()}`;
}
function plot() {
  const root = document.querySelector('#plot');
  if (!root) return;
  const q = (S.query || '').toLowerCase().trim();
  const match = (i) => [label(i), N[i]?.name, N[i]?.file].join(' ').toLowerCase().includes(q);
  const features = V.features.filter((f) => !q || match(f.id) || [...f.actions, ...f.entities].some(match));
  const limit =
    S.more || q ? features.length : Math.min(9, V.features.filter((f) => f.origin === 'agent').length || 8);
  const shown = features.slice(0, limit);
  let core = q ? Object.keys(N).filter((i) => N[i].kind === 'entity' && match(i)) : V.core;
  if (q && !core.length) core = uniq(shown.flatMap((f) => f.entities));
  if (!q && !S.more && G.view.aliases) {
    const visible = core.slice(0, 8);
    const active = F[S.focus];
    if (active && !active.entities.some((i) => visible.includes(i)) && active.entities.length) {
      core = [...visible.slice(0, 7), core.find((i) => active.entities.includes(i))];
    }
  }
  const symbols = q
    ? Object.keys(N).filter((i) => ['action', 'entry', 'target'].includes(N[i].kind) && match(i))
    : [];
  root.innerHTML = `<svg class="wires" aria-hidden="true"></svg><div class="column"><div class="coltitle">主要能力　${shown.length}</div>${shown.map((f, k) => `<button class="tile" data-f="${f.id}" data-do="flow:${f.id}"><span class="index">${String(k + 1).padStart(2, '0')}</span><strong>${h(f.title)}</strong>${mark(f.id)}<span class="count">${f.actions.length} 个动作</span><span class="arrow">↗</span></button>`).join('') || empty('没有匹配的功能')}
    ${symbols.length ? box('匹配符号 · ' + symbols.length, `<div class="cap">${symbols.map((i) => pointRow(i)).join('')}</div>`, true) : ''}</div>
    <div class="column"><div class="coltitle">${q ? '匹配实体' : '核心实体'}　${Math.min(core.length, q || S.more ? core.length : 8)}</div>
    ${
      core
        .slice(0, q || S.more ? core.length : 8)
        .map(
          (i) =>
            `<button class="tile entity" data-e="${i}" data-do="point:${i}"><span class="diamond">◇</span><span><strong>${h(label(i))}</strong>${V.aliases[i] ? `<span class="mono">${h(N[i].name)}</span>` : ''}</span>${N[i].form === 'virtual' ? badge('虚拟', 'agent') : ''}${mark(i)}<span class="count">${V.reverse[i]?.length || 0} 组</span></button>`,
        )
        .join('') || empty('当前没有可绑定的核心实体')
    }</div>`;
  for (const tile of root.querySelectorAll('.tile')) {
    const focus = () => {
      S.focus = tile.dataset.f || tile.dataset.e;
      draw();
    };
    tile.onmouseenter = tile.onfocus = focus;
  }
  draw();
}
function draw() {
  const root = document.querySelector('#plot');
  if (!root) return;
  const svg = root.querySelector('svg'),
    rect = root.getBoundingClientRect(),
    fs = [...root.querySelectorAll('[data-f]')],
    es = [...root.querySelectorAll('[data-e]')];
  const active =
    (fs.concat(es).some((t) => t.dataset.f === S.focus || t.dataset.e === S.focus) && S.focus) ||
    fs[0]?.dataset.f;
  let lines = '';
  for (const t of fs.concat(es)) t.classList.toggle('on', (t.dataset.f || t.dataset.e) === active);
  const faint = new Set();
  for (const f of fs)
    for (const e of es) {
      if (!F[f.dataset.f].entities.includes(e.dataset.e)) continue;
      const strong = f.dataset.f === active || e.dataset.e === active;
      if (!strong && (faint.has(f) || S.more || S.query)) continue;
      if (strong) {
        f.classList.add('on');
        e.classList.add('on');
      } else faint.add(f);
      const a = f.getBoundingClientRect(),
        b = e.getBoundingClientRect(),
        x = a.right - rect.left,
        y = a.top + a.height / 2 - rect.top,
        X = b.left - rect.left,
        Y = b.top + b.height / 2 - rect.top,
        m = (x + X) / 2;
      lines += `<g opacity="${strong ? 1 : 0.2}"><path d="M${x},${y} C${m},${y} ${m},${Y} ${X},${Y}" fill="none" stroke="#649b90" stroke-width="1.6" stroke-dasharray="5 4"/><circle cx="${x}" cy="${y}" r="3.5" fill="#137666"/><circle cx="${X}" cy="${Y}" r="3.5" fill="#8271ad"/></g>`;
    }
  svg.innerHTML = lines;
}
window.addEventListener('resize', draw);

function events(i) {
  return links(i, ['triggers'])
    .map((e) => N[e.dst])
    .filter((n) => n?.kind === 'event')
    .sort((a, b) => ev(a.ref).line - ev(b.ref).line);
}
function rules(i, open = false) {
  const rows = events(i);
  if (!rows.length) return empty('未提取到局部条件或返回语句。');
  const counts = uniq(rows.map((n) => n.role))
    .map((r) => ruleRole[r] + ' ' + rows.filter((n) => n.role === r).length)
    .join(' · ');
  return `<details class="sub" ${open ? 'open' : ''}><summary>${h(counts)}</summary><div class="cap">${rows
    .map((n) =>
      button(
        'point:' + i + ':' + n.ref,
        `${badge(ruleRole[n.role], ['failure', 'negative'].includes(n.role) ? 'warn' : n.role === 'loop' ? 'agent' : '')}<code>${n.guard ? `<small>${h(G.files[ev(n.guard).file][ev(n.guard).line - 1].trim().slice(0, 95))}</small><br>` : ''}${h(n.name)}</code><small>L${ev(n.ref).line}</small>`,
        'rule',
      ),
    )
    .join('')}</div></details>`;
}
function flow() {
  const f = F[S.id];
  const ordered = f.actions;
  const priority = (i) => (V.virtual[i] ? 0 : V.aliases[i] ? 1 : 2);
  const entities = V.core.filter((i) => f.entities.includes(i)).sort((a, b) => priority(a) - priority(b));
  const calls = ordered.flatMap((i) => links(i, ['calls']).filter((e) => ordered.includes(e.dst)));
  const entries = uniq(ordered.flatMap((i) => inverse(i, ['triggers']).map((e) => e.src)));
  const candidates = ordered.flatMap((i) => links(i, ['calls']).filter((e) => !e.dst));
  return (
    crumbs('功能线') +
    `<div class="hero"><div class="eyebrow">功能线　/　${ordered.length} 个动作</div><h1>${h(f.title)} ${mark(f.id)}</h1>
    <div class="tags">${badge(f.origin === 'agent' ? 'Agent 归纳' : '程序分组', 'agent')}<small>按阅读顺序组织。分支来自语法，静态调用需核对，未验证实际执行。</small></div></div>
    <div class="split"><section><div class="spread"><h2>动作与分支</h2>${button('expand', '展开 / 收起规则')}</div><div class="steps section">
    ${ordered
      .map((i, k) => {
        const n = N[i],
          refs = links(i, ['read', 'write', 'accepts']).filter((e) => e.dst && e.mode !== 'unknown');
        const dest = uniq(calls.filter((e) => e.src === i).map((e) => e.dst));
        return `<article class="step"><span class="num">${String(k + 1).padStart(2, '0')}</span><div class="panel">
      <div class="spread"><h3>${linkPoint(i, null, '', '')} ${mark(i)}</h3>${linkPoint(i, '查看源码 ↗')}</div>
      <div class="caption mono">${V.aliases[i] ? h(n.name) + '　' : ''}${h(loc(n.ref))}</div>
      <div class="tags">${badge(n.language)}${n.partial ? badge('部分解析', 'warn') : ''}${uniq(
        refs.map((e) => e.dst),
      )
        .slice(0, 4)
        .map((j) =>
          linkPoint(
            j,
            uniq(refs.filter((e) => e.dst === j).map((e) => rel[e.kind])).join('/') + ' · ' + label(j),
            '',
            'tag solid',
          ),
        )
        .join('')}</div>
      ${dest.length ? `<div class="sub"><small>调用候选 → </small>${dest.map((j) => linkPoint(j)).join('　')}</div>` : ''}
      ${rules(i, k === 0 && events(i).length < 8)}</div></article>`;
      })
      .join('')}</div></section>
    <aside class="stick"><div class="panel"><h2>关联实体</h2><small>含一步调用候选，点击反查其他功能</small>
    ${
      entities
        .slice(0, 8)
        .map((i) =>
          pointRow(
            i,
            N[i].form === 'virtual' ? '虚拟 · 参数组合' : N[i].name + ' · ' + V.reverse[i].length + ' 个分组',
          ),
        )
        .join('') || empty('没有已识别的实体')
    }
    ${
      entities.length > 8
        ? box(
            '其余实体 ' + (entities.length - 8),
            entities
              .slice(8)
              .map((i) => pointRow(i))
              .join(''),
          )
        : ''
    }</div>
    <div class="section">${box('反向入口 ' + entries.length, entries.map((i) => pointRow(i)).join('') || empty('未关联到注册入口'))}
    ${f.local?.length ? box('局部动作 · 词法归属 ' + f.local.length, f.local.map((i) => pointRow(i)).join('')) : ''}
    ${box('静态调用候选 ' + calls.length, `<div class="cap">${calls.map((e) => pointRow(e.src, N[e.src].name + ' → ' + N[e.dst].name + ' · L' + ev(e.ref).line, e.ref)).join('')}</div>`)}
    ${box('未绑定调用 ' + candidates.length, `<div class="cap">${candidates.map((e) => pointRow(e.src, e.symbol + ' · ' + loc(e.ref), e.ref)).join('')}</div>`)}</div></aside></div>`
  );
}
function source(ref, owner) {
  const e = { ...ev(ref) },
    context = owner && ev(owner.ref);
  if (S.highlight) e.line = S.highlight;
  const rows = G.files[e.file];
  const expand = S.full || false;
  const start = expand ? 1 : Math.max(1, e.line - 5);
  const end = expand
    ? rows.length
    : Math.min(
        rows.length,
        Math.max(e.line + 9, Math.min(e.line + 75, context?.file === e.file ? context.end : e.end)),
      );
  const url = repo
    ? repo + '/blob/' + G.pin + '/' + e.file.split('/').map(encodeURIComponent).join('/') + '#L' + e.line
    : '';
  return `<article class="source panel"><div class="spread"><b class="mono">${h(loc(ref))}</b>${external(url, '固定源码')}</div>
    <div class="code">${rows
      .slice(start - 1, end)
      .map((r, k) => `<div class="${start + k === e.line ? 'hl' : ''}"><i>${start + k}</i>${h(r)}</div>`)
      .join('')}</div>
    <div class="spread foot"><small class="mono">${h(ref)} · ${short(G.pin)}</small>${button('full', expand ? '仅看上下文' : '查看整份文件')}</div></article>`;
}
function access(i) {
  const ix = G.access[i];
  const directSites = (ix?.direct || []).map((id) => E[id]),
    via = (ix?.via || []).map((id) => E[id]),
    unknown = (ix?.unknown || []).map((id) => E[id]);
  const gateways = via.filter((e) => ix.shared?.includes(e.dst));
  const writers = directSites.filter((e) => e.kind === 'write'),
    readers = directSites.filter((e) => e.kind === 'read');
  const list = (rows) =>
    `<div class="cap">${rows.map((e) => pointRow(e.src, (e.kind === 'calls' ? '经 ' + N[e.dst].name : e.symbol) + ' · ' + modes[e.mode] + ' · ' + loc(e.ref), e.ref)).join('') || empty('当前索引无证据')}</div>`;
  if (N[i].form === 'virtual')
    return `<div class="panel"><h2>虚拟实体 · 参数映射</h2>${N[i].values
      .map((v) => {
        const [id, name] = v.split('.');
        return pointRow(id, N[id].name + ' → ' + name, N[id].parameters.find((p) => p.name === name).ref);
      })
      .join('')}<small>仅是阅读名称，不代表已声明的类或表。</small></div>`;
  const fields = links(i, ['owns']).filter((e) => N[e.dst]?.form === 'field');
  return `<section class="panel"><h2>读写与入口</h2><p class="muted">按源码位置计数。至少两个不同调用者指向同一写入方法时，列为统一入口候选。直接写入也可能发生在该方法内部。</p>
    <div class="section">${box('经写入方法 · 统一入口候选 ' + gateways.length, list(gateways), !!gateways.length)}
    ${via.length > gateways.length ? box('其他间接候选 · ' + (via.length - gateways.length), list(via.filter((e) => !gateways.includes(e)))) : ''}
    ${box('直接写入 · ' + writers.length, list(writers), !!writers.length)}
    ${box('直接读取 · ' + readers.length, list(readers), !!readers.length)}
    ${box('未确认 · ' + unknown.length, list(unknown))}</div>
    ${fields.length ? `<div class="section"><h3>已识别字段</h3>${fields.map((e) => pointRow(e.dst)).join('')}</div>` : ''}</section>`;
}
function relations(i) {
  const incoming = (I[i] || []).filter((e) => e.kind !== 'owns' || N[e.src].kind !== 'module');
  const outgoing = (O[i] || []).filter((e) => N[e.dst]?.kind !== 'event');
  const pending = outgoing.filter((e) => !e.dst || e.mode === 'unknown');
  const list = (rows, back = false) =>
    `<div class="cap">${
      rows
        .map((e) => {
          const dest = back ? e.src : e.dst;
          const detail = rel[e.kind] + ' · ' + modes[e.mode] + ' · ' + loc(e.ref);
          return `<div class="item"><span>${dest && e.mode !== 'unknown' ? linkPoint(dest) : h(e.symbol)}<small>${evidence(e.ref, detail)}${e.declaration ? ' · ' + evidence(e.declaration, '外部声明') : ''}</small></span>${e.binding === 'ffi' ? badge('FFI', 'agent') : ''}</div>`;
        })
        .join('') || empty('当前索引无证据')
    }</div>`;
  return `<div class="section">${box('反向入口与引用 · ' + incoming.length, list(incoming, true), incoming.length > 0 && incoming.length <= 8)}
    ${box('关联动作与实体 · ' + (outgoing.length - pending.length), list(outgoing.filter((e) => e.dst && e.mode !== 'unknown')), outgoing.length > pending.length)}
    ${pending.length ? box('未绑定或待核对 · ' + pending.length, list(pending)) : ''}</div>`;
}
function point() {
  const i = S.id,
    n = N[i],
    ref = S.ref || n?.ref;
  if (!n) return crumbs('源码依据') + source(ref);
  const related = (V.reverse[i] || []).map((id) => F[id]).sort((a, b) => a.origin.localeCompare(b.origin));
  const owner = n.kind === 'entry' ? links(i, ['triggers'])[0]?.dst : null;
  const used = owner ? (V.reverse[owner] || []).map((id) => F[id]) : related;
  const explain = (f) => {
    const candidates = [...f.actions, ...(f.local || []), ...f.related];
    const evidence = G.access[i];
    const sites = (evidence?.direct || []).map((k) => E[k]).filter((e) => candidates.includes(e.src));
    const indirect = (evidence?.via || [])
      .map((k) => E[k])
      .filter((e) => f.actions.includes(e.src) || (f.local || []).includes(e.src));
    const through = uniq(indirect.map((e) => '经 ' + N[e.dst].name));
    const actions = uniq(sites.map((e) => rel[e.kind] + ' · ' + N[e.src].name));
    const why = [...through, ...actions].slice(0, 3);
    return button(
      'flow:' + f.id,
      `<span><strong>${h(f.title)}</strong> ${mark(f.id)}<small>${h(why.join(' / ') || (f.origin === 'agent' ? 'Agent 分组' : '源码分组'))}</small></span>↗`,
      'item',
    );
  };
  const hits = direct.filter((r) => r.side === S.side && (r.point === i || r.possible.includes(i)));
  const target =
    hits.find((r) => r.point === i && r.line === (S.highlight || ev(ref).line)) ||
    hits.find((r) => r.point === i) ||
    hits[0];
  return (
    crumbs(kindName[n.kind]) +
    `<section class="hero"><div class="eyebrow">${kindName[n.kind]}　/　${h(n.form === 'virtual' ? '虚拟实体' : n.language || tagRole[n.role] || n.form || n.scope)}</div>
    <h1>${h(label(i))} ${mark(i)}</h1><div class="tags">${V.aliases[i] ? badge('Agent 命名', 'agent') + `<code>${h(n.name)}</code>` : ''}
    ${evidence(n.ref)}${n.partial ? badge('部分解析', 'warn') : ''}${hits.length ? button('diff:' + target.fileId + ':' + target.num, 'PR #' + pr.number + ' · 定位原始 diff ↗', 'outline') : ''}</div></section>
    <div class="split"><section>${source(ref, n)}
    ${n.kind === 'entity' ? access(i) : ''}
    ${n.kind === 'action' ? `<div class="panel"><h2>规则与出口</h2>${rules(i, true)}</div>` : ''}</section>
    <aside><div class="panel"><h2>哪些功能使用它</h2><small>直接分组、参数、字段或一步调用候选</small>
    <div class="cap">${used.map(explain).join('') || empty('没有已关联的功能')}</div></div>
    ${relations(i)}</aside></div>`
  );
}

function diff() {
  const first = direct[0] || changes[0];
  const fileId = S.fileId ?? first?.fileId ?? 0;
  const file = pr.changes[fileId];
  if (!file) return crumbs('PR 对照') + empty('两个版本没有差异');
  const rows = new Map(file.rows.map((r) => [r.num, r]));
  const selected = rows.get(S.line ?? first?.num) || file.rows[0];
  const fileTabs = pr.changes
    .map((f, id) => button('file:' + id, h(f.file) + ' · ' + f.rows.length, id === fileId ? 'active' : ''))
    .join('');
  const raw = file.patch
    .split('\n')
    .map((line, k) => {
      const r = rows.get(k),
        style = r ? (r.side === 'base' ? 'minus' : 'plus') : line.startsWith('@@') ? 'hunk' : '';
      return `<button class="patchline ${style} ${r && selected === r ? 'pick' : ''}" ${r ? 'data-do="line:' + k + '"' : 'disabled'}><i>${r?.line || ''}</i>${h(line)}</button>`;
    })
    .join('');
  const mapped = uniq(direct.map((r) => r.side + ':' + r.point)).map((s) =>
    direct.find((r) => r.side + ':' + r.point === s),
  );
  const hit = (r) =>
    button(
      'jump:' + r.fileId + ':' + r.num,
      `<span>${h(sides[r.side].nodes[r.point].name)}<small>${r.side === 'head' ? '变更后' : '变更前'} · ${h(r.why)}</small></span>↗`,
      'item',
    );
  const gap = (r) =>
    button(
      'jump:' + r.fileId + ':' + r.num,
      `<span>${h(pr.changes[r.fileId].file)}:${r.line}<small>${h(r.reason)}</small></span>↗`,
      'item',
    );
  return (
    crumbs('PR 前后对照') +
    `<section class="hero"><div class="spread"><h1>PR #${pr.number} · 前后对照</h1>
    ${external(repo && repo + '/pull/' + pr.number + '/files', 'GitHub 原始 diff')}</div>
    <div class="tags"><code>base ${pr.base}</code><span>→</span><code>head ${pr.head}</code></div>
    ${pr.base !== pr.mergeBase ? `<small>实际比较起点 · ${pr.mergeBase}</small>` : ''}
    <div class="tags">${badge('直接命中 ' + direct.length + ' 行', 'changed')}${badge('未映射 ' + missed.length + ' 行')}${button('mappr', '在全景上查看影响 →')}</div></section>
    <div class="split"><section><div class="tabs">${fileTabs}</div><article class="panel source"><div class="spread"><h3>原始 diff</h3><small>选择增删行查看关联</small></div><div class="patch">${raw}</div></article></section>
    <aside><section class="panel" id="selection">${selection(selected) || empty(file.unmapped)}</section>
    <div class="section">${box('命中的定义 · ' + mapped.length, `<div class="cap">${mapped.map(hit).join('')}</div>`, true)}
    ${box(
      '未映射 · ' + missed.length + ' 行',
      `<div class="cap">${missed.map(gap).join('')}</div>` +
        pr.changes
          .filter((f) => f.unmapped)
          .map((f) => empty(f.file + ' · ' + f.unmapped))
          .join(''),
    )}</div></aside></div>`
  );
}
function selection(r) {
  if (!r) return '';
  const { nodes, g, features } = sides[r.side],
    opposite = r.side === 'base' ? 'head' : 'base';
  const point = (s, i, txt) =>
    button('side:' + s + ':' + i + ':' + (i === r.point ? r.line : ''), h(txt), 'outline');
  const note = `<div class="spread"><h3>${r.side === 'base' ? '变更前' : '变更后'} · L${r.line}</h3>${badge(r.point ? '直接修改' : '无法映射', r.point ? 'changed' : 'warn')}</div>`;
  if (!r.point) return note + empty(r.reason) + (r.test ? point(r.side, r.test, '查看测试源码') : '');
  const name = nodes[r.point].name;
  const featuresFor = uniq([...r.features, ...r.possibleFeatures]);
  const evidenceKinds = {
    condition: '条件',
    result: '返回',
    loop: '循环',
    negative: '否定返回',
    failure: '异常分支',
  };
  const fact = sides[r.side].outgoing[r.point]?.find(
    (e) => e.kind === 'triggers' && g.evidence[e.ref].line === r.line,
  );
  const role = fact && nodes[fact.dst]?.role;
  const syntax = evidenceKinds[role] || '定义内源码';
  const lineText = g.files[g.evidence[nodes[r.point].ref].file][r.line - 1].trim().slice(0, 160);
  return (
    note +
    `<h2 class="section mono">${h(name)}</h2><p class="muted">${h(r.why)}</p>
    <div class="hint">${r.side === 'head' ? '增加' : '移除'}${h(syntax)} · <code>${h(lineText)}</code></div>
    <div class="row section">${point(r.side, r.point, '查看此侧源码')}${r.peer ? point(opposite, r.peer, '查看另一侧') : ''}</div>
    <div class="divider"></div><h3>可能受影响的实体或调用者</h3>
    ${r.possible.map((i) => button('side:' + r.side + ':' + i, h(nodes[i].name) + ' ↗', 'item')).join('') || empty('暂无静态关联')}
    <h3 class="section">关联功能</h3>${featuresFor.map((i) => button('sideflow:' + r.side + ':' + i, h(features[i].title) + ' ' + (r.features.includes(i) ? badge('含直接修改', 'changed') : badge('可能受影响', 'possible')) + ' ↗', 'item')).join('') || empty('缺少功能归属证据')}`
  );
}
function render() {
  bind();
  document.title = G.repo + ' · Invaria';
  const title =
    S.page === 'home'
      ? '项目全景'
      : S.page === 'flow'
        ? '功能线'
        : S.page === 'diff'
          ? 'PR 对照'
          : '源码与实体';
  const content =
    S.page === 'home' ? overview() : S.page === 'flow' ? flow() : S.page === 'diff' ? diff() : point();
  output.innerHTML = `<header><div class="bar"><button class="brand" data-do="home">${logo} Invaria</button>
  <nav class="nav">${button('home', '项目全景', S.page === 'home' ? 'active' : '')}${button('index', '入口与边界', '')}${pr ? button('diff', 'PR #' + pr.number, 'pr ' + (S.page === 'diff' ? 'active' : '')) : session ? button('attach', '打开 PR', 'pr') : ''}</nav>
  <span class="mono muted">${h(G.repo)}　·　${short(G.pin)}</span></div></header>
  <main>${content}<footer>Invaria　/　${h(title)}　·　证据固定于 <code>${G.pin}</code>　·　未确认项不代表不存在</footer></main>`;
  if (S.page === 'home') plot();
  if (S.open)
    document.querySelectorAll('details').forEach((el, i) => {
      if (i < S.open.length) el.open = S.open[i];
    });
  const selected = document.querySelector('.patchline.pick');
  if (selected) selected.parentElement.scrollTop = selected.offsetTop - selected.parentElement.offsetTop - 90;
  const hl = document.querySelector('.code .hl');
  if (hl) hl.parentElement.scrollTop = hl.offsetTop - hl.parentElement.offsetTop - 110;
  if (S.scroll)
    document.querySelectorAll('.code,.cap,.patch,.stick').forEach((el, i) => {
      if (S.scroll[i]) {
        el.scrollTop = S.scroll[i][0];
        el.scrollLeft = S.scroll[i][1];
      }
    });
  scrollTo(0, S.y || 0);
  history.replaceState(S, '');
}
function moveDiff(fileId, line) {
  save();
  S.fileId = fileId;
  S.line = line ?? pr.changes[fileId].rows[0]?.num;
  S.scroll = null;
  render();
}
output.addEventListener('input', (event) => {
  if (event.target.id === 'filter') {
    S.query = event.target.value;
    S.focus = null;
    plot();
  }
});
output.addEventListener('click', (event) => {
  const b = event.target.closest('[data-do]');
  if (!b) return;
  const [op, id, ref, at] = b.dataset.do.split(':');
  switch (op) {
    case 'attach':
      openPR();
      break;
    case 'back':
      history.back();
      break;
    case 'home':
      home();
      break;
    case 'flow':
      go('flow', id);
      break;
    case 'point':
      go('point', id, { ref });
      break;
    case 'source':
      go('point', '', { ref: id });
      break;
    case 'more':
      S.more = !S.more;
      save();
      render();
      break;
    case 'expand': {
      const items = [...document.querySelectorAll('.step details')],
        open = items.some((i) => !i.open);
      items.forEach((i) => (i.open = open));
      break;
    }
    case 'full':
      save();
      S.full = !S.full;
      S.scroll = null;
      render();
      break;
    case 'overlay':
      save();
      S.overlay = !S.overlay;
      render();
      break;
    case 'index':
      if (S.page !== 'home') go('home', '', { side: 'head' });
      {
        const panel = document.querySelector('.section .box');
        panel.open = true;
        panel.scrollIntoView();
      }
      break;
    case 'diff':
      go('diff', '', {
        side: 'head',
        overlay: true,
        fileId: id === undefined ? null : +id,
        line: ref === undefined ? null : +ref,
      });
      break;
    case 'mappr':
      go('home', '', { side: 'head', overlay: true });
      break;
    case 'file':
    case 'jump':
      moveDiff(+id, ref === undefined ? null : +ref);
      break;
    case 'line': {
      const f = S.fileId ?? direct[0]?.fileId ?? 0;
      S.line = +id;
      S.fileId = f;
      document.querySelector('.pick')?.classList.remove('pick');
      b.classList.add('pick');
      document.querySelector('#selection').innerHTML = selection(
        pr.changes[f].rows.find((r) => r.num === +id),
      );
      break;
    }
    case 'sideflow':
      go('flow', ref, { side: id });
      break;
    case 'side': {
      const site = changes.find(
        (r) => r.side === id && (r.point === ref || r.test === ref) && r.line === +at,
      );
      go('point', ref, { side: id, ref: site?.ref, highlight: site?.line });
      break;
    }
  }
});
render();

function openPR() {
  const dialog = document.createElement('dialog');
  dialog.innerHTML = `<form class="stack">
    <h2>在当前全景打开 PR</h2>
    <p class="muted">当前版本必须等于 PR 的 head · ${short(head.pin)}</p>
    <label>PR 编号<input name="pr" required pattern="[1-9][0-9]*" placeholder="编号"></label>
    <label>固定 base<input name="base" required pattern="[a-f0-9]{40}" placeholder="PR 的完整 base SHA"></label>
    <p role="status"></p>
    <div class="spread"><button type="button" class="outline">取消</button><button class="primary">核对版本并打开</button></div>
  </form>`;
  document.body.append(dialog);
  dialog.querySelector('.outline').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.querySelector('form').onsubmit = async (event) => {
    event.preventDefault();
    const body = JSON.stringify({ session, ...Object.fromEntries(new FormData(event.target)) });
    const status = dialog.querySelector('[role=status]');
    const submit = dialog.querySelector('.primary');
    submit.disabled = true;
    status.textContent = '正在核对 Git 版本与改动位置…';
    try {
      const res = await fetch('/api/panorama', {
        method: 'POST',
        headers: { 'x-invaria': document.body.dataset.token, 'Content-Type': 'application/json' },
        body,
      });
      const result = await res.json();
      if (!res.ok) throw Error(result.error);
      save();
      location.assign(result.url + '#compare');
    } catch (e) {
      status.textContent = e.message;
      submit.disabled = false;
    }
  };
  dialog.showModal();
}
if (pr && location.hash === '#compare' && S.page === 'home') go('diff', '', { side: 'head', overlay: true });
