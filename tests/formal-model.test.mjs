import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scripts = join(root, 'skills/invaria-flow/scripts');
const example = join(root, 'examples/rough-model');
const model = name => join(example, name + '.json');
const read = path => readFileSync(path, 'utf8');
const sha = value => createHash('sha256').update(value).digest('hex');
const check = (name, fn) => test(name, {skip: !python && '需要 Python 3.12'}, fn);

function workspace(t) {
  const folder = mkdtempSync(join(tmpdir(), 'invaria-formal-test-'));
  t.after(() => rmSync(folder, {recursive:true, force:true, maxRetries:3}));
  return folder;
}
function run(command, args, status, cwd = root) {
  const child = spawnSync(command, args, {encoding:'utf8', cwd, timeout:30000, windowsHide:true});
  if (child.error) throw child.error;
  assert.equal(child.status, status, child.stderr || child.stdout);
  return child;
}
function cli(path, status, args = [], repo = example) {
  const child = run(python, ['-B','-X','utf8',join(scripts,'formal.py'),path,'--repo',repo,...args], status);
  if (status === 2) {
    assert.equal(child.stdout, '');
    assert.doesNotMatch(child.stderr, /Traceback/);
    return child.stderr;
  }
  return JSON.parse(child.stdout);
}
function observed(fixture) {
  return run(python, ['-I','-B',join(example,'tests/observe.py'),fixture], 0).stdout;
}

check('Safety search finds the shortest source-bound interleaving and keeps the promise fixed in the repair', t => {
  const out = join(workspace(t), 'report');
  const broken = cli(model('broken'), 12, ['--out',out]);
  assert.deepEqual([broken.checker,broken.status,broken.distinct,broken.exhaustive],
    ['invaria-bfs','counterexample',11,false]);
  assert.deepEqual(broken.trace.map(s=>s.action), ['ACheck','BCheck','AConfirm','BConfirm']);
  assert.deepEqual(broken.trace.map(s=>s.line), [5,5,8,8]);
  assert.deepEqual(broken.trace.map(s=>s.after.confirmed), [0,0,1,2]);
  let state = broken.initial;
  for (const step of broken.trace) {
    assert.deepEqual(step.before, state);
    assert.equal(step.match, read(join(example,step.file)).split('\n')[step.line-1].trim());
    state = step.after;
  }
  assert.equal(broken.sources['broken.py'], sha(readFileSync(join(example,'broken.py'))));
  assert.match(broken.spec.tla, /Act_BConfirm ==/);
  assert.match(broken.spec.cfg, /INVARIANT TypeOK\nINVARIANT Safe_OneSeat\nCHECK_DEADLOCK FALSE/);
  assert.equal(read(join(out,'Rough.tla')), broken.spec.tla);
  assert.equal(read(join(out,'Rough.cfg')), broken.spec.cfg);
  assert.deepEqual(JSON.parse(read(join(out,'result.json'))), broken);
  cli(model('broken'), 2, ['--out',out]);
  assert.deepEqual(cli(model('broken'), 12), broken);
  const fixed = cli(model('fixed'), 0);
  assert.deepEqual(fixed.invariant, broken.invariant);
  assert.deepEqual(fixed.bounds, broken.bounds);
  assert.deepEqual([fixed.status,fixed.distinct,fixed.generated,fixed.exhaustive,fixed.trace,fixed.unvisited],
    ['pass',10,13,true,[],[]]);
  assert.notEqual(fixed.modelSha256, broken.modelSha256);
  assert.notEqual(fixed.specSha256, broken.specSha256);
});

check('Two isolated asyncio fixture executions yield the recorded overbooking and one rejection', () => {
  const broken = cli(model('broken'), 12);
  const readEvents = name => observed(name).trim().split('\n').map(line=>JSON.parse(line));
  const bad = readEvents('broken'), good = readEvents('fixed');
  assert.deepEqual(bad.slice(1).map(e=>e.action), broken.trace.map(s=>'Act_'+s.action));
  assert.deepEqual(bad.slice(1).map(e=>e.state), broken.trace.map(s=>
    Object.fromEntries(Object.entries(s.after).map(([key,v])=>['v_'+key,v]))));
  assert.deepEqual(bad.slice(-2).map(e=>e.outcome), ['CONFIRMED','CONFIRMED']);
  assert.deepEqual(bad.at(-1).customers, ['A','B']);
  assert.deepEqual(good.slice(-2).map(e=>e.outcome), ['CONFIRMED','FULL']);
  assert.deepEqual(good.at(-1).customers, ['A']);
});

