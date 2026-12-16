import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = process.env.INVARIA_UNIVERSAL_PYTHON || [
  join(root, 'output/universal/venv/bin/python'),
  join(root, 'output/universal/venv/Scripts/python.exe'),
  python,
].filter(Boolean).find(p => spawnSync(p, ['-I', '-B', '-c', 'import tree_sitter'],
  {cwd: root, timeout: 5000, windowsHide: true}).status === 0);
const optional = (title, run) => test(title, {
  skip: runtime ? false : '需要 requirements-universal.txt 中的可选语法解析器',
}, run);
const setup = `
from pathlib import Path
import json, sys, tempfile
sys.path.insert(0, 'skills/invaria-flow/scripts')
from facts_universal import analyze, EXTENSIONS
`;

function run(script, input = null, interpreter = runtime, flags = []) {
  const stdout = execFileSync(interpreter, ['-I', '-B', '-X', 'utf8', ...flags, '-c', setup + script],
    {cwd: root, input: JSON.stringify(input), encoding: 'utf8', timeout: 20000});
  return JSON.parse(stdout);
}

const fixture = name => run(`
from source_snapshot import snapshot
from collect_facts import collect
with tempfile.TemporaryDirectory() as tmp:
    src = snapshot(Path('examples', json.load(sys.stdin)), Path(tmp)/'source')
    result = collect(src, 'universal')
    print(json.dumps(result))
`, name);

const parse = files => run(`
from collect_facts import validate
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    files = json.load(sys.stdin)
    for filename, source in files.items():
        path = root/filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(source, encoding='utf8')
    result = analyze(root, list(files))
    validate(result, {path: text.split('\\n') for path, text in files.items()})
    print(json.dumps(result))
`, files);

const fn = (doc, name) => {
  const item = doc.functions.find(f => f.symbol === name || f.id === name);
  assert.ok(item, 'missing function ' + name);
  return item;
};

test('Tree-sitter dependencies are optional and never fetched by analysis',
  {skip: python ? false : '需要 Python 3.12'}, () => {
    const message = run(`
try:
    analyze(Path("examples/rough-polyglot"), ["kiosk.py"])
except RuntimeError as error:
    print(json.dumps(str(error)))
`, null, python, ['-S']);
    assert.match(message, /requirements-universal\.txt/);
  });

optional('seven grammars locate the same omission and preserve every source and repaired control', () => {
  const data = fixture('rough-polyglot');
  assert.equal(data.functions.length, 21);
  assert.equal(data.functions.filter(f => f.cfg).length, 21);
  assert.deepEqual(data.diagnostics, []);
  assert.deepEqual(data.findings.map(f => [f.file, f.callLine, f.line, f.related[0].line]), [
    ['Booth.cs', 8, 9, 5],
    ['Desk.java', 11, 12, 6],
    ['counter.js', 8, 10, 3],
    ['front.rs', 9, 10, 5],
    ['kiosk.py', 13, 14, 8],
    ['queue.go', 14, 15, 8],
    ['terminal.ts', 9, 10, 5],
  ]);
  for (const finding of data.findings) {
    assert.equal(finding.kind, 'unhandled-outcome');
    assert.equal(finding.confidence, 'candidate');
    assert.equal(finding.value, 'WAITING');
    const submit = fn(data, finding.function);
    assert.match(submit.symbol, /submit$/i);
    const state = fn(data, submit.calls.find(c => c.target).target);
    assert.equal(state.file, submit.file);
    assert.deepEqual(state.params, ['free']);
    assert.deepEqual(state.returns.map(r => r.value), ['CLOSED', 'WAITING', 'READY']);
    assert.match(state.returns[1].condition, /free/);
    assert.ok(submit.cfg.nodes.some(n => n.id === finding.node && n.line === finding.line));
  }
  assert.equal(fn(data, 'kiosk.py::submit').returns.at(-1).value, 'None');
  assert.equal(fn(data, 'counter.js::submit').returns.at(-1).value, 'undefined');
  assert.deepEqual(fn(data, 'front.rs::complete').branches[0].cases, ['READY', 'CLOSED']);
  assert.equal(fn(data, 'front.rs::complete').branches[0].default, true);
  assert.ok(data.engines.every(engine => engine.name === 'tree-sitter' && engine.versions['tree-sitter']));
});

