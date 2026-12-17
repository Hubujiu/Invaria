import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {devNull, tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'skills/invaria-flow/scripts/analyze.py');
const check = (name, fn) => test(name, {skip: !python && '需要 Python 3.12'}, fn);
const rules = {schema:'invaria-policy/1', forbidCycles:true, layers:[
  {id:'界面', include:['web/*'], allows:['业务']},
  {id:'业务', include:['middle/*'], allows:['数据']},
  {id:'数据', include:['db/*'], allows:[]},
]};

function files({ui='web', db='db', direct=false, bridge=false, extra=false}={}) {
  const origin = bridge ? 'via.helper import read_now' : direct ? db+'.records import read' : 'middle.queue import submit';
  const name = origin.split(' ').at(-1);
  const source = {
    [ui+'/screen.py']:'from '+origin+'\n'+(extra ? 'from auxlib.notes import note\n' : '')+
      '\ndef open_ticket(n):\n    return '+name+'(n)'+(extra ? ' + note(n)' : '')+'\n',
    'middle/queue.py':'from '+db+'.records import read\n\ndef submit(n):\n    return read(n)\n',
    [db+'/records.py']:'def read(n):\n    return n\n',
  };
  if (bridge) source['via/helper.py'] = 'from '+db+'.records import read\n\ndef read_now(n):\n    return read(n)\n';
  if (extra) source['auxlib/notes.py'] = 'def note(n):\n    return n\n';
  return source;
}

function workspace(t) {
  const work = mkdtempSync(join(tmpdir(), 'invaria-policy-'));
  t.after(() => rmSync(work, {recursive:true, force:true, maxRetries:3}));
  const repo = join(work, 'source');
  mkdirSync(repo);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, {GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:devNull,
    GIT_TERMINAL_PROMPT:'0', GIT_ALLOW_PROTOCOL:'file', GIT_ATTR_NOSYSTEM:'1'});
  const git = (args, input='') => execFileSync('git', ['-c','core.hooksPath='+join(work,'no-hooks'),
    '-c','core.autocrlf=false','-c','commit.gpgSign=false','-c','user.name=Sample',
    '-c','user.email=analysis@example.invalid', ...args],
    {input, env, cwd:repo, encoding:'utf8', timeout:20000, windowsHide:true}).trim();
  git(['init','-q','--template=']);
  // Make known revisions as Git objects without checking out or importing any application code.
  function commit(tree, base) {
    const paths = new Map();
    for (const [path, source] of Object.entries(tree)) {
      const parts = path.split('/'), file = parts.pop();
      let folder = paths;
      for (const part of parts) {
        if (!folder.has(part)) folder.set(part, new Map());
        folder = folder.get(part);
      }
      folder.set(file, git(['hash-object','-w','--stdin'], source));
    }
    const writeTree = folder => git(['mktree'], [...folder].map(([name, item]) =>
      (item instanceof Map ? '040000 tree '+writeTree(item) : '100644 blob '+item)+'\t'+name+'\n').join(''));
    const oid = git(['commit-tree',writeTree(paths), ...(base ? ['-p',base] : [])], 'fixture\n');
    git(['update-ref','HEAD',oid]);
    return oid;
  }
  let sequence = 0;
  function scan(head, {base, policy=rules, status=0, strict=true, focus=false, verify=false}={}) {
    const out = join(work, 'report-'+ ++sequence);
    const args = ['-B','-E','-s','-X','utf8',cli,repo,'--engine','native','--head',head,'--fail-on','all'];
    if (base) args.push('--base', base);
    if (focus) args.push('--focus-pr');
    if (strict) args.push('--strict');
    if (policy) {
      const path = typeof policy === 'string' ? policy : out+'.json';
      if (typeof policy !== 'string') writeFileSync(path, JSON.stringify(policy));
      args.push('--policy', path);
    }
    for (const direction of (verify ? ['--out', '--verify'] : ['--out'])) {
      const run = spawnSync(python, [...args, direction, out], {env, cwd:root,
        encoding:'utf8', timeout:30000, windowsHide:true});
      if (run.error) throw run.error;
      assert.equal(run.status, status, run.stderr || run.stdout);
      if (status === 1) return run.stderr;
      if (direction === '--verify') assert.equal(JSON.parse(run.stdout).verified, true);
    }
    const data = JSON.parse(readFileSync(join(out, 'analysis.json'), 'utf8'));
    const {summary} = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
    for (const [key, item] of [['coverage', data.architecture.coverage], ['beforeCoverage', data.beforeCoverage]])
      assert.deepEqual(summary[key], item && {...item, unchecked:item.unchecked.length});
    return data;
  }
  return {commit, scan};
}

check('layer rules are opt-in and only resolved cross-file business calls enter the denominator', t => {
  const {commit, scan} = workspace(t);
  const clean = commit(files());
  const bad = commit(files({direct:true}), clean);
  for (const policy of [null, {...rules,layers:[]}]) {
    const doc = scan(bad, {policy});
    assert.equal(doc.architecture.coverage, undefined);
    assert.deepEqual(doc.findings, []);
  }
  const overlap = structuredClone(rules);
  overlap.layers[1].include.push('db/*');
  assert.match(scan(clean, {policy:overlap,status:1}), /Overlapping layer rules.*db\/records\.py/);
  const full = {files:3, classifiedFiles:3, calls:2, checkedCalls:2, unchecked:[]};
  assert.deepEqual(scan(clean).architecture.coverage, full);
  const violation = scan(bad, {base:clean,status:4});
  assert.deepEqual(violation.architecture.coverage, full);
  assert.equal(violation.pr.findings.introduced[0].kind, 'layer-violation');
  const unrelated = scan(commit({...files(),
    'other/island.py':'def one(n): return n\ndef two(n): return one(n) + external(n)\n',
    'tests/test_api.py':'from db.records import read\n\ndef test_read(): assert read(1)\n'}, clean));
  assert.deepEqual(unrelated.architecture.coverage, {...full,files:4});
  assert.deepEqual(unrelated.architecture.unclassified, ['other/island.py']);
  assert.deepEqual(unrelated.findings, []);
});

