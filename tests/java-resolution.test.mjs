import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {javaPython, javaPythonReason} from './python.mjs';

const scripts = fileURLToPath(new URL('../skills/invaria-flow/scripts/', import.meta.url));
const check = (name, fn) => test(name, {skip: !javaPython && javaPythonReason}, fn);
function inspect(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'invaria-overloads-'));
  t.after(() => rmSync(dir, {recursive: true, force: true, maxRetries: 3}));
  const repo = join(dir, 'src'), index = join(dir, 'index'), report = join(dir, 'report');
  mkdirSync(repo);
  for (const [file, source] of Object.entries(files)) writeFileSync(join(repo, file), source);
  const cli = (script, ...args) => execFileSync(javaPython, [
    '-E', '-s', '-B', '-X', 'utf8', ...(script === 'lookup' ? ['-S'] : []), script + '.py', ...args,
  ], {cwd: scripts, encoding: 'utf8', timeout: 30000, windowsHide: true});
  cli('scan', repo, '--jobs', '1', '--out', index);
  cli('analyze', repo, '--engine', 'native', '--facts-only', '--out', report);
  const data = JSON.parse(readFileSync(join(report, 'analysis.json'), 'utf8'));
  const lookup = key => JSON.parse(cli('lookup', index, key));
  const candidate = symbol => {
    const fn = data.functions.find(f => f.symbol === symbol);
    assert.equal(fn.calls.length, 1, symbol);
    const call = fn.calls[0];
    assert.equal(call.target, null);
    return call;
  };
  return {lookup, candidate, data};
}

check('A damaged overload cannot redirect its local or external callers to a synchronized sibling', t => {
  const {lookup, candidate, data} = inspect(t, {
    'Recovery.java': `class Recovery {
    synchronized int reserve(String sku) { return 1; }
    int reserve(int units) { return (units; }
    int submit() { return reserve(2); }
}`,
    'Client.java': `class Client {
    int send(Recovery desk) { return desk.reserve(2); }
}`,
  });
  for (const [symbol, file, line] of [['Recovery.submit', 'Recovery.java', 4], ['Client.send', 'Client.java', 2]]) {
    const graph = lookup(symbol);
    assert.deepEqual(graph.calls, []);
    assert.deepEqual(graph.nodes.map(n => n.symbol), [symbol]);
    assert.ok(graph.warnings.some(w => w.includes('L' + line) && w.includes('reserve')));
    const call = candidate(symbol);
    assert.deepEqual([call.candidates, call.resolution], [[], 'incomplete-overload']);
    assert.ok(data.diagnostics.some(d => d.file === file && d.line === line && d.message.includes('reserve')));
  }
  const sibling = lookup('Recovery.reserve');
  assert.deepEqual(sibling.calls, []);
  assert.deepEqual(sibling.nodes[0].methodProtection, ['synchronized']);
});

check('Compatible varargs stay in the overload set, including an empty tail and a damaged body', t => {
  const {lookup, candidate, data} = inspect(t, {
    'Spread.java': `class Spread {
    synchronized int reserve(String sku, String lot) { return 1; }
    int reserve(int... units) { return units.length; }
    int submit() { return reserve(1, 2); }
    int empty() { return reserve(); }
    int pack(String key, int... units) { return units.length; }
    int many() { return pack("a", 1, 2); }
}`,
    'Broken.java': `class Broken {
    synchronized int reserve(String sku, String lot) { return 1; }
    int reserve(int... units) { return (units.length; }
    int submit() { return reserve(1, 2); }
}`,
  });
  const submit = lookup('Spread.submit');
  assert.deepEqual(submit.calls, []);
  assert.ok(submit.warnings.some(w => w.includes('2 possible definitions')));
  const resolve = symbol => candidate(symbol).candidates.map(id => data.functions.find(f => f.id === id).line);
  assert.deepEqual(resolve('Spread.submit'), [2, 3]);
  for (const [symbol, line] of [['Spread.empty', 3], ['Spread.many', 6]]) {
    assert.deepEqual(resolve(symbol), [line]);
    assert.deepEqual(lookup(symbol).nodes.map(n => n.methodProtection), [[], []]);
  }
  assert.deepEqual(lookup('Broken.submit').calls, []);
  assert.equal(candidate('Broken.submit').resolution, 'incomplete-overload');
});

check('Nonmatching arity and a static caller keep their independently supported edges', t => {
  const {lookup, candidate} = inspect(t, {
    'Desk.java': `class Desk {
    static synchronized int size(int n) { return n; }
    int size(String text) { return (text.length(); }
    int size() { return 0; }
    static int exact() { return size(1); }
    int empty() { return size(); }
}`,
  });
  for (const [symbol, line, guards] of [['Desk.exact', 2, ['synchronized']], ['Desk.empty', 4, []]]) {
    const graph = lookup(symbol);
    assert.equal(graph.calls.length, 1);
    assert.deepEqual(graph.calls[0].callerGuards, []);
    assert.deepEqual(graph.nodes[0].methodProtection, []);
    assert.deepEqual([graph.nodes[1].line, graph.nodes[1].methodProtection], [line, guards]);
    const call = candidate(symbol);
    assert.equal(call.candidates.length, 1);
    assert.ok(call.candidates[0].includes('@' + line + '.'));
  }
});
