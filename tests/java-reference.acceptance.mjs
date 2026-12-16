// Optional, offline. node tests/java-reference.acceptance.mjs [Petclinic root or owner directory]
// Independent reference: OpenJDK 21.0.13, JavacTask.parse with -proc:none and empty
// class/source paths. It only parsed these ten blobs. No JDK is needed to replay.
// Set INVARIA_TEST_JAVA=/absolute/path/to/java to recompute with a trusted JDK 21.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {javaPython, javaPythonReason} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const java = process.env.INVARIA_TEST_JAVA;
const verified = new Map();
const ref = 'spring-projects/spring-petclinic@3be767b4d6ebde5e331302c546d31a3e6884737c';
const folder = 'src/main/java/org/springframework/samples/petclinic/owner';
const explicit = process.argv[2] || process.env.INVARIA_PETCLINIC;
const clinic = explicit || join(root, 'output/ts-audit/petclinic');
const inputs = {
  'stock-java': {
    Checkout: '25a71f63078310aecf6ccb5d4c09d60bb30e5a62',
    Demo: '715093eb783fe2a3fdb8616bad1bed3694ba4500',
    Stock: '22b85f725ad0e2cd46077e6e15f95c33f83d8fd5',
  },
  petclinic: {
    Owner: 'fb5eefa570295ea571567375b5bc6814da648722',
    OwnerController: '1d49e1f6c867a7ab1bda1e9bad296383187424c3',
    OwnerRepository: 'd2b3dde40f837c78e53f19e436e3894baa7cd243',
    Pet: '4f8409ef247f7483517b023eda64bf8541c194db',
    PetController: '228727cae32266bf3134d5257e46f7c6a3fd6fe7',
    PetType: 'e7d63d1aaa1065d682c8341637cd31c68058eca7',
    Visit: 'b1e280d6b80524752c1de21a913aca30c4b83bf2',
  },
};

// SHA-256 over sorted compact UTF-8 JSON rows separated by a single LF.
// Multiplicity matters, including repeated same-line calls. JDK positions use
// one-based inclusive lines. Declaration start includes annotations, name uses
// the compiler's preferred position, and an absent body has line zero.
// Call line is the selected name's line. End is the closing parenthesis.
// Exclude 7 lambda-body calls and 3 field initializers from enclosing methods.
const expected = {
  'stock-java': {
    counts: [4, 8, 1, 0, 28, 6],
    types: '7c0c2de64fc567673747746e78632993df2a3cad5a878a1fbf3927c8f127320e',
    declarations: '9bcd02a273ed1e3daeb2cee0cbf22e1ac865de9d2e3a66d6e43a2f38493ff0bb',
    callSites: 'cfc0256384b9477a5ca9ffe2b0cc0047dfc3b1d2e3e6331ea10af6de3951b631',
    typedCalls: '5b9257f166038bb00abb24dcc5d193bdc91f3b5e77c00ae45f40b4420989a03d',
  },
  petclinic: {
    counts: [7, 50, 3, 2, 150, 6],
    types: 'b39e57a5aae4d61650e960b2136d9f72af02be69e3e9070e4b072404c9152f41',
    declarations: '14602d2575ab81df2e225e4c14bbaa3b24f4b3a7beec1659e4e8270874e9111f',
    callSites: 'b4a4b2f36bd63685aa060d69a68d8b46f849463a6cd34c62d3f783cd63e1fb03',
    typedCalls: 'b6503308455e454a2050e49c6eff99583a6e1382575bca5f88a421d63da27892',
  },
};

const fingerprint = rows => createHash('sha256').update(rows.map(r => JSON.stringify(r)).sort().join('\n')).digest('hex');
const driver = `
import json, sys
sys.path.insert(0, 'skills/invaria-flow/scripts')
from java_index import scan_java
print(json.dumps([scan_java(text, name) for name, text in json.load(sys.stdin).items()]))
`;