optional('shared native fixtures keep alias evidence, ambiguity and ignored Go errors separate', () => {
  const py = fixture('rough-python'), web = fixture('rough-web'), go = fixture('rough-go');
  for (const [data, caller, target, line, value] of [
    [py, 'sort_parcel', 'policy.py::assess', 7, 'REVIEW'],
    [web, 'lend', 'src/rules.ts::decide', 6, 'WAITLIST'],
    [go, 'Issue', 'claim/policy.go::Outcome', 7, 'PAYMENT_DUE'],
  ]) {
    assert.equal(fn(data, caller).calls[0].target, target);
    assert.deepEqual(data.findings.filter(f => f.value !== 'error').map(f => [f.line, f.value]), [[line, value]]);
  }
  for (const [data, caller] of [[py, 'print_label'], [web, 'forward']]) {
    const call = fn(data, caller).calls.find(c => c.name === 'device.send');
    assert.ok(!call.target);
    assert.equal(call.candidates.length, 2);
    assert.ok(data.diagnostics.some(d => d.line === call.line && /device\.send/.test(d.message)));
  }
  assert.equal(fn(py, 'process').cfg, undefined);
  assert.deepEqual(fn(py, 'process').calls.filter(c => c.target).map(c => c.target),
    ['counter.py::sort_checked', 'devices.py::print_label']);
  assert.equal(web.functions.find(f => f.anonymous).assertions.length, 3);
  assert.equal(go.findings.find(f => f.value === 'error').function, 'desk/issue.go::Log');
  assert.equal(go.findings.length, 2);
});

optional('only pinned grammars read selected paths and path order cannot change the result', () => {
  const checks = run(`
from facts_universal import pinned_versions
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    target = root/'never'
    (root/'x.py').write_text("from pathlib import Path\\nPath("+repr(str(target))+").touch()\\ndef run(): return 'ok'\\n")
    (root/'skip.py').write_text("def broken(:")
    (root/'z.jsx').write_text("export const Badge = () => <span>ok</span>")
    (root/'y.tsx').write_text("export const View = (ok:boolean) => ok ? <b/> : null")
    files = ['x.py','y.tsx','z.jsx']
    a = analyze(root, files)
    b = analyze(root, [*reversed(files), files[0]])
    rejected = 0
    for path in [str((root/'x.py').absolute()), '../x.py']:
        try:
            analyze(root, [path])
        except ValueError:
            rejected += 1
    print(json.dumps([not target.exists(), rejected, a == b, not a["diagnostics"],
                      all(v == pinned_versions()[k] for k,v in a['versions'].items()),
                      [f["symbol"] for f in a["functions"]]]))
`);
  assert.deepEqual(checks, [true, 2, true, true, true, ['run', 'View', 'Badge']]);
});

optional('nested callbacks, short-circuit guards, comments and fake syntax cannot become outer returns', () => {
  const data = parse({'柜台/入口.ts': `
export function process(xs: any[], ok: boolean) {
  const note = "if (true) { fake(); return 'HIDDEN'; }"
  xs.map(item => { if (item.valid) return emit(item); return 'skip' })
  ok && save()
  return 'done'
}
`});
  const outer = fn(data, 'process'), nested = data.functions.find(f => f.anonymous);
  assert.deepEqual(outer.returns.map(r => r.value), ['done']);
  assert.deepEqual(outer.calls.map(c => c.name), ['xs.map', 'save']);
  assert.equal(outer.calls[1].condition, 'ok');
  assert.deepEqual(nested.returns.map(r => r.value), ['emit(item)', 'skip']);
  assert.equal(nested.calls[0].condition, 'item.valid');
  assert.equal(nested.public, false);
  assert.ok(data.diagnostics.some(d => /回调/.test(d.message)));
});

