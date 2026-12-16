import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const gold = JSON.parse(readFileSync(join(root, 'model/atlas-service.json'), 'utf8'));
const source = join(root, gold.fixture);
const web = process.env.INVARIA_TYPESCRIPT || [root, join(root, 'skills/invaria-flow')]
  .some(dir => existsSync(join(dir, 'node_modules/typescript/lib/typescript.js')));
const go = process.env.INVARIA_GO || /^go version go1\./.test(spawnSync('go', ['version'], {
  cwd: tmpdir(), encoding:'utf8', timeout:5000, env:{...process.env, GOENV:'off', GOWORK:'off', GOTOOLCHAIN:'local'},
}).stdout || '');

test('service reference labels still cover the frozen source files byte for byte', () => {
  for (const [path, hash] of Object.entries(gold.sources))
    assert.equal(createHash('sha256').update(readFileSync(join(source, path))).digest('hex'), hash, path);
});

function analyze(files) {
  const work = mkdtempSync(join(tmpdir(), 'invaria-service-'));
  try {
    const out = join(work, 'report');
    const opts = [join(root,'skills/invaria-flow/scripts/analyze.py'), source, '--engine', 'native', '--facts-only',
      ...files.flatMap(file => ['--include', file])];
    for (const direction of ['--out', '--verify']) {
      const result = JSON.parse(execFileSync(python, ['-B','-X','utf8', ...opts, direction, out],
        {cwd:root, encoding:'utf8', timeout:190000}));
      if (direction === '--verify') assert.equal(result.verified, true);
    }
    return JSON.parse(readFileSync(join(out, 'analysis.json'), 'utf8'));
  } finally {
    rmSync(work, {recursive:true, force:true});
  }
}

function check(files) {
  const data = analyze(files);
  const included = file => !files.length || files.includes(file);
  const routes = data.functions.flatMap(fn => (fn.declarations || []).map(({file,line,method,path,kind}) => {
    assert.equal(kind, 'http');
    assert.equal(fn.file, file);
    return {file, line, method, path, handler:fn.symbol, definition:fn.line};
  }));
  assert.deepEqual(routes, gold.routes.filter(route => included(route.file)));
  assert.equal(data.entrySummary.primary, routes.length);
  assert.equal(data.entrySummary.declarations, routes.length);
  assert.deepEqual(data.entries.filter(e => e.primary).map(e => e.id).sort(),
    routes.map(r => r.file + '::' + r.handler).sort());
  for (const fake of gold.nonRoutes)
    assert.ok(!routes.some(r => r.file === fake.file && (r.path === fake.path || r.line === fake.line)));
  for (const dynamic of gold.dynamic.filter(r => included(r.file)))
    assert.ok(data.diagnostics.some(d => d.file === dynamic.file && d.line === dynamic.line));
  for (const [file, caller, line, target] of gold.localCalls.filter(([file]) => included(file))) {
    const fn = data.functions.find(f => f.file === file && f.symbol === caller);
    assert.ok(fn.calls.some(c => c.line === line && c.target?.replaceAll('.<locals>.','.') === file + '::' + target),
      caller + ' → ' + target);
  }
  const gaps = data.findings.map(f => {
    assert.equal(f.kind, 'unhandled-outcome');
    assert.equal(f.dispatch, 'lookup');
    assert.equal(f.confidence, 'proven');
    assert.equal(f.related.length, 1);
    assert.equal(f.related[0].file, f.file);
    return {file:f.file, caller:f.function.split('::')[1], callLine:f.callLine, tableLine:f.tableLine,
      line:f.line, value:f.value, source:f.related[0].line};
  });
  assert.deepEqual(gaps, gold.missing);
}

test('the declared intake endpoint reaches nested helpers and a missing destination',
  {skip:python ? false : '需要 Python 3.12'}, () => check(['intake/api.py']));

test('the public CLI distinguishes three service declarations, dynamic mounts and shadowed receivers',
  {skip:python && web && go ? false : '需要 Python 3.12、TypeScript 5.9.3 和 Go'}, () => check([]));
