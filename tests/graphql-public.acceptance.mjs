// Offline, opt-in. Pass a directory with graphene/, graphene-django/ and gqlgen/.
// Only the five pinned files are staged in a temporary directory and read as data.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

if (process.argv.length !== 3) {
  console.error('Usage: node tests/graphql-public.acceptance.mjs <holdout directory>');
  process.exit(2);
}
assert.ok(python, 'Requires Python 3.12');
const holdout = realpathSync(process.argv[2]);
const cli = fileURLToPath(new URL('../skills/invaria-flow/scripts/analyze.py', import.meta.url));
const hash = data => createHash('sha256').update(data).digest('hex');
const data = readFileSync(new URL('../model/graphql-public.json', import.meta.url));
assert.equal(hash(data), '13aa457e1951739db018f739466641fda0dba54b6e280b63bc6b145ff664c43c');
const cases = JSON.parse(data);
const groups = [
  ['graphql-python/graphene', [], 'examples/starwars/schema.py', {query:52}],
  ['graphql-python/graphene-django', ['--python-root','examples/cookbook'], 'examples/cookbook/cookbook/schema.py', {query:16}],
  ['99designs/gqlgen', ['--graphql-schema','_examples/todo/schema.graphql'], '_examples/todo/schema.graphql', {query:14, mutation:15}],
];
const resolverLines = {hero:42, human:45, droid:48};
const work = mkdtempSync(join(tmpdir(), 'invaria-graphql-public-'));
const counts = {};
try {
  for (const [repo, args, rootFile, rootLines] of groups) {
    const id = repo.split('/')[1], source = join(work, id), out = join(work, id+'-facts');
    const expected = new Map(), sources = {};
    for (const item of cases.filter(c => c.repo === repo)) {
      const path = join(holdout, id, item.path);
      assert.equal(realpathSync(path), path, 'Unexpected symlink in '+path);
      assert.ok(statSync(path).isFile() && statSync(path).size < 16384, item.path);
      const raw = readFileSync(path);
      assert.equal(hash(raw), item.sha256, repo+'@'+item.ref+' '+item.path);
      const blob = createHash('sha1').update('blob '+raw.length+'\0').update(raw).digest('hex');
      assert.equal(blob, item.blob, item.path);
      const file = join(source, item.path);
      mkdirSync(dirname(file), {recursive:true});
      writeFileSync(file, raw);
      sources[item.path] = item.sha256;
      for (const field of item.fields) expected.set(field.kind+'.'+field.name, {file:item.path, ...field});
    }
    execFileSync(python, ['-B','-E','-s','-X','utf8',cli,source,'--engine','native','--facts-only','--out',out,...args],
      {cwd:dirname(cli), windowsHide:true, timeout:30000});
    const bytes = readFileSync(join(out,'analysis.json'));
    assert.equal(hash(bytes), JSON.parse(readFileSync(join(out,'manifest.json'))).artifacts['analysis.json']);
    const report = JSON.parse(bytes);
    assert.deepEqual(report.sources, sources);
    let bound = 0;
    for (const row of report.graphqlFields) {
      const {file, line, kind, name, role, target, origin, schema, evidence} = row;
      assert.deepEqual({file, line, kind, name, role, target}, expected.get(row.id), repo+' '+row.id);
      expected.delete(row.id);
      assert.equal(origin, id === 'gqlgen' ? 'sdl' : 'graphene');
      assert.deepEqual(schema, {file:rootFile, line:rootLines[kind]});
      assert.ok(evidence.some(e => e.kind === 'field' && e.file === file && e.line === line));
      assert.ok(evidence.some(e => e.file === rootFile && e.line === rootLines[kind]));
      if (target) {
        const fn = report.functions.find(f => f.id === target);
        assert.deepEqual([fn.file, fn.line], [file, resolverLines[name]]);
        assert.ok(evidence.some(e => e.file === file && e.line === fn.line));
        ++bound;
      }
    }
    assert.deepEqual([...expected.keys()], [], repo);
    counts[id] = [report.graphqlFields.length, bound];
  }
  assert.deepEqual(Object.values(counts), [[3,3],[9,0],[5,0]]);
  console.log(JSON.stringify({files:cases.length, declarations:17, bound:3, unresolved:14, byRepo:counts}));
} finally {
  rmSync(work, {recursive:true, force:true, maxRetries:3});
}