optional('overloads, shadowing, defaults, reassignments and async results are never promoted to gaps', () => {
  const data = parse({
    'Overloaded.java': `class Overloaded {
      String state(int x) {return x > 0 ? "READY" : "WAITING";}
      String state(String x) {return "CLOSED";}
      void show() {switch (state(1)) {case "READY": break;}}
    }`,
    'routes.js': `
      function state(ok) { return ok ? 'READY' : 'WAITING' }
      async function later(ok) { return ok ? 'READY' : 'WAITING' }
      function shadow(state) { const x = state(1); if(x === 'READY') return true }
      function reassigned() { let x = state(1); x = 'READY'; if(x === 'READY') return true }
      function hasDefault() { const x = state(1); if(x === 'READY') return true; else return false }
      function promise() { const x = later(1); if(x === 'READY') return true }
      function dynamic() { const x = state(1); switch (x) {case 'READY': case fromConfig(): return true} }
    `,
    'alias.go': 'package a\nimport q "outside.example/claim"\nfunc Run(){ switch q.Outcome(0) { case "READY": return } }',
    'claim/policy.go': 'package claim\nfunc Outcome(n int) string { if n > 0 { return "READY" }; return "WAITING" }',
    'go.mod': 'module inside.example/project\n',
  });
  assert.deepEqual(data.findings, []);
  assert.equal(fn(data, 'Overloaded.show').calls[0].candidates.length, 2);
  assert.ok(!fn(data, 'Overloaded.show').calls[0].target);
  assert.ok(!fn(data, 'shadow').calls[0].target);
  assert.ok(!fn(data, 'Run').calls[0].target);
});

optional('malformed input and exception handlers surface limits while valid siblings remain inspectable', () => {
  const data = parse({
    'partial.py': 'def good():\n    return "ok"\n\ndef broken(:\n    return "uncertain"\n',
    'checked.py': 'def work(x):\n    try:\n        assert x\n        return run(x)\n    except ValueError:\n        raise Rejected()\n',
    'loop.go': 'package q\nfunc Run(items []int) {for _, x := range items {if x < 0 {continue}; if x == 0 {break}; emit(x)}}',
    'cases.rs': 'fn verify() { assert_eq!(left, right); }',
  });
  assert.equal(fn(data, 'good').returns[0].value, 'ok');
  assert.ok(data.diagnostics.some(d => d.file === 'partial.py' && /语法/.test(d.message)));
  const work = fn(data, 'work');
  assert.deepEqual(work.returns.map(r => r.kind), ['return', 'raise']);
  assert.equal(work.cfg, undefined);
  assert.equal(work.assertions[0].line, 3);
  assert.equal(fn(data, 'verify').assertions.length, 1);
  const loop = fn(data, 'Run').cfg;
  assert.ok(loop.edges.some(e => e.kind === 'continue' && e.to === loop.entry));
  assert.ok(loop.edges.some(e => e.kind === 'break'));
  assert.deepEqual(data.findings, []);
});

optional('enhanced for receiver binds the inventory operation without attaching an entity monitor to checkout', () => {
  const data = fixture('stock-java');
  const submit = fn(data, 'Checkout.submit');
  assert.equal(submit.calls[0].target, 'Stock.java::Stock.reserve');
  assert.deepEqual(submit.returns.map(r => r.value),
    ['Result.INVALID_QUANTITY', 'Result.RESERVED', 'Result.INSUFFICIENT_STOCK']);
  assert.equal(submit.guards, undefined);
  assert.deepEqual(fn(data, 'Stock.reserve').returns.map(r => r.value), ['false', 'true']);
});

optional('literal call arguments restrict only their own dispatch and retain genuinely reachable omissions', () => {
  const data = parse({
    'source.py': `
def ticket(x):
    if 0 > x: return "CLOSED"
    if x == 0: return "WAITING"
    return "READY"

def open_desk():
    v = ticket(2)
    if v == "READY": return "yes"

def full_desk():
    v = ticket(0)
    if v == "READY": return "yes"

def rotating_desk(x):
    v = ticket(x)
    if v == "READY": return "yes"
`,
    'rules.ts': `
export function rule(code:string) {
  switch (code) {
    case 'A': return 'ONE'
    case 'B': return 'TWO'
    default: return 'OTHER'
  }
}`,
    'view.ts': `
import {rule} from './rules.js'
function underA() {const s = rule('A'); if (s === 'ONE') return 1}
function underB() {const s = rule('B'); if (s === 'ONE') return 1}
function underOther() {const s = rule('C'); if (s === 'ONE') return 1}
`,
  });
  assert.deepEqual(data.findings.map(f => [f.function, f.value]), [
    ['source.py::full_desk', 'WAITING'],
    ['source.py::rotating_desk', 'CLOSED'],
    ['source.py::rotating_desk', 'WAITING'],
    ['view.ts::underB', 'TWO'],
    ['view.ts::underOther', 'OTHER'],
  ]);
  assert.equal(fn(data, 'ticket').returns.length, 3);
});

