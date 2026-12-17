import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {devNull, tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scripts = join(root, 'skills/invaria-flow/scripts');
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
Object.assign(env, {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ALLOW_PROTOCOL: 'file'});
const options = {env, windowsHide: true, timeout: 30000, encoding: 'utf8', cwd: scripts};

function review(t, bundle, base, head, ...flags) {
  const dir = mkdtempSync(join(tmpdir(), 'invaria-reading-'));
  t.after(() => rmSync(dir, {recursive: true, force: true, maxRetries: 3}));
  const repo = join(dir, 'repo'), out = join(dir, 'pr');
  execFileSync('git', ['-c', 'core.hooksPath=' + join(dir, 'no-hooks'), 'clone', '--quiet',
    '--no-checkout', join(root, 'vendor', bundle + '.bundle'), repo], options);
  execFileSync(python, ['-B', '-X', 'utf8', 'analyze.py', repo, '--base', base, '--head', head,
    '--facts-only', '--out', out, ...flags], options);
  return JSON.parse(readFileSync(join(out, 'analysis.json'), 'utf8'));
}

function lines(data, id) {
  const items = data.pr.direct.filter(d => d.reading);
  assert.deepEqual(items.map(d => d.id), [id]);
  const {reading} = items[0];
  const {cfg} = data.functions.find(f => f.id === id);
  const source = key => cfg.nodes.find(n => n.id === key);
  const result = [source(reading.condition).line];
  for (const side of ['true', 'false']) {
    let from = reading.condition;
    result.push(reading[side].map((to, index) => {
      const kind = index === 0 ? side : 'next';
      assert.ok(cfg.edges.some(e => e.from === from && e.to === to && e.kind === kind));
      from = to;
      return [source(to).line, source(to).text];
    }));
    assert.equal(source(from).kind, 'return');
  }
  return result;
}

const check = (name, fn) => test(name, {skip: !python && '需要 Python 3.12'}, fn);
check('PR reading preserves the intervening calls on opposite arms of two different changes', t => {
  const ticket = review(t, 'ticket-office', 'HEAD~2', 'HEAD~1', '--focus-pr',
    '--policy', join(root, 'examples/ticket-office/policy.json'));
  assert.deepEqual(lines(ticket, 'booking.py::place'), [
    7, [[8, 'ledger.enqueue(show, guest)'], [9, 'return "WAITING"']], [[10, 'return "SOLD_OUT"']],
  ]);
  assert.equal(ticket.pr.summary.introduced, 4);
  const library = review(t, 'pocket-library', 'HEAD~1', 'HEAD');
  assert.deepEqual(lines(library, 'desk.py::give_back'), [
    39, [[40, 'return Reply("TRANSFERRED", next_ticket)']],
    [[41, 'shelf.put_back(db, book)'], [42, 'return Reply("RETURNED", closed[0])']],
  ]);
  assert.equal(library.findings.length, 0);
  const fixed = review(t, 'ticket-office', 'HEAD~1', 'HEAD');
  assert.ok(fixed.pr.direct.every(d => !d.reading), 'a changed match has no two-arm summary');
});

check('Incomplete or uncertain evidence omits the reading without changing facts or findings', t => {
  const data = review(t, 'ticket-office', 'HEAD~2', 'HEAD~1');
  const id = 'booking.py::place';
  const sample = {functions: data.functions.filter(f => f.id === id),
    pr: {...data.pr, direct: data.pr.direct.filter(d => d.id === id)}, findings: data.findings};
  const cases = [sample];
  for (const edit of [
    d => d.test = true, d => d.mapping = 'uncertain', d => d.status = 'added',
    d => d.after.lines = [], d => d.calls.added = [], d => d.returns.added = [],
    d => d.branches.added.push(d.branches.added[0]),
    (_, cfg) => cfg.nodes = [],
    (_, cfg, edge) => edge.confidence = 'candidate',
    (_, cfg, edge) => cfg.edges.splice(cfg.edges.indexOf(edge), 1),
    (_, cfg, edge) => cfg.edges.push({...edge}),
    (_, cfg, edge) => edge.to = edge.from,
    (d, cfg, edge) => edge.to = d.reading.false[0],
  ]) {
    const copy = structuredClone(sample), d = copy.pr.direct[0], cfg = copy.functions[0].cfg;
    edit(d, cfg, cfg.edges.find(e => e.from === d.reading.condition && e.kind === 'true'));
    cases.push(copy);
  }
  const code = `import json,sys
from pr_reading import attach_reading
for index, data in enumerate(json.load(sys.stdin)):
    original = data["pr"]["direct"][0].pop("reading")
    snapshot = json.dumps(data, sort_keys=True)
    data["pr"]["direct"][0]["reading"] = original
    attach_reading(data)
    actual = data["pr"]["direct"][0].pop("reading", None)
    assert actual == (original if index == 0 else None), index
    assert json.dumps(data, sort_keys=True) == snapshot, index`;
  execFileSync(python, ['-B', '-X', 'utf8', '-c', code], {...options, input: JSON.stringify(cases)});
});
