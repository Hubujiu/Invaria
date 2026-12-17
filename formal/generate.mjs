// Optional model regeneration. It only reads pinned blobs and invokes TLC.
// The viewer, ordinary builds and the skill do not run this program.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checks, hashes, here, jarSha, modes, paths, read, requireFact, revisions, sha, specInput } from './inputs.mjs';
import { parseGraph, parseLog } from './graph.mjs';

const root = resolve(here, '..');

function readGit() {
  const blobs = {};
  for (const [mode, rev] of Object.entries(revisions)) {
    for (const key of ['reserve','memory']) {
      const file = paths[key];
      const source = execFileSync('git', ['--no-replace-objects', 'show', rev + ':' + file], {
        cwd: join(root, 'orbit-shop'), encoding: 'utf8'
      }).replaceAll('\r\n','\n');
      const id = key === 'reserve' ? mode : key;
      requireFact(sha(source) === hashes[id], 'source differs ' + rev + ':' + file);
      blobs[id] = source;
    }
  }
  return blobs;
}

function runOne(folder, jar, mode) {
  const { spec, configs, inputs } = specInput(mode);
  const specFile = 'SharedLimit.tla';
  writeFileSync(join(folder, specFile), spec);
  const outputs = {};
  for (const key of checks) {
    const args = ['-XX:+UseParallelGC','-Xmx256m','-Duser.language=en','-Duser.country=US',
      '-Djava.io.tmpdir='+folder,'-cp',jar,'tlc2.TLC',
      '-workers','1','-fp','0','-seed','1','-config','Check.cfg'];
    if (key === 'NoStuck') args.push('-dump','dot,actionlabels','all.dot');
    writeFileSync(join(folder, 'Check.cfg'), configs[key]);
    // No -continue. A stopped invariant search is never a complete graph.
    const result = spawnSync('java', [...args, specFile], {
      cwd: folder, encoding: 'utf8', timeout: 60000,
      // Plain C makes Unix JVMs decode the working directory as ASCII.
      // Use UTF-8 for paths and set the diagnostic language separately above.
      env: { ...process.env, LC_ALL:'C.UTF-8', JAVA_TOOL_OPTIONS:'', _JAVA_OPTIONS:'', JDK_JAVA_OPTIONS:'' }
    });
    if (result.error) throw result.error;
    const raw = (result.stdout + '\n' + result.stderr).replaceAll('\r\n','\n');
    const { status } = result;
    parseLog(raw, status, key);
    // Only deterministic extracts. Omit environment paths, timestamps, PIDs and timing.
    const log = raw.split('\n').filter(line =>
      /^(?:TLC2 Version |Error:|State \d+: |\/\\ |Model checking completed\.|\d+ states generated, |The depth of the complete state graph search is )/.test(line)
    ).join('\n');
    outputs[key] = { status, log };
  }
  const dot = readFileSync(join(folder, 'all.dot'), 'utf8').replaceAll('\r\n','\n');
  const evidence = { inputs, outputs, dot };
  const graph = parseGraph(mode, evidence);
  console.log([mode, graph.states.length + ' states', graph.edges.length + ' edges',
    graph.runs.filter(run => run.failed.length).length + '/' + graph.runs.length + ' violations'].join(' · '));
  return evidence;
}

function compareOrWrite(name, data, write) {
  const path = 'evidence/' + name + '.json';
  const text = JSON.stringify(data, null, 2) + '\n';
  if (write) writeFileSync(join(here, path), text);
  else requireFact(read(path) === text, path + ' is out of date');
  console.log(write ? 'Saved' : 'Verified', path, sha(text));
}

export function regenerate(args) {
  requireFact(args.every(arg => ['--write','--check','--sources-only','--tlc-only'].includes(arg)) &&
    !(args.includes('--write') && args.includes('--check')) &&
    !(args.includes('--sources-only') && args.includes('--tlc-only')),
    'usage: node formal/generate.mjs [--check|--write] [--sources-only|--tlc-only]');
  const write = args.includes('--write');
  if (!args.includes('--tlc-only')) compareOrWrite('orbit', readGit(), write);
  if (args.includes('--sources-only')) return;
  const jar = resolve(process.env.INVARIA_TLC_JAR || join(root, 'output/sources/tla2tools.jar'));
  requireFact(sha(readFileSync(jar)) === jarSha, 'unexpected TLA+ tools jar');
  const tmp = join(root, 'output');
  mkdirSync(tmp, { recursive:true });
  const folder = mkdtempSync(join(tmp, 'formal-'));
  try {
    const results = {};
    for (const mode of modes) results[mode] = runOne(folder, jar, mode);
    compareOrWrite('tlc', { jarSha, results }, write);
  } finally {
    rmSync(folder, { recursive:true, force:true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) regenerate(process.argv.slice(2));
