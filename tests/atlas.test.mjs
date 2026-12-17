import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {devNull, tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python, javaPython, javaPythonReason} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const skill = join(root, 'skills/invaria-flow');
const ticketDir = join(root, 'examples/ticket-office');
const policy = join(ticketDir, 'policy.json');
const brokenLabels = join(ticketDir, 'ticket.labels.json');
const fixedLabels = join(ticketDir, 'fix.labels.json');
const ticketPins = [
  '56e0d374b4059ebe0927651818f345d9ccb34052',
  '31e04f4a40aac9ffb2f490f5e2105f6304ee2fd4',
  '961dce7316bfaa7337bbc8f6db6319eedf5c1efb'
];
const check = (title, fn) => test(title, {skip: !python && '需要 Python 3.12'}, fn);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));
const save = (path, data) => writeFileSync(path, JSON.stringify(data));
const analysis = dir => json(join(dir, 'analysis.json'));
const fn = (data, id) => data.functions.find(f => f.id === id);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
Object.assign(env, {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
  GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file'});

function run(command, args, cwd, status = 0) {
  const result = spawnSync(command, args, {cwd, env, timeout: 30000, windowsHide: true,
    encoding: 'utf8', maxBuffer: 4 * 1024 * 1024});
  if (result.error) throw result.error;
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.doesNotMatch(result.stderr, /Traceback \(most recent call last\)/);
  return result;
}

function git(repo, ...args) {
  return run('git', ['-c', 'core.autocrlf=false', '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=' + join(repo, '.no-hooks'), ...args], repo).stdout;
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'invaria-atlas-'));
  t.after(() => rmSync(dir, {recursive: true, force: true, maxRetries: 3}));
  // Test an isolated, copyable skill. Changes to a parser in another test cannot
  // silently change the tool fingerprints between generation and verification.
  copyFileSync(join(skill, 'requirements-universal.txt'), join(dir, 'requirements-universal.txt'));
  for (const section of ['scripts', 'templates']) {
    mkdirSync(join(dir, section));
    for (const name of readdirSync(join(skill, section))) {
      if (/\.(py|go|mjs)$/.test(name) || name === 'atlas.html' || name === 'atlas-segments.js') {
        copyFileSync(join(skill, section, name), join(dir, section, name));
      }
    }
  }
  return dir;
}

function clone(dir, name = 'ticket-office') {
  const repo = join(dir, name);
  const bundle = join(root, 'vendor', name + '.bundle');
  if (name === 'ticket-office') {
    assert.equal(hash(readFileSync(bundle)), 'bd79399e91ced9eed726bfcb39d811d0d4b22ae868914c30c888533a47533be4');
  }
  git(dir, 'clone', '--quiet', '--no-checkout', bundle, repo);
  if (name === 'ticket-office') {
    assert.deepEqual(git(repo, 'rev-list', '--reverse', 'HEAD').trim().split(/\r?\n/), ticketPins);
  }
  return repo;
}

function cli(dir, repo, args, status = 0, runtime = python) {
  const result = run(runtime, ['-B', '-E', '-s', '-X', 'utf8', join(dir, 'scripts/analyze.py'), repo,
    '--engine', 'native', ...args], dir, status);
  if ([1, 2].includes(status)) {
    assert.equal(result.stdout, '');
    return result.stderr;
  }
  return JSON.parse(result.stdout);
}

function reconstruct(fn) {
  const {cfg, view} = fn;
  assert.equal(view.entry, cfg.entry);
  assert.equal(view.nodes.length + view.collapsed, cfg.nodes.length);
  const used = new Set();
  const visible = new Set(view.nodes.map(n => n.id));
  for (const projected of view.edges) {
    assert.ok(visible.has(projected.from) && visible.has(projected.to));
    let source = projected.from;
    for (const index of projected.evidence) {
      const original = cfg.edges[index];
      assert.equal(original.from, source);
      source = original.to;
      used.add(index);
    }
    assert.equal(source, projected.to);
  }
  assert.equal(used.size, cfg.edges.length);
  assert.ok(cfg.nodes.filter(n => !visible.has(n.id)).every(n => n.kind === 'case'));
}

check('three pinned fixture checkouts pass their suites while the second loses the customer response', t => {
  const dir = workspace(t), repo = clone(dir);
  // The only repository code executed by this test is this checked-in, hash-pinned
  // fixture. The analysis tool itself must never load a target or invoke its tests.
  const observe = `
import io, json, sys, unittest
from pathlib import Path
sys.path.insert(0, str(Path.cwd()))
import counter, test_tickets
suite = unittest.defaultTestLoader.loadTestsFromModule(test_tickets)
result = unittest.TextTestRunner(stream=io.StringIO()).run(suite)
show = dict(capacity=1, tickets=[], queue=[], allow_queue=True)
assert counter.purchase(show, "小林") == "出票成功"
reply = counter.purchase(show, "小杨")
print(json.dumps([result.testsRun, result.wasSuccessful(), reply, show["queue"], show.get("notice")]))
`;
  const evidence = ticketPins.map(pin => {
    git(repo, 'checkout', '--quiet', '--detach', pin);
    assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), pin);
    assert.equal(git(repo, 'status', '--porcelain'), '');
    return JSON.parse(run(python, ['-I', '-S', '-B', '-X', 'utf8', '-c', observe], repo).stdout);
  });
  assert.deepEqual(evidence, [
    [2, true, '本场已售罄', [], null],
    [3, true, null, ['小杨'], '小杨 正在候补'],
    [3, true, '小杨 正在候补', ['小杨'], null]
  ]);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

