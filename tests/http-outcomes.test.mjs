import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const copies = process.env.INVARIA_HTTP_COPIES || join(root, 'output/holdouts');
const registry = JSON.parse(readFileSync(join(root,'model/interface-cases.json'), 'utf8')).repos;
const compiler = process.env.INVARIA_TYPESCRIPT || [root, join(root, 'skills/invaria-flow')]
  .some(dir => existsSync(join(dir, 'node_modules/typescript/lib/typescript.js')));
const go = process.env.INVARIA_GO || /^go version go1\./.test(spawnSync('go', ['version'], {
  cwd: tmpdir(), encoding:'utf8', timeout:5000, env:{...process.env, GOENV:'off', GOWORK:'off', GOTOOLCHAIN:'local'},
}).stdout || '');

// Separate from the 59 registration checks. Reviewed before collecting HTTP facts.
// The registration line and expected handler select one or more records of interface-cases.json.
// Actions are [kind, method, first line, last line, optional numeric status].
const reviewed = [
  {"project":"mdn-library","registration":[14],"handler":"index","actions":[["send","render",24,31]],"implicit":true},
  {"project":"mdn-library","registration":[35],"handler":"bookDetail","actions":[["send","render",59,63]],"exclude":[55,56]},
  {"project":"mdn-library","registration":[26],"handler":"bookDeletePost","actions":[["send","redirect",184,184],["send","render",190,194],["send","redirect",200,200]],"exclude":[185,195],"implicit":true},
  {"project":"mdn-library","registration":[6],"handler":null,"actions":[["send","redirect",7,7]],"implicit":true},
  {"project":"mdn-library","registration":[5],"handler":null,"actions":[["send","send",6,6]],"implicit":true},
  {"project":"node-cloud","registration":[42],"handler":null,"actions":[["status","status",45,45,200],["send","send",45,45],["status","status",48,48,500],["send","send",48,48]],"exclude":[47]},
  {"project":"node-cloud","registration":[21],"handler":null,"actions":[["status","status",25,25,400],["send","send",25,25],["status","status",35,35,200],["send","send",35,35],["status","status",38,38,400],["send","send",38,38]],"exclude":[24,26,37]},
  {"project":"go-cloud","registration":[29],"handler":"handler","actions":[["send","fmt.Fprintf",50,50]]},
  {"project":"go-cloud","registration":[29],"handler":"markdownHandler","actions":[["send","http.Error",48,48,400],["send","Write",55,55]],"exclude":[47,49]},
  {"project":"go-wiki","registration":[87,88,89],"handler":null,"actions":[["send","http.NotFound",79,79]],"exclude":[80,82]},
  {"project":"go-outyet","registration":[32],"handler":"Server.ServeHTTP","actions":[["send","Execute",111,111]],"exclude":[113],"indirectTemplate":true},
  {"project":"fastapi","registration":[13],"handler":"read_items","actions":[],"business":[45]},
  {"project":"fastapi","registration":[48],"handler":"read_item","actions":[["raise","HTTPException",55,55,404],["raise","HTTPException",57,57,403]],"business":[58]},
  {"project":"fastapi","registration":[11],"handler":"test_email","actions":[],"business":[26],"metadata":[14]}
];

function analyze(files) {
  const work = mkdtempSync(join(tmpdir(),'invaria-outcomes-'));
  try {
    const repo = join(work, 'fixture'), output = join(work, 'result');
    for (const [name, bytes] of Object.entries(files)) {
      const path = join(repo,name);
      mkdirSync(dirname(path), {recursive:true});
      writeFileSync(path,bytes);
    }
    const args = ['-B','-E','-s','-X','utf8',join(root,'skills/invaria-flow/scripts/analyze.py'),
      repo,'--engine','native','--facts-only','--out',output];
    execFileSync(python,args,{cwd:root,encoding:'utf8',timeout:190000,windowsHide:true});
    return JSON.parse(readFileSync(join(output,'analysis.json'),'utf8'));
  } finally {
    rmSync(work,{recursive:true,force:true,maxRetries:3});
  }
}

