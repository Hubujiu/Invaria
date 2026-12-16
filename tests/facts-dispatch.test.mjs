import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const web = process.env.INVARIA_TYPESCRIPT || [root, join(root, 'skills/invaria-flow')]
  .some(dir => existsSync(join(dir, 'node_modules/typescript/lib/typescript.js')));
const universal = process.env.INVARIA_UNIVERSAL_PYTHON || [
  join(root, 'output/universal/venv/bin/python'),
  join(root, 'output/universal/venv/Scripts/python.exe'),
  python,
].filter(Boolean).find(p => spawnSync(p, ['-I', '-B', '-c', 'import tree_sitter'],
  {cwd: root, timeout: 5000, windowsHide: true}).status === 0);

function analyze(runtime, mode, files) {
  const script = `
from pathlib import Path
import json, sys, tempfile
sys.path.insert(0, 'skills/invaria-flow/scripts')
from source_snapshot import snapshot
from collect_facts import collect
with tempfile.TemporaryDirectory() as tmp:
    d = Path(tmp) / 'code'
    d.mkdir()
    for name, source in json.load(sys.stdin).items():
        (d / name).write_text(source, encoding='utf8')
    print(json.dumps(collect(snapshot(d, Path(tmp) / 'source'), sys.argv[1])))
`;
  return JSON.parse(execFileSync(runtime, ['-I', '-B', '-X', 'utf8', '-c', script, mode],
    {cwd:root, input:JSON.stringify(files), encoding:'utf8', timeout:30000}));
}

// Separate regression after the freight challenge. Cases share neither its labels nor inputs.
function expiry(ext) {
  const py = ext === 'py';
  const policy = py ? `def category(age):
    if age < 0: raise ValueError()
    if age < 5: return "FRESH"
    if age < 30: return "REVIEW"
    return "EXPIRED"
` : `export function category(age) {
  if (age < 0) throw new RangeError()
  if (age < 5) return 'FRESH'
  if (age < 30) return 'REVIEW'
  return 'EXPIRED'
}
`;
  const body = py ? ['from policy import category as assess'] : ["import {category as assess} from './policy.js'"];
  const define = (name, statements) => body.push('', py ? 'def ' + name + '(age, key):' :
    'export function ' + name + '(age, key) {', ...statements.map(s => '    ' + s), ...(py ? [] : ['}']));
  const decl = py ? '' : 'const ';
  const labels = '{"FRESH":"issue","REVIEW":"check"}';
  const lookup = 'return labels[status]';
  const run = (name, {input='age', table=labels, steps=[], result=lookup}={}) =>
    define(name, [decl + 'labels = ' + table, decl + 'status = assess(' + input + ')', ...steps, result]);
  run('open');
  run('fixedMiss', {input:'30'});
  run('atLimit', {input:'5'});
  run('invalid', {input:'-1'});
  run('complete', {table:'{"FRESH":"issue","REVIEW":"check","EXPIRED":"stop"}'});
  run('patched', {steps:['labels["EXPIRED"] = "halt"']});
  run('merged', {steps:[py ? 'labels.update({"EXPIRED":"halt"})' : 'Object.assign(labels, {"EXPIRED":"halt"})']});
  run('unknownKey', {steps:['labels[key] = "hold"']});
  run('refresh', {steps:[py ? 'labels.update(key)' : 'Object.assign(labels, key)']});
  run('alias', {steps:[decl + 'other = labels'], result:'return other[status]'});
  run('spread', {table:py ? '{"FRESH":"issue","REVIEW":"check",**key}' :
    '{"FRESH":"issue","REVIEW":"check",...key}'});
  run('guard', {steps:[py ? 'if status == "EXPIRED": return "stop"' :
    'if (status === "EXPIRED") return "stop"']});
  run('defaulted', {result:py ? 'return labels.get(status, "manual")' : 'return labels[status] ?? "manual"'});
  run('fallback', {result:py ? 'return labels.get(status) or "manual"' : 'return labels[status] || "manual"'});
  define('inline', ['return (' + labels + ')[assess(age)]']);
  define('reassigned', [decl + 'labels = ' + labels, (py ? '' : 'let ') + 'status = assess(age)',
    'status = "FRESH"', lookup]);
  define('external', [decl + 'status = assess(age)', 'return key[status]']);
  if (py) {
    run('caught', {result:'try:\n        return labels[status]\n    except KeyError:\n        return "manual"'});
    run('implicit', {result:'return labels.get(status)'});
    run('notDefault', {result:'return labels[status] or "manual"'});
  } else {
    define('inherited', ['return ({"FRESH":"issue"})[builtin(age)]']);
    body.push('function builtin(age) {return age ? "FRESH" : "constructor"}');
  }
  return {['policy.' + ext]: policy, ['renew.' + ext]: body.join('\n') + '\n'};
}

for (const ext of ['py', 'ts', 'js']) {
  for (const mode of ['native', 'universal']) {
    const runtime = mode === 'universal' ? universal : python;
    const skip = !runtime ? '需要 Python 3.12 和所选路线的解析器' :
      ext !== 'py' && mode === 'native' && !web ? '需要可选 TypeScript 编译器' : false;
    test(mode + ' ' + ext + ' checks literal dispatch tables and separates uncertain updates', {skip}, () => {
      const files = expiry(ext);
      const {functions, findings} = analyze(runtime, mode, files);
      const names = findings.map(f => f.function.split('::')[1]);
      const definite = ['open', 'fixedMiss', 'inline', ...(ext === 'py' ? ['notDefault'] : [])];
      const tentative = ['alias', 'unknownKey', 'refresh', 'spread', ...(ext === 'py' ? ['implicit'] : [])];
      assert.deepEqual(names.toSorted(), [...definite, ...tentative].sort());
      const lookup = name => functions.find(fn => fn.symbol === name).branches.find(b => b.kind === 'lookup');
      for (const name of ['defaulted', 'fallback']) assert.equal(lookup(name).default, true, name);
      for (const [index, f] of findings.entries()) {
        const name = names[index];
        assert.equal(f.dispatch, 'lookup');
        assert.equal(f.value, 'EXPIRED');
        assert.equal(f.target, 'policy.' + ext + '::category');
        assert.equal(f.confidence, mode === 'universal' || tentative.includes(name) ? 'candidate' : 'proven', name);
        assert.deepEqual(f.related, [{file:'policy.' + ext, line:5}]);
        assert.equal(f.file, 'renew.' + ext);
        const lines = files[f.file].split('\n');
        assert.match(lines[f.callLine - 1], /assess\(/);
        assert.match(lines[f.tableLine - 1], /"FRESH"/);
        assert.match(lines[f.line - 1], /return /);
        assert.equal(lookup(name).node, f.node);
        assert.equal(lookup(name).dynamic, tentative.includes(name) && name !== 'implicit');
        assert.ok(functions.find(fn => fn.id === f.function).cfg.nodes.some(n => n.id === f.node));
      }
    });
  }
}