check('CLI gates four introduced findings, traces the untouched consumer and verifies the repair', t => {
  const dir = workspace(t), repo = clone(dir);
  const before = join(dir, 'base'), side = join(dir, 'side'), fix = join(dir, 'fix');
  const initial = cli(dir, repo, ['--head', 'HEAD~2', '--policy', policy, '--out', before, '--fail-on', 'all']);
  assert.equal(initial.findings, 0);
  assert.equal(initial.pin, ticketPins[0]);
  // A dirty checkout and project-local Python file must not affect committed analysis.
  writeFileSync(join(repo, 'counter.py'), 'raise SystemExit("do not import me")\n');
  const bad = ['--base', 'HEAD~2', '--head', 'HEAD~1', '--policy', policy, '--labels', brokenLabels,
    '--include', '*.py', '--exclude', 'omitted/*'];
  const summary = cli(dir, repo, [...bad, '--out', side, '--fail-on', 'new'], 4);
  assert.deepEqual([summary.pin, summary.proven, summary.findings, summary.pr.introduced, summary.diagnostics],
    [ticketPins[1], 4, 4, 4, 0]);
  assert.ok(cli(dir, repo, [...bad, '--verify', side, '--fail-on', 'all'], 4).verified);
  const data = analysis(side), manifest = json(join(side, 'manifest.json'));
  assert.deepEqual([data.mode, data.pr.base, data.pr.head], ['git', ticketPins[0], ticketPins[1]]);
  assert.equal(manifest.base, ticketPins[0]);
  assert.equal(manifest.beforeSnapshot, analysis(before).snapshot);
  assert.deepEqual(manifest.inputs, data.sources);
  assert.equal(data.snapshot, hash(JSON.stringify(data.sources)));
  for (const [file, digest] of Object.entries(data.sources)) {
    assert.equal(digest, hash(git(repo, 'show', ticketPins[1] + ':' + file)));
  }
  for (const [artifact, digest] of Object.entries(manifest.artifacts)) {
    assert.equal(hash(readFileSync(join(side, artifact))), digest);
  }
  assert.ok(manifest.tools['facts_python.py'] && manifest.inputHashes.labels && manifest.inputHashes.policy);
  assert.deepEqual(data.findings.map(f => f.kind).sort(),
    ['dependency-cycle', 'layer-violation', 'layer-violation', 'unhandled-outcome']);
  const cycle = data.findings.find(f => f.kind === 'dependency-cycle');
  const chain = [cycle, ...cycle.related];
  for (const [i, step] of chain.entries()) {
    assert.equal(fn(data, step.target).file, chain[(i + 1) % chain.length].file);
    assert.ok(fn(data, step.function).calls.some(c => c.line === step.line && c.target === step.target));
  }
  const purchase = 'counter.py::purchase';
  const missing = data.findings.find(f => f.kind === 'unhandled-outcome');
  assert.deepEqual([missing.function, missing.line, missing.callLine, missing.value, missing.related],
    [purchase, 8, 7, 'WAITING', [{file: 'booking.py', line: 9}]]);
  assert.equal(data.pr.direct.some(row => row.id === purchase), false);
  assert.equal(data.pr.candidates.find(row => row.id === purchase).findingLine, 8);
  assert.equal(data.entries.find(e => e.id === purchase).title, '购票');
  assert.deepEqual(data.entries.find(e => e.id === purchase).paths['ledger.py'].map(e => e.target),
    ['booking.py::place', 'ledger.py::remaining']);
  assert.match(data.excerpts['booking.py'][9], /WAITING/);
  assert.equal(fn(data, purchase).view.collapsed, 2);
  reconstruct(fn(data, purchase));

  const repaired = ['--base', 'HEAD~1', '--policy', policy, '--labels', fixedLabels];
  const result = cli(dir, repo, [...repaired, '--out', fix, '--fail-on', 'all']);
  assert.deepEqual([result.pin, result.findings, result.pr.introduced, result.pr.resolved, result.pr.uncertain],
    [ticketPins[2], 0, 0, 4, 0]);
  assert.ok(cli(dir, repo, [...repaired, '--verify', fix, '--fail-on', 'new']).verified);
  const after = analysis(fix);
  assert.equal(after.pr.findings.resolved.find(f => f.kind === 'unhandled-outcome').handling.line, 12);
  assert.ok(after.pr.direct.find(f => f.id === purchase).assertions.some(a => a.changed && a.line === 20));
  assert.equal(fn(after, purchase).view.collapsed, 3);
  reconstruct(fn(after, purchase));
  assert.match(cli(dir, repo, ['--head', 'HEAD', '--labels', brokenLabels, '--out', join(dir, 'stale')], 1),
    /Stale translation/);
});

check('a static defect already present at the base blocks all, never new, and policy is opt-in', t => {
  const dir = workspace(t), repo = clone(dir), out = join(dir, 'same');
  const args = ['--base', 'HEAD~1', '--head', 'HEAD~1', '--facts-only'];
  const summary = cli(dir, repo, [...args, '--out', out, '--fail-on', 'new']);
  assert.deepEqual([summary.findings, summary.proven, summary.pr.introduced], [2, 1, 0]);
  assert.ok(cli(dir, repo, [...args, '--verify', out, '--fail-on', 'all'], 4).verified);
  const data = analysis(out);
  assert.equal(data.architecture.ruleCount, 0);
  assert.equal(data.findings.find(f => f.kind === 'dependency-cycle').confidence, 'structural');
  assert.ok(!data.findings.some(f => f.kind === 'layer-violation'));
  assert.ok(!existsSync(join(out, 'index.html')));
  const invalid = json(policy);
  invalid.layers[0].include.push('ledger.py');
  const file = join(dir, 'invalid.json');
  save(file, invalid);
  assert.match(cli(dir, repo, ['--head', 'HEAD', '--policy', file, '--out', join(dir, 'no')], 1),
    /Overlapping layer rules/);
  assert.match(cli(dir, repo, ['--head', 'HEAD', '--fail-on', 'new', '--out', join(dir, 'no')], 2),
    /requires --base/);
});