check('moving either endpoint out of policy or inserting an unclassified bridge cannot clear a violation', t => {
  const {commit, scan} = workspace(t);
  const base = commit(files({direct:true}));
  for (const [variant, missing, checked, focus] of [
    [{ui:'newapi',direct:true}, ['source'], 1, false],
    [{db:'vault',direct:true}, ['target','target'], 0, false],
    [{bridge:true}, ['source','target'], 1, false],
    [{bridge:true}, ['source','target'], 1, true],
  ]) {
    const head = commit(files(variant), base);
    const report = scan(head, {base,focus,status:3,verify:focus});
    const {unchecked, checkedCalls, calls} = report.architecture.coverage;
    assert.equal(calls, checked + missing.length);
    assert.equal(checkedCalls, checked);
    assert.deepEqual(unchecked.flatMap(edge => edge.missing).sort(), missing);
    for (const edge of unchecked) {
      assert.equal(edge.line, 4);
      assert.match(edge.target, /::read(?:_now)?$/);
      assert.equal(edge.targetFile, edge.target.split('::')[0]);
      assert.equal(edge.targetLine, edge.targetFile === 'via/helper.py' ? 3 : 1);
    }
    assert.deepEqual(report.findings, []);
    assert.deepEqual(report.pr.findings.resolved, []);
    assert.equal(report.pr.findings.uncertain.length, 1);
    assert.match(report.pr.findings.uncertain[0].reason, /未归层/);
    assert.equal(report.pr.findings.uncertain[0].coverageGap.missing, variant.bridge ? 'bridge' : missing[0]);
    assert.ok(report.pr.gaps.some(s => s.includes('未归层')));
    if (focus) {
      const relaxed = scan(head, {base,strict:false});
      assert.deepEqual(relaxed.architecture, report.architecture);
      assert.deepEqual(relaxed.pr.findings, report.pr.findings);
    }
  }
});

check('an unrelated unchecked call cannot invalidate a genuine repair, including in a focused review', t => {
  const {commit, scan} = workspace(t);
  for (const extra of [false, true]) {
    const base = commit(files({direct:true, extra}));
    const head = commit(files({extra}), base);
    const result = scan(head, {base, status:extra ? 3 : 0, focus:true});
    assert.deepEqual(result.pr.findings.uncertain, []);
    assert.equal(result.pr.findings.resolved.length, 1);
    assert.equal(result.pr.findings.resolved[0].kind, 'layer-violation');
    assert.equal(result.architecture.coverage.unchecked.length, Number(extra));
  }
  const base = commit(files({extra:true}));
  const head = commit(files(), base);
  const result = scan(head, {base,status:3,focus:true});
  assert.deepEqual(result.architecture.coverage.unchecked, []);
  assert.equal(result.beforeCoverage.unchecked.length, 1);
  assert.deepEqual(result.pr.findings.resolved, []);
});

check('the reference policy permits an API through the application and blocks its direct domain shortcut', t => {
  const {commit, scan} = workspace(t);
  const policy = join(root, 'skills/invaria-flow/references/layered.policy.json');
  const project = target => ({
    'src/api/quotes.py': 'from fastapi import FastAPI\nfrom src.'+target+'.orders import quote\n' +
      'app = FastAPI()\n\n@app.get("/quote/{count}")\ndef show(count):\n    return quote(count)\n',
    'src/application/orders.py': 'from src.domain.orders import quote as price\n\ndef quote(n): return price(n)\n',
    'src/domain/orders.py': 'def quote(n): return n * 10\n',
  });
  const base = commit(project('application'));
  const permitted = scan(base, {policy});
  assert.equal(permitted.entrySummary.declarations, 1);
  assert.deepEqual(permitted.findings, []);
  assert.equal(permitted.architecture.coverage.checkedCalls, 2);
  const bypass = scan(commit(project('domain'), base), {base,policy,status:4,verify:true});
  assert.equal(bypass.architecture.coverage.checkedCalls, 2);
  assert.deepEqual(bypass.findings.map(f => [f.kind,f.file,f.line,f.value,f.target]), [
    ['layer-violation','src/api/quotes.py',7,'领域','src/domain/orders.py::quote'],
  ]);
  assert.equal(bypass.pr.findings.introduced.length, 1);
});

check('distinct call sites keep separate evidence even when neither endpoint belongs to a layer', t => {
  const {commit, scan} = workspace(t);
  const source = {'loose/frontend.py':'from loose.data import read\n\ndef list_items(x):\n    a = read(x)\n    return read(a)\n',
    'loose/data.py':'def read(x): return x\n'};
  const coverage = scan(commit(source), {status:3}).architecture.coverage;
  assert.equal(coverage.files, 2);
  assert.equal(coverage.classifiedFiles, 0);
  assert.equal(coverage.calls, 2);
  assert.equal(coverage.checkedCalls, 0);
  assert.deepEqual(coverage.unchecked.map(c => [c.line, c.missing]),
    [[4,['source','target']], [5,['source','target']]]);
});