optional('post updates, do-while, fixed conditions and deferred calls keep distinct control-flow boundaries', () => {
  const data = parse({
    'queue.js': `function drain(xs) {
      for (let i = 0; i < xs.length; i++) {
        if (!xs[i]) continue
        process(xs[i])
      }
      do { done() } while (active())
      if (false) return 'impossible'
      return 'ok'
    }`,
    'delayed.go': 'package q\nfunc Delayed(){defer cleanup(); work()}',
  });
  const {cfg, returns} = fn(data, 'drain');
  const id = text => cfg.nodes.find(n => n.text.includes(text)).id;
  assert.ok(cfg.edges.some(e => e.kind === 'continue' && e.to === id('i++')));
  assert.ok(cfg.edges.some(e => e.from === id('i++') && e.to === id('i < xs.length')));
  assert.ok(cfg.edges.some(e => e.from === id('done()') && e.to === id('active()')));
  assert.deepEqual(returns.map(r => r.value), ['ok']);
  assert.equal(fn(data, 'Delayed').cfg, undefined);
  assert.equal(fn(data, 'Delayed').calls[0].mode, 'defer');
});

optional('independent freight dispatch covers direct gaps, boundaries, throws and ambiguous receivers', () => {
  const data = parse({'dispatch.ts': `function route(channel: string, units: number) {
  if (units < 0) throw new RangeError('quantity')
  if (channel === 'external') return 'CUSTOMS'
  if (units > 12) return 'FREIGHT'
  return 'PARCEL'
}

export function desk(channel: string, units: number) {
  const lane = route(channel, units)
  switch (lane) {
    case 'CUSTOMS': return 'inspect'
    case 'PARCEL': return 'print'
  }
}

export function bulk() {
  const lane = route('local', 25)
  if (lane === 'PARCEL') return 'print'
}

export function boundary() {
  const lane = route('local', 12)
  if (lane === 'PARCEL') return 'print'
}

export function invalid() {
  const lane = route('local', -1)
  if (lane === 'PARCEL') return 'print'
}

export function recover(channel: string, units: number) {
  try {
    const lane = route(channel, units)
    if (lane === 'PARCEL') return 'print'
    return 'redirect'
  } catch (error) {
    return 'invalid quantity'
  }
}

export function byTable(channel: string, units: number) {
  const lane = route(channel, units)
  const labels: Record<string, string> = { CUSTOMS: 'inspect', PARCEL: 'print' }
  return labels[lane]
}

export class Dock { emit(x: string) { return x.trim() } }
export class Office { emit(x: string) { return x.toUpperCase() } }
export function notify(device: any, x: string) { return device.emit(x) }
`});
  const reported = data.findings.map(f => [f.function, f.value, f.callLine, f.line, f.related[0].line]);
  // The original blind run missed byTable. Retain it as a regression after the shared rule.
  assert.deepEqual(reported, [
    ['dispatch.ts::desk', 'FREIGHT', 9, 10, 4],
    ['dispatch.ts::bulk', 'FREIGHT', 17, 18, 4],
    ['dispatch.ts::byTable', 'FREIGHT', 42, 44, 4],
  ]);
  assert.equal(fn(data, 'recover').cfg, undefined);
  assert.equal(fn(data, 'route').returns[0].kind, 'raise');
  const call = fn(data, 'notify').calls[0];
  assert.ok(!call.target);
  assert.deepEqual(call.candidates, ['dispatch.ts::Dock.emit', 'dispatch.ts::Office.emit']);
});