function checkHandler(doc, sample, repo) {
  const registrations = repo.routes.filter(r => sample.registration.includes(r.line) &&
    (r.handler === sample.handler || (r.closure && !sample.handler)));
  assert.equal(registrations.length, sample.registration.length);
  const expected = registrations[0];
  const fn = doc.functions.find(f => f.file === expected.handlerFile && f.line === (expected.closure ?? expected.definition));
  assert.ok(fn, expected.handlerFile);
  if (sample.handler) assert.equal(fn.symbol, sample.handler);
  for (const r of registrations) {
    assert.ok(fn.declarations.some(d => d.file === r.file && d.line === r.line &&
      d.method === r.method && d.path === r.path), r.file + ' L' + r.line);
  }
  const responses = fn.responses ?? [];
  assert.equal(responses.length, sample.actions.length, fn.id);
  for (const [kind, method, line, end, status] of sample.actions) {
    // The source spells this as tmpl.Execute, the Go parser records template.Execute.
    const row = responses.find(r => r.kind === kind && r.line === line && r.end === end &&
      r.method === (sample.indirectTemplate ? 'template.' + method : method));
    assert.ok(row, fn.id + ' ' + method + ' L' + line);
    assert.equal(row.file, fn.file);
    assert.equal(row.framework, fn.declarations[0].framework);
    assert.ok(row.text.includes(method.split('.').at(-1)), row.text);
    if (row.node) assert.ok(fn.cfg?.nodes.some(n => n.id === row.node));
    if (status !== undefined) assert.equal(row.status, status);
    else if (row.framework === 'express') {
      const chained = sample.actions.find(a => a[0] === 'status' && a[2] === line);
      assert.equal(row.status, chained?.[4], 'Do not invent a response code for ' + row.text);
    }
  }
  for (const line of [...(sample.exclude ?? []), ...(sample.metadata ?? []), ...(sample.business ?? [])])
    assert.ok(!responses.some(r => r.line === line), fn.id + ' L' + line);
  for (const line of sample.business ?? [])
    assert.ok(fn.returns.some(r => r.line === line && r.kind === 'return'));
  if (sample.implicit) assert.ok(fn.returns.some(r => r.kind === 'implicit' && r.value === 'undefined'));
}

// The optional upstream files are never installed, imported or executed.
for (const project of new Set(reviewed.map(sample => sample.project))) {
  const repo = registry.find(r => r.id === project);
  const skip = !python ? '需要 Python 3.12' :
    !process.env.INVARIA_HTTP_COPIES && !existsSync(join(copies, project)) ? '本机没有冻结的上游副本' :
    !compiler && repo.files.some(f => f.path.endsWith('.js')) ? '需要 TypeScript 5.9.3' :
    !go && repo.files.some(f => f.path.endsWith('.go')) ? '需要 Go' : false;
  test('HTTP evidence matches reviewed source locations in ' + project, {skip}, () => {
    const source = {};
    for (const file of repo.files) {
      const bytes = readFileSync(join(copies, project, file.path));
      assert.equal(createHash('sha256').update(bytes).digest('hex'),file.sha256,file.path);
      source[file.path] = bytes;
    }
    const doc = analyze(source);
    assert.deepEqual(doc.skipped, []);
    for (const sample of reviewed.filter(item => item.project === project)) checkHandler(doc,sample,repo);
  });
}

test('a FastAPI exception remains separate from the returned business object and decorator',
  {skip:python ? false : '需要 Python 3.12'}, () => {
    const doc = analyze({'tickets.py':[
      'from fastapi import FastAPI, HTTPException',
      'app = FastAPI()',
      '@app.post("/returns", status_code=201)',
      'def take_back(accepted):',
      '    if not accepted:',
      '        raise HTTPException(status_code=409, detail="closed")',
      '    return {"status": "stored"}',
    ].join('\n')});
    const fn = doc.functions.find(f => f.symbol === 'take_back');
    assert.deepEqual(fn.responses.map(r => [r.kind,r.line,r.status]), [['raise',6,409]]);
    assert.deepEqual(fn.returns.map(r => [r.kind,r.line]), [['raise',6],['return',7]]);
  });

test('callback rendering, a shadowed response and a separate status assignment are distinct',
  {skip:python && compiler ? false : '需要 Python 3.12 和 TypeScript 5.9.3'}, () => {
    const doc = analyze({'summary.js':[
      'import express from "express"',
      'const app = express()',
      'app.get("/update", (req,res,next) => {',
      '  { const res = req.audit; res.send("internal") }',
      '  res.render("preview", (error,html) => next(error))',
      '  res.status(202)',
      '  res.json({queued:true})',
      '})',
    ].join('\n')});
    const fn = doc.functions.find(f => f.line === 3);
    assert.deepEqual(fn.responses.map(r => [r.line,r.method,r.status]), [[6,'status',202],[7,'json',undefined]]);
    assert.ok(fn.returns.some(r => r.kind === 'implicit' && r.value === 'undefined'));
  });

test('net/http uses the response writer and separates console output from explicit headers',
  {skip:python && go ? false : '需要 Python 3.12 和 Go'}, () => {
    const doc = analyze({'report.go':[
      'package report',
      'import ("net/http"; "fmt"; "os")',
      'func register() { http.HandleFunc("/report", show) }',
      'func show(w http.ResponseWriter, r *http.Request) {',
      '  fmt.Fprintln(os.Stdout, "reading report")',
      '  if r.Method != "GET" { w.WriteHeader(405); return }',
      '  fmt.Fprintln(w, "report")',
      '}',
    ].join('\n')});
    const fn = doc.functions.find(f => f.symbol === 'show');
    assert.deepEqual(fn.responses.map(r => [r.line,r.method,r.status]),
      [[6,'WriteHeader',405],[7,'fmt.Fprintln',undefined]]);
  });
