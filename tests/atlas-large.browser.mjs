// Optional, local acceptance. Run node tests/atlas-large.browser.mjs path/to/report
// The directory must contain the trusted analyzer's index.html and analysis.json.
import assert from 'node:assert/strict';
import {createReadStream, existsSync, readFileSync, statSync} from 'node:fs';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {dirname, join, resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {gunzipSync} from 'node:zlib';

const input = resolve(process.argv[2] || 'output/map');
const html = statSync(input).isDirectory() ? join(input, 'index.html') : input;
const facts = join(dirname(html), 'analysis.json');
const data = JSON.parse(readFileSync(facts, 'utf8'));
assert.equal(data.schema, 'invaria-analysis/1', 'Expected one analyzer report');
const ids = new Map(data.functions.map((fn, i) => [fn.id, i]));
const target = call => call.target && ids.has(call.target) && !(call.candidates?.length > 1);
const equal = (a, b, note) => assert.ok(isDeepStrictEqual(a, b), note);

// Independent decoding catches lost fields even in segments the browser never opens.
function verify(htmlText) {
  const pieces = new Map();
  const script = /<script id="([^"]+)" type="application\/json">([^<]*)<\/script>/g;
  for (const [, id, body] of htmlText.matchAll(script)) {
    assert.ok(!pieces.has(id), 'Duplicate segment ' + id);
    pieces.set(id, body);
  }
  if (pieces.get('payload')?.trimStart().startsWith('{')) {
    assert.equal(pieces.size, 1);
    equal(JSON.parse(pieces.get('payload')), data, 'Inline JSON differs from analysis.json');
    return 0;
  }
  const count = pieces.size;
  const get = id => {
    const body = pieces.get(id);
    assert.ok(body, 'Missing or reused segment ' + id);
    pieces.delete(id);
    const bytes = Buffer.from(body, 'base64');
    assert.equal(bytes.toString('base64') === body, true, 'Invalid base64 in ' + id);
    return JSON.parse(gunzipSync(bytes).toString('utf8'));
  };
  const plan = get('payload'), terms = get('searchTerms');
  assert.equal(plan.schema, 'invaria-segments/1');
  const {root, index, columns, links, files} = plan;
  assert.equal(new Set(columns).size, columns.length);
  for (const rows of [index, links, terms, root.functions]) assert.equal(rows.length, data.functions.length);
  let group = [], current = '', next = 0;
  for (const [i, fn] of root.functions.entries()) {
    const [block, offset, mask, unresolved] = index[i];
    if (current !== block) {
      assert.equal(next, group.length);
      group = get(block);
      current = block;
      next = 0;
    }
    assert.equal(offset, next++);
    const attrs = group[offset];
    for (const name of Object.keys(attrs)) {
      assert.ok(columns.includes(name) && !Object.hasOwn(fn, name), 'Unexpected function field ' + name);
    }
    assert.equal(mask, columns.reduce((m, key, j) => m + (Object.hasOwn(attrs, key) ? 2 ** j : 0), 0));
    Object.assign(fn, attrs);
    const calls = fn.calls || [];
    const resolved = calls.flatMap((c, j) => target(c) ? [[ids.get(c.target), j]] : []);
    equal(links[i], resolved, 'Incorrect call links for ' + fn.id);
    assert.equal(unresolved, calls.some(c => c.candidates?.length && !c.target));
    equal(terms[i], [...(fn.returns || []).map(r => r.value ?? null),
      ...(fn.branches || []).map(b => b.condition ?? null)], 'Incorrect search index for ' + fn.id);
  }
  assert.equal(next, group.length);
  for (const [field, locations] of Object.entries(files)) {
    assert.ok(['excerpts', 'beforeExcerpts'].includes(field));
    assert.deepEqual(root[field], {});
    for (const [name, id] of Object.entries(locations)) {
      const lines = get(id);
      assert.deepEqual(Object.keys(lines), [name]);
      root[field][name] = lines[name];
    }
  }
  assert.equal(pieces.size, 0, 'Unused segments');
  const ranges = {};
  for (const [name, rows] of Object.entries(root.excerpts || {})) {
    const spans = [];
    for (const [key, line] of Object.entries(rows)) {
      if (typeof line !== 'string') continue;
      const n = Number(key), last = spans.at(-1);
      if (last && last[1] === n - 1) last[1] = n;
      else spans.push([n, n]);
    }
    ranges[name] = spans;
  }
  equal(plan.lines, ranges, 'Source buttons disagree with available excerpts');
  equal(root, data, 'Reconstructed page differs from analysis.json');
  return count;
}