function verify(group, directory) {
  const source = {};
  for (const [stem, blob] of Object.entries(inputs[group])) {
    const file = join(directory, stem + '.java');
    assert.equal(realpathSync(file), file, 'Unexpected link ' + file);
    const stat = statSync(file);
    assert.ok(stat.isFile() && stat.size < 16384, file);
    const raw = readFileSync(file);
    assert.equal(createHash('sha1').update('blob ' + raw.length + '\0').update(raw).digest('hex'), blob, file);
    const name = group + '/' + stem + '.java';
    source[name] = raw.toString('utf8');
    if (java !== undefined) verified.set(name, raw);
  }
  const reports = JSON.parse(execFileSync(javaPython, ['-I', '-B', '-X', 'utf8', '-c', driver],
    {cwd: root, input: JSON.stringify(source), encoding: 'utf8', timeout: 20000, windowsHide: true}));
  const types = [], declarations = [], typedCalls = [];
  for (const {path, classes, methods} of reports) {
    for (const c of classes) types.push([path, c.qualified, c.kind.toUpperCase(), c.startLine, c.end]);
    for (const m of methods) {
      const owner = [path, m.owner, m.constructor ? 'constructor' : 'method', m.name, m.parameters.length, m.line];
      declarations.push([...owner, m.startLine, m.bodyLine ?? 0, m.end]);
      for (const call of m.calls) {
        const site = [call.name, call.arity, call.line, call.end];
        typedCalls.push([...owner, call.kind, ...site]);
      }
      if (path === 'petclinic/Owner.java' && m.name === 'toString') {
        const chain = m.calls.filter(c => ['ToStringCreator', 'append', 'toString'].includes(c.name))
          .map(c => [c.kind, c.name, c.arity, c.line]).sort((a, b) => a[3] - b[3] || a[0].localeCompare(b[0]));
        assert.deepEqual(chain, [['constructor', 'ToStringCreator', 1, 161],
          ...Array.from({length: 7}, (_, i) => ['method', 'append', 2, 161 + i]), ['method', 'toString', 0, 168]]);
      }
    }
  }
  return check(group, 'scan_java', {types, declarations, typedCalls});
}

function check(group, parser, {types, declarations, typedCalls}) {
  const callSites = typedCalls.map(row => [...row.slice(0, 6), ...row.slice(7)]);
  const counts = {types: types.length, declarations: declarations.length,
    constructors: declarations.filter(r => r[2] === 'constructor').length,
    bodyless: declarations.filter(r => r[7] === 0).length,
    calls: callSites.length, newCalls: typedCalls.filter(r => r[6] === 'constructor').length};
  assert.deepEqual(Object.values(counts), expected[group].counts, parser + ' ' + group);
  for (const [key, rows] of Object.entries({types, declarations, callSites, typedCalls})) {
    assert.equal(fingerprint(rows), expected[group][key], parser + ' ' + group + ' ' + key);
  }
  return counts;
}

function recheck() {
  assert.ok(isAbsolute(java), 'INVARIA_TEST_JAVA must be an absolute path to a trusted JDK 21 java');
  const executable = realpathSync(java);
  const work = mkdtempSync(join(tmpdir(), 'invaria-javac-'));
  try {
    // Source launcher sees only the trusted helper. Feed the same verified bytes,
    // never fixture paths, project classpaths or inherited Java launcher options.
    const helper = 'JavaSyntaxReference.java';
    copyFileSync(new URL(helper, import.meta.url), join(work, helper));
    mkdirSync(join(work, 'empty'));
    const input = [...verified].map(([name, raw]) => name + '\t' + raw.toString('base64')).join('\n');
    const env = {LC_ALL: 'C.UTF-8'};
    if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
    const output = execFileSync(executable, ['--class-path', 'empty', '--module-path', 'empty',
      '--add-exports', 'jdk.compiler/com.sun.tools.javac.tree=ALL-UNNAMED', helper],
    {cwd: work, env, input, encoding: 'utf8', timeout: 30000, windowsHide: true});
    assert.deepEqual(readdirSync(work, {recursive: true}).sort(), [helper, 'empty']);
    const groups = new Map([...verified.keys()].map(file =>
      [file.split('/')[0], {types: [], declarations: [], typedCalls: []}]));
    for (const line of output.trimEnd().split(/\r?\n/)) {
      const [file, kind, ...fields] = line.split('\t');
      assert.ok(verified.has(file), 'Unexpected JDK file ' + file);
      const rows = groups.get(file.split('/')[0]);
      assert.ok(Object.hasOwn(rows, kind), 'Unexpected JDK record ' + kind);
      rows[kind].push([file, ...fields.map(value => /^\d+$/.test(value) ? Number(value) : value)]);
    }
    for (const [group, rows] of groups) check(group, 'JavacTask.parse', rows);
    return {version: 21, files: verified.size, groups: [...groups.keys()]};
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
}

if (!javaPython) {
  console.error(javaPythonReason);
  process.exit(2);
}
const stock = verify('stock-java', realpathSync(join(root, 'examples/stock-java')));
const petclinic = explicit || existsSync(clinic)
  ? verify('petclinic', realpathSync(existsSync(join(clinic, folder)) ? join(clinic, folder) : clinic))
  : {skipped: 'Supply INVARIA_PETCLINIC to check the seven pinned sources'};
const jdk = java === undefined ? undefined : recheck();
console.log(JSON.stringify({ref, stock, petclinic, jdk}));