check('a model with no baseline comparison is never presented as a newly introduced defect', t => {
  const dir = workspace(t), repo = clone(dir), out = join(dir, 'model');
  const file = join(dir, 'single-seat.json');
  save(file, {
    schema: 'invaria-model/1', id: 'DirectIssue', title: '绕过上层余票检查直接调用台账',
    sources: {'ledger.py': hash(git(repo, 'show', 'HEAD:ledger.py'))},
    assumptions: ['只检查台账。设容量为一，两次追加均不经过订票业务的检查。'],
    initial: {tickets: 0}, bounds: {tickets: [0, 1, 2]},
    invariant: {id: 'OneSeat', title: '最多出票一次', check: ['<=', '$tickets', 1]},
    actions: [{id: 'Append', title: '记录出票', file: 'ledger.py', line: 9,
      match: 'show["tickets"].append(guest)', when: ['<', '$tickets', 2], set: {tickets: ['+', '$tickets', 1]}}]
  });
  const args = ['--base', 'HEAD', '--head', 'HEAD', '--model', file];
  const summary = cli(dir, repo, [...args, '--out', out, '--fail-on', 'new']);
  assert.equal(summary.models.DirectIssue, 'counterexample');
  assert.equal(summary.pr.introduced, 0);
  assert.ok(cli(dir, repo, [...args, '--verify', out, '--fail-on', 'all'], 4).verified);
  const data = analysis(out);
  assert.deepEqual(data.pr.findings.introduced, []);
  assert.deepEqual(data.findings.map(f => [f.function, f.confidence]), [['ledger.py::confirm', 'model']]);
  assert.equal(data.inputHashes['model:DirectIssue'], data.models[0].modelSha256);
  assert.equal(data.models[0].trace.length, 2);
  assert.deepEqual(data.models[0].functions, ['ledger.py::confirm']);
  const focused = join(dir, 'focused-model');
  cli(dir, repo, [...args, '--focus-pr', '--out', focused, '--fail-on', 'new']);
  assert.deepEqual(analysis(focused).functions.map(f => f.id), ['ledger.py::confirm']);
});

check('labels bind source and direct dependencies, never rewrite facts, and every shipped artifact is verified', t => {
  const dir = workspace(t), repo = join(dir, 'work'), out = join(dir, 'atlas'), reviewed = join(dir, 'reviewed');
  mkdirSync(repo);
  const caller = 'entry.py::process', dependency = join(repo, 'dispatch.py');
  writeFileSync(join(repo, 'entry.py'), `import dispatch
def process(record):
    result = dispatch.decide(record)
    match result:
        case "NEW": return "add"
        case "EXISTS": return "update"
`);
  writeFileSync(dependency, 'def decide(record):\n    return "NEW" if not record else "EXISTS"\n');
  const generated = cli(dir, repo, ['--out', out]);
  const raw = analysis(out);
  assert.equal(generated.pin, raw.snapshot);
  const source = json(join(out, 'labels.template.json'));
  const label = {schema: source.schema, functions: {[caller]: {
    ...source.functions[caller], title: '接收档案 </script><script>unexpected()</script>'
  }}, steps: {[caller]: {'5.case': '初次提交'}}};
  const file = join(dir, 'reviewed.json');
  save(file, label);
  const args = ['--labels', file];
  cli(dir, repo, [...args, '--out', reviewed]);
  const marked = analysis(reviewed);
  const shown = fn(marked, caller), original = fn(raw, caller);
  assert.equal(marked.pin, raw.pin);
  for (const key of ['calls', 'branches', 'returns']) assert.deepEqual(shown[key], original[key]);
  assert.deepEqual(shown.cfg.edges, original.cfg.edges);
  assert.deepEqual(shown.cfg.nodes.map(({caption, ...node}) => node), original.cfg.nodes);
  assert.equal(shown.cfg.nodes.find(n => n.kind === 'case').caption, '初次提交');
  assert.equal(shown.view, undefined, 'a translated case must stay visible');
  assert.ok(!read(join(reviewed, 'index.html')).includes('</script><script>unexpected()'));
  assert.ok(cli(dir, repo, [...args, '--verify', reviewed]).verified);
  for (const artifact of ['analysis.json', 'labels.template.json', 'index.html', 'manifest.json']) {
    const path = join(reviewed, artifact), bytes = readFileSync(path);
    writeFileSync(path, bytes.subarray(0, bytes.length - 1));
    assert.match(cli(dir, repo, [...args, '--verify', reviewed], 1), /Stale or modified output/);
    writeFileSync(path, bytes);
  }
  assert.match(cli(dir, repo, [...args, '--out', reviewed], 1), /Output exists/);
  assert.ok(cli(dir, repo, [...args, '--verify', reviewed]).verified);
  const different = structuredClone(label);
  different.functions[caller].title = '另一项业务';
  save(file, different);
  assert.match(cli(dir, repo, [...args, '--verify', reviewed], 1), /inputHashes \[labels\]/);
  different.functions[caller].calls = [];
  save(file, different);
  assert.match(cli(dir, repo, [...args, '--out', join(dir, 'invalid')], 1), /Invalid display fields/);
  save(file, {...label, steps: {[caller]: {'99.return': '无关步骤'}}});
  assert.match(cli(dir, repo, [...args, '--out', join(dir, 'invalid')], 1), /Stale or ambiguous step/);
  writeFileSync(file, '{"schema":"invaria-labels/1","functions":{},"functions":{}}');
  assert.match(cli(dir, repo, [...args, '--verify', reviewed], 1), /Duplicate JSON field/);
  save(file, label);
  writeFileSync(dependency, read(dependency) + '# changed\n');
  assert.match(cli(dir, repo, [...args, '--verify', reviewed], 1), /Stale translation: entry.py::process/);
  assert.match(cli(dir, repo, ['--verify', out], 1), /inputs \[dispatch.py\]/);
});