const result = {segments: verify(readFileSync(html, 'utf8')), functions: ids.size, pin: data.pin};
const route = (fn, node) => '#flow?' + new URLSearchParams({f: fn.id, ...(node && {n: node.id, mode: 'source'})});
const destination = href => new URLSearchParams(href.split('?')[1]).get('f');
const entries = '.feature .read';
const mapped = c => data.functions[ids.get(c.target)];
const outgoing = fn => fn.calls?.find(c => target(c) && mapped(c).file !== fn.file);
const hasSource = fn => typeof data.excerpts?.[fn.file]?.[fn.line] === 'string';

async function verifyPage(page, url) {
  const visit = async (fn, node) => {
    await page.waitForFunction(({id, symbol, step}) => {
      const params = new URLSearchParams(location.hash.split('?')[1]);
      if (params.get('f') !== id || !document.querySelector('#app:not([aria-busy]) #context')) return false;
      const code = document.querySelector('#context .bigcode')?.textContent;
      return step ? params.get('n') === step.id && code === step.text : code?.startsWith(symbol + '(');
    }, {id: fn.id, symbol: fn.symbol, step: node && {id: node.id, text: node.text}});
    assert.equal(await page.locator('[role=alert]').count(), 0);
  };
  const checks = [];
  async function source(fn, line) {
    const text = data.excerpts?.[fn.file]?.[line];
    if (typeof text !== 'string') return;
    const button = page.locator('#context button[data-action="source"]').first();
    assert.equal(await button.getAttribute('data-file'), fn.file);
    assert.equal(Number(await button.getAttribute('data-line')), line);
    await button.click();
    const marked = page.locator('dialog[open] .srcrow.mark').first();
    const observed = await marked.evaluate(el => [Number(el.querySelector('em').textContent),
      [...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent).join('')]);
    assert.deepEqual(observed, [line, text]);
    await page.keyboard.press('Escape');
    checks.push(fn.file + ':' + line);
  }

  // A GraphQL directory can be the default view. Exercise the ordinary call map here.
  await page.goto(url + '#map');
  const pool = data.functions.filter(f => !f.test);
  if (!pool.length) {
    await page.locator('#app:not([aria-busy])').waitFor();
    assert.equal(await page.locator('[role=alert]').count(), 0);
    result.firstPage = 0;
    return;
  }
  await page.locator('#app:not([aria-busy]) .feature .read').first().waitFor();
  const visible = new Set((await page.locator(entries).evaluateAll(xs => xs.map(x => x.getAttribute('href'))))
    .map(destination));
  assert.ok(visible.size && [...visible].every(id => ids.has(id)), 'Unmapped feature link');
  result.firstPage = visible.size;
  const other = pool.filter(f => !visible.has(f.id));
  const sample = other.length ? other : pool;
  const first = sample.find(f => outgoing(f) && hasSource(f)) || sample.find(outgoing) ||
    sample.find(hasSource) || sample[0];
  assert.ok(first, 'No visible business function');
  result.offPage = !visible.has(first.id);
  result.search = first.id;
  await page.locator('#query').fill(first.id);
  await page.waitForFunction(id => [...document.querySelectorAll('#app:not([aria-busy]) .feature .read')]
    .some(x => new URLSearchParams(x.hash.split('?')[1]).get('f') === id), first.id);
  const hits = page.locator(entries);
  const loc = (await hits.evaluateAll(xs => xs.map(x => x.hash))).findIndex(h => destination(h) === first.id);
  await hits.nth(loc).click();
  await visit(first);
  await source(first, first.line);

  const caller = outgoing(first) ? first : pool.find(outgoing);
  if (caller) {
    if (caller !== first) {
      await page.evaluate(hash => { location.hash = hash; }, route(caller));
      await visit(caller);
    }
    const call = outgoing(caller), callee = mapped(call);
    const anchors = page.locator('#context a.item[href^="#flow"]');
    const index = await anchors.evaluateAll((links, calleeId) => links.findIndex(link => {
      const params = new URLSearchParams(link.hash.split('?')[1]);
      return params.get('f') === calleeId && !params.has('n');
    }), callee.id);
    assert.ok(index >= 0, 'Missing cross-file destination');
    const anchor = anchors.nth(index);
    if (!await anchor.isVisible()) await anchor.locator('xpath=ancestor::details[1]/summary').click();
    await anchor.click();
    await visit(callee);
    await source(callee, callee.line);
    await page.goBack();
    await visit(caller);
    result.crossFile = [caller.id, callee.id];
  }

  // Cold navigate directly to an unvisited step. The hash must survive a fresh document load.
  const pick = f => f.cfg?.nodes.find(n => n.kind !== 'implicit' && n.text && data.excerpts?.[f.file]?.[n.line]);
  const deep = sample.findLast(f => f !== first && pick(f)) || sample.findLast(pick) || sample.at(-1);
  const step = pick(deep) || deep.cfg?.nodes.find(n => n.kind !== 'implicit' && n.text);
  await page.goto(url + '?deep=1' + route(deep, step));
  await visit(deep, step);
  await source(deep, step?.line || deep.line);
  result.deep = [deep.id, step?.id];
  result.source = checks;

  // Real hash changes race outstanding decompressions. The final view must win.
  const rapid = [pool.at(-1), pool[Math.floor(pool.length / 2)], pool[0], first];
  await page.evaluate(async hashes => {
    for (const hash of hashes) {
      location.hash = hash;
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }, rapid.map(f => route(f)));
  await visit(first);
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(destination(new URL(page.url()).hash), first.id);
  assert.ok((await page.locator('#context .bigcode').first().textContent()).startsWith(first.symbol + '('));
  assert.equal(await page.locator('[role=alert]').count(), 0);
}

async function main() {
  let chromium;
  try {
    ({chromium} = createRequire(import.meta.url)('playwright'));
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND' || !e.message.includes("'playwright'")) throw e;
    console.log('Payload verified. SKIP browser check because Playwright is not installed.', result);
    return;
  }
  const executablePath = process.env.INVARIA_TEST_CHROMIUM || process.env.INVARIA_CHROMIUM ||
    process.env.CHROMIUM || ['/usr/bin/chromium', '/usr/bin/google-chrome', chromium.executablePath()].find(existsSync);
  assert.ok(executablePath, 'Set INVARIA_TEST_CHROMIUM to a local Chromium executable');
  const faults = [];
  const server = createServer((req, res) => {
    if (req.url === '/favicon.ico') return res.writeHead(204).end();
    if (req.method !== 'GET' || !['/', '/?deep=1'].includes(req.url)) return res.writeHead(404).end();
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
    createReadStream(html).pipe(res);
  });
  const browser = await chromium.launch({headless: true, executablePath,
    args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  try {
    await new Promise(ok => server.listen(0, '127.0.0.1', ok));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const context = await browser.newContext({viewport: {width: 1440, height: 920}, serviceWorkers: 'block'});
    await context.route('**/*', r => {
      const req = r.request();
      if (req.isNavigationRequest() && [origin + '/', origin + '/?deep=1'].includes(req.url())) return r.continue();
      faults.push('Unexpected request ' + req.url().slice(0, 160));
      return r.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(60000);
    page.on('pageerror', e => faults.push(e.message));
    page.on('console', m => { if (m.type() === 'error') faults.push(m.text().slice(0, 160)); });
    page.on('crash', () => faults.push('Renderer crashed'));
    page.on('websocket', () => faults.push('Unexpected WebSocket'));
    await page.addInitScript(() => {
      const alerts = new MutationObserver(() => {
        if (!document.querySelector('[role="alert"]')) return;
        alerts.disconnect();
        console.error('Visible loading error');
      });
      alerts.observe(document, {subtree: true, childList: true});
    });
    await verifyPage(page, origin + '/');
    assert.deepEqual(faults, []);
    console.log('Verified report', JSON.stringify(result));
  } finally {
    await browser.close();
    server.close();
  }
}

await main();
