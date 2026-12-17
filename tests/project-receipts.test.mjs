import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {devNull, tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scripts = join(root, 'skills/invaria-flow/scripts'), library = join(root, 'examples/pocket-library');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const hash = value => createHash('sha256').update(value).digest('hex');
const canonical = doc => JSON.stringify(doc, (_, v) => !v || typeof v !== 'object' || Array.isArray(v) ? v :
  Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])));
const check = (name, fn) => test(name, {skip: !python && '需要 Python 3.12'}, fn);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
Object.assign(env, {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ALLOW_PROTOCOL: 'file'});

function run(cmd, args, status = 0) {
  const child = spawnSync(cmd, args, {cwd: scripts, windowsHide: true, encoding: 'utf8', env, timeout: 30000});
  if (child.error) throw child.error;
  assert.equal(child.status, status, child.stderr || child.stdout);
  assert.doesNotMatch(child.stderr, /Traceback/);
  return status ? child.stderr : child.stdout;
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'invaria-observations-')), repo = join(dir, 'repo');
  t.after(() => rmSync(dir, {recursive: true, force: true, maxRetries: 3}));
  run('git', ['-c', 'core.hooksPath=' + join(dir, 'absent-hooks'), 'clone', '--quiet', '--no-checkout',
    join(root, 'vendor/pocket-library.bundle'), repo]);
  writeFileSync(join(repo, 'desk.py'), 'def borrow(): raise AssertionError("working copy")\n');
  writeFileSync(join(repo, 'schema.sql'), 'working copy is unrelated\n');
  for (const name of readdirSync(library).filter(f => f.endsWith('.json'))) {
    copyFileSync(join(library, name), join(dir, name));
  }
  const project = join(dir, 'project.json'), receipts = join(dir, 'receipts.json'), flow = join(dir, 'borrow.flow.json');
  const observations = ['--observations', project, receipts];
  const cli = (args, status) => run(python, ['-B', '-X', 'utf8', 'analyze.py', repo, '--facts-only', ...args], status);
  return {dir, repo, cli, project, receipts, flow, observations};
}

check('Pinned observations add 8, 4, 2 and 3 scenarios without changing the automatic graph or PR', t => {
  const {dir, repo, cli, project, receipts, observations} = fixture(t);
  const bare = join(dir, 'bare'), linked = join(dir, 'linked');
  const compare = ['--base', 'HEAD~1', '--head', 'HEAD', '--focus-pr'];
  cli([...compare, '--out', bare]);
  cli([...compare, ...observations, '--out', linked]);
  const data = read(join(linked, 'analysis.json')), plain = read(join(bare, 'analysis.json'));
  const {observationSource: source, functions, inputHashes} = data;
  assert.equal(source.pin, read(project).pin);
  assert.equal(source.scope, read(receipts).scope);
  assert.equal(inputHashes.receipts, read(project).receiptsSha256);
  assert.equal(inputHashes.observationFiles, hash(canonical(source.files)));
  assert.equal(source.files['desk.py'], data.sources['desk.py']);
  assert.equal(source.files['schema.sql'], hash(run('git', ['-C', repo, 'show', 'HEAD:schema.sql'])));
  assert.equal(read(join(linked, 'manifest.json')).inputHashes.receipts, inputHashes.receipts);
  const witnessed = functions.filter(f => f.observations);
  assert.deepEqual(witnessed.map(f => [f.id, f.observations.length]), [
    ['desk.py::borrow', 8], ['desk.py::give_back', 4], ['desk.py::mine', 2], ['waitlist.py::promote', 3],
  ]);
  const records = read(receipts).runs;
  for (const entry of witnessed.flatMap(f => f.observations)) {
    const {title, trace: steps, ...summary} = entry;
    const {trace, feature, scenario, ...actual} = records.find(r => r.id === entry.id);
    assert.deepEqual(summary, actual);
    const graph = read(join(dir, feature + '.flow.json'));
    assert.equal(title, graph.scenarios.find(s => s.id === scenario).title);
    assert.deepEqual(steps, trace.map(event => ({...event, label: graph.nodes.find(n => n.id === event.node).label})));
  }
  for (const f of witnessed) delete f.observations;
  delete data.observationSource;
  data.inputHashes = plain.inputHashes;
  assert.deepEqual(data, plain);
  assert.ok(JSON.parse(cli([...compare, ...observations, '--verify', linked])).verified);
  const rendered = join(dir, 'page');
  run(python, ['-B', '-X', 'utf8', 'analyze.py', repo, ...compare, ...observations, '--out', rendered]);
  const page = read(join(rendered, 'analysis.json'));
  const runs = page.functions.flatMap(f => f.observations || []);
  const events = runs.flatMap(r => r.trace);
  assert.equal(events.length, 70);
  for (const event of events) assert.ok(page.excerpts[event.file][event.line].trim());
  const queued = runs.find(r => r.id === 'borrow-full');
  assert.equal(queued.trace.at(-1).event, 'return');
  assert.match(page.excerpts['desk.py'][queued.trace.at(-1).line], /with db/);
  const flow = join(dir, 'borrow.flow.json'), updated = read(flow);
  updated.scenarios[0].title = 'name drift';
  writeFileSync(flow, JSON.stringify(updated));
  assert.match(cli([...compare, ...observations, '--verify', linked], 1), /inputHashes.*flows/);
});