check('workspace reads only selected files and never runs a module, hook or linked source', t => {
  const dir = workspace(t), repo = join(dir, 'local'), out = join(dir, 'partial'), outside = join(dir, 'outside');
  mkdirSync(repo);
  mkdirSync(outside);
  const marker = join(dir, 'executed');
  const trap = 'from pathlib import Path\nPath(' + JSON.stringify(marker) + ').touch()\n';
  writeFileSync(join(repo, 'active.py'), trap + 'def entry(): return "workspace"\n');
  writeFileSync(join(repo, 'broken.py'), 'def invalid(:\n    pass');
  writeFileSync(join(outside, 'linked.py'), trap + 'def imported(): pass\n');
  for (const name of ['vendor', 'build', 'node_modules', '.venv', 'output']) {
    mkdirSync(join(repo, name));
    writeFileSync(join(repo, name, 'ignored.py'), trap + 'def imported(): pass\n');
  }
  symlinkSync(outside, join(repo, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
  if (process.platform !== 'win32') symlinkSync(join(outside, 'linked.py'), join(repo, 'external.py'));
  const args = ['--include', '*.py', '--exclude', 'broken.py'];
  const summary = cli(dir, repo, [...args, '--out', out, '--strict'], 3);
  assert.deepEqual([summary.files, summary.functions, summary.diagnostics], [1, 1, 0]);
  const data = analysis(out);
  assert.equal(data.mode, 'workspace');
  assert.equal(data.scope.linksSkipped, process.platform === 'win32' ? 1 : 2);
  assert.deepEqual(Object.keys(data.sources), ['active.py']);
  assert.equal(data.sources['active.py'], hash(readFileSync(join(repo, 'active.py'))));
  assert.equal(data.functions[0].returns[0].value, 'workspace');
  writeFileSync(join(repo, 'vendor/ignored.py'), 'def changed(): return 2\n');
  assert.ok(cli(dir, repo, [...args, '--verify', out]).verified);
  const wide = cli(dir, repo, ['--strict', '--out', join(dir, 'wide')], 3);
  assert.equal(wide.diagnostics, 1);
  assert.equal(existsSync(marker), false);
});

check('pocket library test fixtures do not obscure the three production entry points', t => {
  const dir = workspace(t), repo = clone(dir, 'pocket-library'), out = join(dir, 'library-atlas');
  const result = cli(dir, repo, ['--head', 'HEAD', '--out', out, '--strict']);
  assert.equal(result.pin, '09f17b1c797bf67c61ca1bfde7a254a1d40fa4cf');
  const data = analysis(out);
  assert.deepEqual(data.entries.map(row => row.id).sort(), ['desk.py::borrow', 'desk.py::give_back', 'desk.py::mine']);
  assert.ok(data.functions.filter(f => f.file === 'test_library.py').every(f => f.test && !f.isEntry));
  assert.equal(fn(data, 'test_library.py::LibraryTest.test_last_copy.<locals>.compete').testBasis, 'test-file');
  assert.ok(!data.modules.some(m => m.file.includes('test_')));
  assert.deepEqual(data.findings, []);
  const borrow = fn(data, 'desk.py::borrow');
  assert.equal(borrow.returns.length, 5);
  assert.match(borrow.calls.find(c => c.target === 'waitlist.py::join').condition, /not \(shelf.take/);
  assert.ok(borrow.cfg.edges.some(e => e.kind === 'except' && e.confidence === 'candidate'));
});

test('Java declaration candidates cannot create architecture edges or claim dispatch certainty',
  {skip: javaPython ? false : javaPythonReason}, t => {
  const dir = workspace(t), out = join(dir, 'java'), file = join(dir, 'java-policy.json');
  save(file, {schema: 'invaria-policy/1', forbidCycles: true, layers: [
    {id: 'front', include: ['Checkout.java'], allows: []},
    {id: 'stock', include: ['Stock.java'], allows: []}
  ]});
  const result = cli(dir, join(root, 'examples/stock-java'),
    ['--out', out, '--policy', file, '--facts-only', '--strict'], 3, javaPython);
  assert.equal(result.engines[0].name, 'java-declarations');
  assert.ok(result.diagnostics >= 3);
  const data = analysis(out), caller = data.functions.find(f => f.symbol === 'Checkout.submit');
  const reserve = caller.calls.find(c => c.name === 'reserve');
  assert.equal(reserve.target, null);
  assert.equal(reserve.candidates.length, 1);
  assert.equal(fn(data, reserve.candidates[0]).symbol, 'Stock.reserve');
  assert.deepEqual(data.findings, []);
  assert.deepEqual(data.entries.find(e => e.id === caller.id).modules, ['Checkout.java']);
});

check('large fan-out retains the first 300 reachable functions, serializes canonically and rejects unbound facts', t => {
  const dir = workspace(t);
  const script = `
from analyze import payload
from source_snapshot import canonical
from collect_facts import validate
from architecture import reach

def operation(index):
    name = f"package/{index}.py"
    return dict(id=name + "::run", symbol="run", file=name, line=1, end=2, params=[], public=True,
                calls=[], returns=[], branches=[])
functions = [operation(i) for i in range(350)]
functions[0]["calls"] = [dict(target=f["id"], line=2, candidates=[]) for f in functions[1:]]
graph = {f["id"]:f for f in functions}
paths, seen, capped = reach(functions[0]["id"], graph)
assert capped and len(seen) == len(paths) == 300
assert paths["package/299.py"][0]["target"] == functions[299]["id"]
rows = {f["file"]: 10 for f in functions}
data = dict(functions=functions, findings=[], sources=rows,
            excerpts={f["file"]:{1:"中文🙂", 4:"", 11:"end"} for f in functions})
assert canonical(data) == payload(data)
validate(data, rows)
for defect in ({"node":"ghost"}, {"line":3}, {"target":"missing"}, {"candidates":[functions[2]["id"]]}):
    call = functions[0]["calls"][0]
    original = call.copy()
    call.update(defect)
    try:
        validate(data, rows)
        raise AssertionError("invalid call accepted")
    except ValueError:
        pass
    call.clear()
    call.update(original)
handler = functions[0]
handler["declarations"] = [dict(file=handler["file"], kind="http", framework="express", method="GET",
                               path="/example", line=1, confidence="declaration")]
action = dict(file=handler["file"], line=2, end=2, framework="express", kind="send",
              text="res.sendStatus(201)", method="sendStatus", status=201)
handler["responses"] = [action]
validate(data, rows)
for defect in ({"status": True}, {"status": 999}, {"file": functions[1]["file"]},
               {"statusLine": 3}, {"framework": "fastapi"}, {"kind": "raise"}, {"node": "missing"}):
    handler["responses"] = [dict(action, **defect)]
    try:
        validate(data, rows)
        raise AssertionError("unbound HTTP action accepted")
    except ValueError:
        pass
`;
  run(python, ['-B', '-E', '-s', '-X', 'utf8', '-c', script], join(dir, 'scripts'));
});

check('PR focus preserves all source pins, reviewed evidence, hidden target IDs and the full CI decision', t => {
  const dir = workspace(t), repo = clone(dir, 'pocket-library');
  const all = join(dir, 'full'), limited = join(dir, 'focus');
  const args = ['--base', 'HEAD^', '--head', 'HEAD'];
  const fullResult = cli(dir, repo, [...args, '--out', all]);
  const result = cli(dir, repo, [...args, '--focus-pr', '--out', limited]);
  const full = analysis(all), focused = analysis(limited);
  assert.equal(result.focusPr.functions, fullResult.functions);
  assert.equal(result.functions, result.focusPr.keptFunctions);
  assert.ok(result.functions > 0 && result.functions < fullResult.functions);
  assert.ok(result.focusPr.outsideCalls > 0);
  assert.deepEqual(focused.scope.focusPr, result.focusPr);
  for (const key of ['pin', 'snapshot', 'sources', 'beforeSources', 'pr', 'architecture']) {
    assert.deepEqual(focused[key], full[key]);
  }
  for (const row of focused.pr.direct) {
    if (row.after) assert.ok(fn(focused, row.after.id));
    for (const item of [...row.upstream, ...row.downstream, ...row.assertions]) {
      if (item.side === 'after') assert.ok(fn(focused, item.id));
    }
  }
  const outside = focused.functions.flatMap(f => f.calls.filter(c => c.outside));
  assert.equal(outside.length, result.focusPr.outsideCalls);
  for (const call of outside) {
    assert.ok(!fn(focused, call.target));
    const target = fn(full, call.target);
    assert.deepEqual([call.targetFile, call.targetLine, call.targetSymbol], [target.file, target.line, target.symbol]);
    assert.ok(focused.excerpts[target.file][target.line]);
  }
  const names = json(join(all, 'labels.template.json'));
  const subset = json(join(limited, 'labels.template.json'));
  for (const [key, item] of Object.entries(subset.functions)) assert.deepEqual(item, names.functions[key]);
  assert.ok(cli(dir, repo, [...args, '--focus-pr', '--verify', limited]).verified);
  assert.match(cli(dir, repo, [...args, '--verify', limited], 1), /Stale or modified output/);
  assert.match(cli(dir, repo, ['--focus-pr', '--out', join(dir, 'invalid')], 2), /requires --base/);

  const tickets = clone(dir);
  const old = ['--base', 'HEAD~1', '--head', 'HEAD~1', '--focus-pr', '--policy', policy];
  const path = join(dir, 'no-change');
  const noChange = cli(dir, tickets, [...old, '--out', path, '--fail-on', 'new']);
  assert.deepEqual([noChange.focusPr.functions, noChange.functions, noChange.focusPr.proven, noChange.findings],
    [12, 0, 4, 0]);
  assert.ok(cli(dir, tickets, [...old, '--verify', path, '--fail-on', 'all'], 4).verified);
});

check('registered handlers take precedence, while inferred roots, raw bindings and selected entries stay inspectable', t => {
  const dir = workspace(t), repo = join(dir, 'service'), out = join(dir, 'http');
  mkdirSync(join(repo, 'tests'), {recursive: true});
  writeFileSync(join(repo, 'views.py'), `from domain import rates
def test_connection(): return rates()
def sample(): return rates()
def command(): return test_connection()
`);
  writeFileSync(join(repo, 'domain.py'), 'def rates(): return 2\n');
  writeFileSync(join(repo, 'router.py'), 'from fastapi import APIRouter\nr = APIRouter(prefix="/local")\n');
  const registration = join(repo, 'registration.py');
  writeFileSync(registration, `from router import r
from views import test_connection
r.add_api_route(
    "/status",
    test_connection,
    methods=["GET", "POST"],
)
`);
  writeFileSync(join(repo, 'tests/test_setup.py'), `from router import r
from views import sample
r.add_api_route("/fixture", sample)
`);
  cli(dir, repo, ['--out', out]);
  const data = analysis(out);
  const declared = 'views.py::test_connection', selected = 'views.py::command';
  assert.equal(fn(data, declared).test, false);
  assert.equal(fn(data, 'views.py::sample').declarations[0].testOnly, true);
  assert.deepEqual(data.entrySummary, {mode: 'declared', declarations: 2, declaredFunctions: 1,
    inferredRoots: 2, primary: 1, total: 3});
  assert.deepEqual(data.entries.filter(e => e.primary).map(e => e.id), [declared]);
  assert.deepEqual(data.entries[0].modules, ['views.py', 'domain.py']);
  assert.deepEqual(data.entries[0].declarations.map(d => [d.method, d.path, d.prefix]),
    [['GET', '/status', '/local'], ['POST', '/status', '/local']]);
  assert.match(data.excerpts['registration.py'][4], /status/);
  assert.match(data.excerpts['router.py'][2], /APIRouter/);
  const custom = join(dir, 'manual');
  cli(dir, repo, ['--entry', selected, '--out', custom]);
  assert.equal(analysis(custom).entrySummary.mode, 'selected');
  assert.deepEqual(analysis(custom).entries.map(e => e.id), [selected]);
  assert.equal(fn(analysis(custom), declared).declarations.length, 2);
  const labels = json(join(out, 'labels.template.json')), file = join(dir, 'labels.json');
  save(file, {schema: labels.schema, functions: {[declared]: labels.functions[declared]}});
  writeFileSync(registration, read(registration).replace('/status', '/changed'));
  assert.match(cli(dir, repo, ['--labels', file, '--verify', out], 1), /Stale translation: views.py::test_connection/);
});

check('PR entry paths keep shortest resolved calls, both revisions, changed identity and all source evidence', t => {
  const dir = workspace(t), repo = join(dir, 'freight');
  mkdirSync(repo);
  git(repo, 'init', '-q');
  const put = (name, source) => writeFileSync(join(repo, name), source);
  const commit = name => {
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', name);
  };
  const http = `from fastapi import FastAPI
from stage import dispatch
from renamed import identifier
app = FastAPI()

@app.get('/quote')
def quote(v):
    if v:
        return dispatch(v)

@app.get('/id')
def lookup():
    return identifier()

@app.get('/dynamic')
def dynamic(adapter):
    return adapter.score()

def console(v):
    return dispatch(v)
`;
  put('web.py', http + `
@app.get('/retired')
def retired():
    from optional import old, lost
    return old() + lost()
`);
  put('stage.py', `from sites import send
def dispatch(v):
    if v < 0: return indirect(v)
    return direct(v)
def indirect(v):
    return direct(v)
def direct(v):
    return send(v)
`);
  put('sites.py', `from stage import dispatch
from rates import fee
def send(v):
    if v == 0: return dispatch(1)
    return fee(v)
`);
  put('rates.py', 'def fee(v): return v * 2\n');
  put('renamed.py', 'def identifier(): return "current"\n');
  put('optional.py', 'def old(): return 9\ndef lost(): return 10\n');
  put('devices.py', 'class Device:\n    def score(self): return 1\n');
  put('unrelated.py', 'def orphan(): return 1\n');
  commit('baseline');
  put('rates.py', 'def fee(v): return v * 4\n');
  put('web.py', http.replace('from renamed', 'from moved'));
  git(repo, 'mv', 'renamed.py', 'moved.py');
  put('optional.py', 'def lost(): return 20\n');
  put('devices.py', 'class Device:\n    def score(self): return 2\n');
  put('unrelated.py', 'def orphan(): return 2\n');
  commit('change');
  const args = ['--base', 'HEAD^'];
  const all = join(dir, 'all'), focus = join(dir, 'focus'), manual = join(dir, 'manual');
  cli(dir, repo, [...args, '--out', all]);
  cli(dir, repo, [...args, '--focus-pr', '--out', focus]);
  const full = analysis(all), data = analysis(focus);
  assert.deepEqual(data.pr, full.pr);
  const change = id => data.pr.direct.find(d => d.id === id);
  const fee = change('rates.py::fee');
  assert.deepEqual(fee.entryPaths.map(p => [p.side, p.entry, p.basis]), [
    ['after', 'web.py::quote', 'declared'], ['before', 'web.py::quote', 'declared']
  ]);
  for (const path of fee.entryPaths) {
    const excerpts = path.side === 'after' ? data.excerpts : data.beforeExcerpts;
    assert.equal(path.declarations[0].path, '/quote');
    assert.deepEqual(path.hops.map(h => h.target), ['stage.py::dispatch', 'stage.py::direct',
      'sites.py::send', 'rates.py::fee']);
    assert.equal(path.hops[0].condition, 'v');
    assert.match(excerpts[path.file][path.declarations[0].line], /quote/);
    let cursor = path.entry;
    for (const hop of path.hops) {
      assert.equal(hop.function, cursor);
      assert.ok(excerpts[hop.file][hop.line]);
      assert.ok(fn(data, hop.function).calls.some(c => c.line === hop.line && c.target === hop.target && !c.outside));
      cursor = hop.target;
    }
  }
  for (const id of ['optional.py::old', 'optional.py::lost', 'web.py::retired']) {
    assert.deepEqual(change(id).entryPaths.map(p => [p.side, p.entry]), [['before', 'web.py::retired']]);
  }
  assert.deepEqual(change('web.py::retired').entryPaths[0].hops, []);
  const moved = change('moved.py::identifier');
  assert.equal(moved.status, 'moved');
  assert.deepEqual(moved.entryPaths.map(p => [p.side, p.hops[0].target]), [
    ['after', 'moved.py::identifier'], ['before', 'renamed.py::identifier']
  ]);
  assert.ok(fn(full, 'web.py::dynamic').calls[0].candidates.includes('devices.py::Device.score'));
  assert.equal(change('devices.py::Device.score').entryPaths, undefined);
  assert.equal(change('unrelated.py::orphan').entryPaths, undefined);
  const selected = 'web.py::console';
  cli(dir, repo, [...args, '--entry', selected, '--focus-pr', '--out', manual]);
  const paths = analysis(manual).pr.direct.find(d => d.id === fee.id).entryPaths;
  assert.deepEqual(paths.filter(p => p.basis === 'selected').map(p => p.entry), [selected, selected]);
  const many = join(dir, 'many');
  const extra = [selected, 'stage.py::dispatch', 'stage.py::direct', 'sites.py::send'];
  cli(dir, repo, [...args, ...extra.flatMap(id => ['--entry', id]), '--out', many]);
  const bounded = analysis(many).pr.direct.find(d => d.id === fee.id);
  assert.deepEqual(bounded.entryPaths.map(path => path.hops.length), [1, 2, 3, 1, 2, 3]);
  assert.deepEqual(bounded.entryPathsOmitted, {before: 2, after: 2});
  assert.ok(cli(dir, repo, [...args, '--focus-pr', '--verify', focus]).verified);
});

check('Python import roots are explicit, snapshot-local, reproducible and conservative about module collisions', t => {
  const dir = workspace(t), repo = join(dir, 'warehouse');
  const put = (path, source) => {
    const parts = path.split('/');
    mkdirSync(join(repo, ...parts.slice(0, -1)), {recursive: true});
    writeFileSync(join(repo, path), source);
  };
  const commit = name => {
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', name);
  };
  const start = 'tools/tasks/start.py::start';
  const args = ['--entry', start, '--base', 'HEAD^', '--focus-pr'];
  const jobs = 'tools/tasks', provider = jobs + '/allocation.py';
  put(jobs + '/start.py', `from allocation import plan
from rates import local
from json import loads

def start(request):
    return plan(local(loads(request)))
`);
  put(provider, `from inventory import available
def plan(size):
    return available(size)
`);
  put(jobs + '/rates.py', 'def local(data): return data.size\n');
  put(jobs + '/json.py', 'def loads(data): return data\n');
  put('src/inventory.py', 'def available(n): return n > 0\n');
  put('other/rates.py', 'def remote(data): return data\n');
  put('unrelated/allocation.py', 'def plan(size): return None\n');
  git(repo, 'init', '-q');
  commit('first');
  put('src/inventory.py', 'def available(n): return n >= 5\n');
  commit('changed');
  const scoped = join(dir, 'roots'), plain = join(dir, 'plain');
  cli(dir, repo, [...args, '--out', plain]);
  const without = analysis(plain);
  assert.deepEqual(without.entries[0].modules, [jobs + '/start.py']);
  assert.equal(without.pr.direct[0].entryPaths, undefined);
  const roots = ['--python-root', jobs + '/', '--python-root', 'other', '--python-root', jobs];
  cli(dir, repo, [...args, ...roots, '--out', scoped]);
  const data = analysis(scoped);
  assert.deepEqual(data.scope.pythonRoots, ['other', jobs]);
  assert.deepEqual(data.entries[0].modules, [jobs + '/start.py', provider, 'src/inventory.py']);
  const calls = fn(data, start).calls;
  assert.equal(calls.find(c => c.name === 'plan').target, provider + '::plan');
  for (const [name, file] of [['local', 'rates.py'], ['loads', 'json.py']]) {
    const call = calls.find(c => c.name === name);
    assert.equal(call.target, null);
    assert.equal(call.resolution, 'ambiguous');
    assert.deepEqual(call.candidates, [jobs + '/' + file + '::' + name]);
  }
  assert.deepEqual(data.pr.direct[0].entryPaths.map(p => [p.side, p.basis, p.hops.map(h => h.target)]),
    ['after', 'before'].map(side => [side, 'selected', [provider + '::plan', 'src/inventory.py::available']]));
  assert.ok(cli(dir, repo, [...args, '--python-root', 'other/', '--python-root', jobs, '--verify', scoped]).verified);
  assert.match(cli(dir, repo, [...args, '--verify', scoped], 1), /Stale or modified output/);
  for (const invalid of ['..', '../outside', '/absolute', 'C:\\outside', 'missing']) {
    assert.match(cli(dir, repo, ['--python-root', invalid, '--out', join(dir, 'bad')], 1), /python-root/);
  }
  assert.match(cli(dir, repo, [...roots, '--engine', 'universal', '--out', join(dir, 'bad')], 1),
    /requires the native Python adapter/);
});

check('same-version PR focus keeps every explicitly supplied observation and its ordered trace evidence', t => {
  const dir = workspace(t), repo = clone(dir, 'pocket-library'), out = join(dir, 'receipts-only');
  const library = join(root, 'examples/pocket-library');
  const args = ['--base', 'HEAD', '--head', 'HEAD', '--focus-pr', '--observations',
    join(library, 'project.json'), join(library, 'receipts.json')];
  const summary = cli(dir, repo, [...args, '--out', out, '--strict']);
  assert.equal(summary.pr.direct, 0);
  assert.deepEqual([summary.focusPr.functions, summary.functions], [27, 4]);
  const data = analysis(out);
  assert.deepEqual(data.functions.map(f => [f.id, f.observations.length]), [
    ['desk.py::borrow', 8], ['desk.py::give_back', 4], ['desk.py::mine', 2], ['waitlist.py::promote', 3]
  ]);
  const runs = data.functions.flatMap(f => f.observations);
  assert.equal(runs.length, 17);
  const trace = runs.flatMap(run => run.trace);
  assert.equal(trace.length, 70);
  for (const step of trace) assert.ok(data.excerpts[step.file][step.line].trim());
  assert.deepEqual(data.pr.findings.introduced, []);
  assert.ok(cli(dir, repo, [...args, '--verify', out]).verified);
});

check('HTTP exception and tuple actions keep old and new anchors through focus, translation and verification', t => {
  const dir = workspace(t), repo = join(dir, 'reservations');
  mkdirSync(join(repo, 'tests'), {recursive: true});
  git(repo, 'init', '-q');
  const put = (name, src) => writeFileSync(join(repo, name), src);
  put('router.py', `from fastapi import FastAPI
from flask import Flask
from views import api_view, page
api = FastAPI()
site = Flask(__name__)
api.add_api_route("/item", api_view)
site.add_url_rule("/item", view_func=page)
`);
  put('tests/test_views.py', `from router import api
from views import helper
api.add_api_route("/spec", helper)
`);
  for (const status of [404, 410]) {
    put('views.py', `from fastapi import (
    HTTPException as Missing,
)

def api_view(item):
    if not item:
        raise Missing(
            status_code=${status},
            detail="item unavailable",
        )
    return item

def page(item):
    if not item:
        return (
            "item unavailable",
            ${status},
            {"Cache-Control":"no-store"},
        )
    return item

def helper():
    raise Missing(499)
`);
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', 'status-' + status);
  }
  const args = ['--base', 'HEAD^', '--head', 'HEAD'];
  const before = join(dir, 'old'), after = join(dir, 'new'), focused = join(dir, 'focused');
  cli(dir, repo, ['--head', 'HEAD^', '--out', before]);
  cli(dir, repo, [...args, '--out', after]);
  const all = analysis(after), template = json(join(after, 'labels.template.json'));
  assert.equal(fn(all, 'views.py::helper').responses, undefined, 'test registrations must not promote business helpers');
  const pinned = 'views.py::api_view';
  assert.notEqual(template.functions[pinned].hash, json(join(before, 'labels.template.json')).functions[pinned].hash);
  assert.match(cli(dir, repo, [...args, '--labels', join(before, 'labels.template.json'), '--verify', after], 1),
    /Stale translation/);
  const labels = join(dir, 'good.json');
  template.functions[pinned].title = '读取条目';
  save(labels, template);
  const options = [...args, '--focus-pr', '--labels', labels];
  cli(dir, repo, [...options, '--out', focused]);
  const data = analysis(focused);
  assert.deepEqual(data.pr, all.pr);
  assert.equal(data.pr.direct.length, 2);
  for (const f of data.pr.direct) {
    const [old] = f.responses.removed, [newer] = f.responses.added;
    assert.deepEqual([old.status, newer.status], [404, 410]);
    assert.deepEqual(fn(all, f.id).responses, fn(data, f.id).responses);
    assert.deepEqual(fn(data, f.id).responses, [newer]);
    for (const [row, excerpts] of [[old, data.beforeExcerpts], [newer, data.excerpts]]) {
      assert.ok(excerpts[row.file][row.statusLine].includes(String(row.status)));
      assert.equal(row.condition, 'not item');
      assert.deepEqual(row.kind === 'raise' ? [row.method, row.binding] : [row.method],
        f.id === pinned ? ['HTTPException', 'fastapi.HTTPException'] : ['tuple']);
      if (row.bindingSite) {
        const site = row.bindingSite;
        assert.match(excerpts[site.file][site.line + 1], /HTTPException as Missing/);
      }
      for (let line = row.line; line <= row.end; line++) assert.ok(excerpts[row.file][line]);
    }
  }
  assert.ok(cli(dir, repo, [...options, '--verify', focused]).verified);
  template.functions[pinned].responses = [{kind:'return', status:200}];
  save(labels, template);
  assert.match(cli(dir, repo, [...options, '--verify', focused], 1), /Invalid display fields/);
});

check('8 MiB boundary uses canonical UTF-8 bytes, leaves galleries intact and never reparses the report', t => {
  const dir = workspace(t);
  const script = String.raw`
from pathlib import Path
from unittest.mock import patch
import json
import analyze, atlas_segments

assert analyze.SEGMENT_BYTES == 8 * 1024**2
template = analyze.TEMPLATE.read_text("utf8").encode()
def exact(size):
    doc = dict(schema="invaria-analysis/1", functions=[], entries=[], modules=[], sources={},
               snapshot="f"*64, title="中文 🙂 </script>")
    doc["title"] += "x" * (size - len(analyze.payload(doc)))
    assert len(analyze.payload(doc)) == size
    return doc

def unchanged(doc):
    raw = analyze.payload(doc)
    assert analyze.render(doc) == template.replace(b"/*PROJECT_DATA*/", raw.replace(b"<", b"\\u003c"))

small = exact(analyze.SEGMENT_BYTES - 1)
large = exact(analyze.SEGMENT_BYTES)
gallery = dict(large, schema="invaria-gallery/1", projects=[dict(id="one")])
with patch.object(atlas_segments, "render", side_effect=AssertionError("unexpected segmentation")):
    unchanged(small)
    unchanged(gallery)
    small_files = analyze.bundle(small, {}, {}, False)
    assert len(small_files["analysis.json"]) == analyze.SEGMENT_BYTES
    assert small_files["index.html"] == analyze.render(small)
    facts = analyze.bundle(large, {}, {}, True)
    assert "index.html" not in facts
    assert "atlas_segments.py" not in json.loads(facts["manifest.json"])["tools"]
original = analyze.payload(large)
with patch.object(json, "loads", side_effect=AssertionError("duplicate JSON parse")):
    files = analyze.bundle(large, {}, {}, False)
    assert files["index.html"] == analyze.render(large)
assert analyze.payload(large) == original
assert facts["analysis.json"] == files["analysis.json"] == original + b"\n"
assert atlas_segments.restore(files["index.html"]) == large
assert "中文".encode() not in files["index.html"] or "中文".encode() in template
`;
  run(python, ['-B', '-E', '-s', '-X', 'utf8', '-c', script], join(dir, 'scripts'));
});

check('large CLI reports restore exactly and verify the loader, segmenter and independent facts-only output', t => {
  const dir = workspace(t), repo = join(dir, 'catalog'), out = join(dir, 'report'), facts = join(dir, 'facts');
  mkdirSync(repo);
  const literal = 'x'.repeat(80 * 1024);
  const source = Array.from({length: 54}, (_, i) =>
    `def lookup_${i}():\n    return "条目 ${i} </script><script>do_not_execute()</script> ${literal}"\n`).join('\n');
  writeFileSync(join(repo, 'catalog.py'), source);
  assert.equal(cli(dir, repo, ['--out', out]).functions, 54);
  const manifest = json(join(out, 'manifest.json'));
  const bytes = readFileSync(join(out, 'analysis.json'));
  assert.ok(bytes.length > 8 * 1024 ** 2);
  assert.equal(manifest.artifacts['analysis.json'], hash(bytes));
  assert.ok(!read(join(out, 'index.html')).includes('do_not_execute'));
  assert.ok(cli(dir, repo, ['--verify', out]).verified);
  const script = `
import json, sys
from pathlib import Path
from atlas_segments import restore
directory = Path(sys.argv[1])
full = json.loads((directory / 'analysis.json').read_bytes())
decoded = restore((directory / 'index.html').read_bytes())
assert decoded == full
assert decoded['excerpts']['catalog.py']['2'].strip().startswith('return "条目 0 ')
`;
  run(python, ['-B', '-E', '-s', '-X', 'utf8', '-c', script, out], join(dir, 'scripts'));
  cli(dir, repo, ['--facts-only', '--out', facts]);
  assert.ok(readFileSync(join(facts, 'analysis.json')).length > 8 * 1024 ** 2);
  assert.ok(!existsSync(join(facts, 'index.html')));
  for (const [section, name] of [['templates', 'atlas-segments.js'], ['scripts', 'atlas_segments.py']]) {
    const path = join(dir, section, name), original = read(path);
    assert.equal(manifest.tools[name], hash(original.replaceAll('\r\n', '\n')));
    assert.equal(json(join(facts, 'manifest.json')).tools[name], undefined);
    writeFileSync(path, original + '\n');
    const drift = cli(dir, repo, ['--verify', out], 1);
    assert.match(drift, /Stale or modified output/);
    assert.ok(drift.includes(name), drift);
    assert.ok(cli(dir, repo, ['--facts-only', '--verify', facts]).verified);
    writeFileSync(path, original);
  }
});