check('Incomplete searches, an invalid initial promise and domain overflow never become a pass or a business bug', t => {
  const file = join(workspace(t), 'model.json');
  const capped = cli(model('fixed'), 3, ['--max-states','2']);
  assert.deepEqual([capped.status,capped.exhaustive,capped.distinct,capped.trace], ['inconclusive',false,2,[]]);
  for (const [edit,reason] of [
    [m=>m.bounds.confirmed.pop(), /超出模型边界/],
    [m=>m.initial.confirmed=2, /初态已违反/],
    [m=>m.actions.forEach(a=>a.when=false), /无法到达/],
  ]) {
    const m = JSON.parse(read(model('broken')));
    edit(m);
    writeFileSync(file, JSON.stringify(m));
    const r = cli(file, 3);
    assert.match(r.reason, reason);
    assert.deepEqual([r.status,r.exhaustive,r.trace], ['inconclusive',false,[]]);
  }
});

check('An unrelated text source can model cycles, boolean guards and simultaneous old-state writes without execution', t => {
  const dir = workspace(t), file = join(dir,'candidate.json'), source = 'raise RuntimeError("never execute me")\n';
  writeFileSync(join(dir,'module.py'), source);
  const m = {
    schema:'invaria-model/1', id:'Swap', title:'Atomic swap', sources:{'module.py':sha(source)},
    assumptions:['Two positions, one event.'], initial:{left:-1,right:1,turn:true},
    bounds:{left:[-1,1],right:[-1,1],turn:[true,false]},
    actions:[{id:'Swap',title:'Swap',file:'module.py',line:1,match:source.trim(),
      when:['or','$turn',['not','$turn']],set:{left:'$right',right:'$left',turn:['not','$turn']}}],
    invariant:{id:'Distinct',title:'Values differ',check:['!=','$left','$right']},
  };
  writeFileSync(file, JSON.stringify(m));
  const report = cli(file, 0, [], dir);
  assert.deepEqual([report.distinct,report.generated], [2,3]);
  assert.match(report.spec.tla, /v_left' = v_right/);
  m.invariant.check = ['<', '$left', '$right'];
  writeFileSync(file, JSON.stringify(m));
  assert.deepEqual(cli(file, 12, [], dir).trace[0].after, {left:1,right:-1,turn:false});
});

check('Malformed models, stale source evidence and untrusted checker bytes fail closed', t => {
  const dir = workspace(t), file = join(dir,'model.json');
  for (const [edit,pattern] of [
    [m=>m.actions[0].line=6, /源码不符/],
    [m=>m.sources['broken.py']='0'.repeat(64), /SHA256/],
    [m=>m.actions[0].when=['=', '$typo', 0], /未声明/],
    [m=>m.actions[0].when=['=', '$confirmed',false], /类型不匹配/],
    [m=>m.actions[0].set.A='x"\n====', /ASCII/],
    [m=>m.actions[0].set.A=['eval','x',0], /未知运算符/],
    [m=>m.invariant.check=['=', 'v_bad','v_bad'], /引用状态/],
    [m=>m.actions[0].id=m.actions[1].id, /重名/],
    [m=>m.actions[0].whenExtra=false, /仅允许字段/],
    [m=>{m.sources={'../broken.py':m.sources['broken.py']}; m.actions.forEach(a=>a.file='../broken.py');}, /非法/],
  ]) {
    const m = JSON.parse(read(model('broken')));
    edit(m);
    writeFileSync(file, JSON.stringify(m));
    assert.match(cli(file, 2), pattern);
  }
  writeFileSync(file, '{"x":1,"x":2}');
  assert.match(cli(file, 2), /重名字段/);
  const fake = join(dir, 'everystate'), marker = join(dir, 'called');
  writeFileSync(fake, '#!/bin/sh\ntouch "' + marker + '"\n');
  chmodSync(fake, 0o700);
  assert.match(cli(model('fixed'), 2, ['--everystate',fake]), /SHA256/);
  assert.equal(existsSync(marker),false);
});

check('Offline verification rejects a modified trace, specification, provenance or source scope', () => {
  const script = [
    'import copy, sys',
    'from pathlib import Path',
    'sys.path.insert(0,sys.argv[1])',
    'from formal import load_model, check_model, verify_model',
    'root=Path(sys.argv[2])',
    'model=load_model(root/"broken.json")',
    'r=check_model(root,model,allowed_paths={"broken.py"})',
    'assert verify_model(root,model,r)',
    'def invalid(report, allowed=None):',
    '    try: verify_model(root,model,report,allowed_paths=allowed)',
    '    except ValueError: return',
    '    raise AssertionError("Should reject inconsistent evidence")',
    'invalid(r, {"fixed.py"})',
    'for edit in (lambda x:x["trace"][-1]["after"].update(confirmed=1),',
    '             lambda x:x["spec"].update(cfg=""), lambda x:x.update(status="pass"),',
    '             lambda x:x.update(checkerVersion="??"), lambda x:x.update(assumptions=[]),',
    '             lambda x:x.update(modelSha256="0"*64)):',
    '    p=copy.deepcopy(r)',
    '    edit(p)',
    '    invalid(p)',
  ].join('\n');
  run(python, ['-I','-B','-c',script,scripts,example], 0);
});

if (process.env.INVARIA_TEST_EVERYSTATE) {
  check('Pinned everystate cross-checks both TLA+ specs, replays both logs and rejects a cross-version log', t => {
    const binary = resolve(process.env.INVARIA_TEST_EVERYSTATE);
    const dir = workspace(t);
    for (const [name, status] of [['broken',12],['fixed',0]]) {
      const out = join(dir,name);
      const r = cli(model(name), status, ['--everystate',binary,'--out',out]);
      assert.deepEqual([r.checker,r.checkerVersion,r.crossCheck,r.external.exit], ['everystate','0.4.12','invaria-bfs',status]);
      assert.equal(r.checkerSha256, sha(readFileSync(binary)));
      writeFileSync(join(out,'observed.jsonl'), observed(name));
      const replay = JSON.parse(run(binary, ['conform','-json','-trace','observed.jsonl','Rough.tla'], status, out).stdout);
      assert.equal(replay.matched, 5);
      assert.equal(replay.status, status ? 'invariant' : 'conforms');
      const offline = [
        'import sys, json',
        'from pathlib import Path',
        'sys.path.insert(0,sys.argv[1])',
        'from formal import load_model, verify_model',
        'r=json.loads(Path(sys.argv[4]).read_text("utf-8"))',
        'assert verify_model(Path(sys.argv[2]),load_model(sys.argv[3]),r)',
      ].join('\n');
      run(python, ['-I','-B','-c',offline,scripts,example,model(name),join(out,'result.json')], 0);
    }
    const mismatch = JSON.parse(run(binary, ['conform','-json','-trace',join(dir,'broken/observed.jsonl'),'Rough.tla'],
      20, join(dir,'fixed')).stdout);
    assert.deepEqual([mismatch.status,mismatch.line,mismatch.enabled[0].action], ['mismatch',5,'Act_BRecheckFull']);
  });
}

function draft(repo, target, scenario, output, status = 0) {
  const args = ['-B','-X','utf8',join(scripts,'formal_extract.py'),target,'--repo',repo];
  if (scenario) args.push('--scenario',scenario);
  if (output) args.push('--out',output);
  const child = run(python,args,status);
  if (status) {
    assert.equal(child.stdout, '');
    assert.doesNotMatch(child.stderr, /Traceback/);
    return child.stderr;
  }
  return JSON.parse(output ? read(output) : child.stdout);
}

const altList = [
  'import asyncio as scheduler',
  'async def join_queue(entries: list[str], item: str) -> bool:',
  '    if len(entries) >= 1:',
  '        return False',
  '    await scheduler.sleep(0.01)',
  '    entries.append(item)',
  '    return True',
].join('\n');
const dictionary = [
  'from asyncio import sleep as pause',
  'async def claim(owners: dict[str, str], room: str, attendee: str) -> str:',
  '    if room in owners:',
  '        return "TAKEN"',
  '    await pause(0)',
  '    owners[room] = attendee',
  '    return "ASSIGNED"',
].join('\n');

check('Structural extraction binds admission and recheck steps across unrelated identifiers and shared keys', t => {
  const dir = workspace(t);
  const optional = process.env.INVARIA_TEST_EVERYSTATE ? ['--everystate',resolve(process.env.INVARIA_TEST_EVERYSTATE)] : [];
  const checks = [];
  for (const version of ['broken','fixed']) {
    const candidate = join(dir,version+'.json');
    const input = draft(example,version+'.py::reserve','first-append',candidate);
    assert.match(input.title,/候选模型/);
    assert.match(input.assumptions.join(' '),/待确认的业务假设/);
    assert.deepEqual(input,draft(example,version+'.py::reserve','first-append'));
    checks.push(cli(candidate,version === 'broken' ? 12 : 0,optional));
  }
  assert.deepEqual(checks[0].invariant,checks[1].invariant);
  assert.deepEqual(checks[0].trace.map(s=>s.line),[5,5,8,8]);
  assert.equal(checks[1].exhaustive,true);
  for (const [scenario,source,fn,write,recheck] of [
    ['first-append',altList,'join_queue','entries.append(item)','if entries:\n        return False'],
    ['same-key',dictionary,'claim','owners[room] = attendee','if room in owners:\n        return "TAKEN"'],
  ]) {
    const file = join(dir,'service.py');
    const candidate = join(dir,scenario+'.json');
    writeFileSync(file,source);
    const data = draft(dir,'service.py::'+fn,scenario,candidate);
    assert.equal(data.sources['service.py'],sha(source));
    const bad = cli(candidate,12,optional,dir);
    assert.deepEqual(bad.trace.map(s=>s.after.writes), [0,0,1,2]);
    assert.equal(bad.trace.at(-1).match,write);
    const fixedPath = join(dir,scenario+'-fixed.json');
    writeFileSync(file,source.replace(write,recheck+'\n    '+write));
    assert.match(cli(candidate,2,[],dir),/SHA256/);
    const newData = draft(dir,'service.py::'+fn,scenario,fixedPath);
    assert.equal(newData.id,data.id);
    assert.deepEqual(newData.invariant,data.invariant);
    assert.deepEqual(newData.bounds,data.bounds);
    assert.deepEqual(newData.assumptions,data.assumptions);
    assert.equal(cli(fixedPath,0,optional,dir).exhaustive,true);
  }
});

check('Extraction refuses unchosen assumptions, unknown effects, key drift, aliases and hidden operations', t => {
  const dir = workspace(t), file = join(dir,'service.py'), target = 'service.py::claim', out = join(dir,'candidate.json');
  writeFileSync(file,dictionary);
  assert.match(draft(dir,target,null,out,2),/--scenario/);
  assert.match(draft(dir,target,'first-append',out,1),/列表追加/);
  assert.match(draft(dir,'../service.py::claim','same-key',out,1),/相对文件名/);
  const bad = [
    dictionary.replace('from asyncio','from remote_client'),
    dictionary.replace('await pause(0)','await unknown(0)'),
    dictionary.replace('pause(0)','pause(notify())'),
    dictionary.replace('pause(0)','pause(0, result=notify())'),
    dictionary.replace('attendee: str','pause: str'),
    dictionary.replace('owners[room]','owners[attendee]'),
    dictionary.replace('room in owners','room in old_owners'),
    dictionary.replace('room: str','room: tuple'),
    dictionary.replace(' = attendee',' = lookup(attendee)'),
    dictionary.replace('return "ASSIGNED"','return notify()'),
    dictionary.replace('return "ASSIGNED"','return "TAKEN"'),
    dictionary.replace('async def','@transaction\nasync def'),
    dictionary.replace('    owners[room]', '    audit()\n    owners[room]'),
    dictionary.replace('    owners[room]', '    if attendee in owners:\n        return "TAKEN"\n    owners[room]'),
    dictionary.replace('    owners[room]', '    async with some_lock():\n        owners[room]'),
    dictionary.replace('async def','pause = custom_sleep\nasync def'),
  ];
  for (const source of bad) {
    writeFileSync(file,source);
    assert.match(draft(dir,target,'same-key',out,1), /未生成候选模型/);
    assert.equal(existsSync(out),false);
  }
});