check('Mismatched pins, out-of-scope files, drifted receipts and unrelated declarations are rejected', t => {
  const {dir, cli, project, receipts, flow, observations} = fixture(t);
  const out = join(dir, 'rejected');
  const reject = (pattern, ...flags) => {
    assert.match(cli([...flags, ...observations, '--out', out], 1), pattern);
    assert.equal(existsSync(out), false);
  };
  reject(/pinned Git/);
  reject(/revision/, '--head', 'HEAD~1');
  reject(/outside analysis/, '--head', 'HEAD', '--exclude', 'loans.py');
  reject(/excluded/, '--head', 'HEAD', '--exclude', 'schema.sql');
  const changed = (file, edit) => {
    const value = read(join(library, file.slice(dir.length + 1)));
    edit(value);
    writeFileSync(file, JSON.stringify(value));
  };
  changed(project, p => delete p.receiptsSha256);
  reject(/pin the receipt/, '--head', 'HEAD');
  changed(project, p => p.features[0].entry = read(flow).nodes[0].refs[1]);
  reject(/unique declaration/, '--head', 'HEAD');
  changed(project, () => {});
  changed(flow, f => f.operations.d16.symbol = 'desk.mine');
  reject(/Unknown operation/, '--head', 'HEAD');
  changed(flow, () => {});
  changed(receipts, r => r.runs[0].response = 'forged');
  reject(/Receipt content changed/, '--head', 'HEAD');
  // Two steps in loans.py share a module. The same module alone cannot validate the operation.
  changed(flow, f => f.nodes.find(n => n.id === 'active').refs.push(f.nodes.find(n => n.id === 'issue').refs[0]));
  changed(receipts, r => r.runs[0].trace.find(e => e.node === 'active').line = 13);
  changed(project, p => p.receiptsSha256 = hash(canonical(read(receipts))));
  reject(/outside its declared operation/, '--head', 'HEAD');
});

check('An ambiguous location or mismatched file hash fails atomically, independent of display names', t => {
  const {dir, repo, project, receipts} = fixture(t);
  const program = `from copy import deepcopy
from pathlib import Path
import sys
from collect_facts import collect
from project_receipts import attach_observations
from source_snapshot import snapshot
work, repo, project, receipts = map(Path, sys.argv[1:])
head = snapshot(repo, work / "git", "HEAD")
base = dict(collect(head, "native", None), mode="git", inputHashes={}, scope=dict(include=[], exclude=[]))
for mode in ("duplicate", "stale"):
    doc = deepcopy(base)
    if mode == "duplicate":
        fn = next(f for f in doc["functions"] if f["symbol"] == "promote")
        doc["functions"].append(dict(fn, id="another", symbol="unrelated"))
    else:
        doc["sources"]["desk.py"] = "0"*64
    saved = deepcopy(doc)
    try:
        attach_observations(doc, head, repo, project, receipts)
    except ValueError as error:
        assert ("unique declaration" if mode == "duplicate" else "source changed") in str(error)
        assert doc == saved
    else:
        raise AssertionError(mode)`;
  run(python, ['-B', '-X', 'utf8', '-c', program, dir, repo, project, receipts]);
});
