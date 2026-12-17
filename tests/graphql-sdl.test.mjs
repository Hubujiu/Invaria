import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const scripts = fileURLToPath(new URL('../skills/invaria-flow/scripts', import.meta.url));
const check = (name, fn) => test(name, {skip: !python && '需要 Python 3.12'}, fn);
const probe = `
import json, sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from facts_graphql_sdl import analyze
root = Path(sys.argv[2])
result = []
for path in json.load(sys.stdin):
    try:
        result.append(analyze(root, path))
    except ValueError as problem:
        result.append({"error": str(problem)})
print(json.dumps(result))
`;

function read(t, files, names=Object.keys(files)) {
  const root = mkdtempSync(join(tmpdir(), 'invaria-sdl-'));
  t.after(() => rmSync(root, {recursive:true, force:true, maxRetries:3}));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), {recursive:true});
    writeFileSync(join(root, file), text);
  }
  const run = spawnSync(python, ['-B', '-I', '-S', '-X', 'utf8', '-c', probe, scripts, root],
    {input:JSON.stringify(names), encoding:'utf8', timeout:20000, windowsHide:true});
  if (run.error) throw run.error;
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

check('SDL follows declared root types, preserves line evidence and never binds a matching function', t => {
  const file = 'api/external.graphqls';
  const source = [
    'schema @link(url: "https://example.invalid/") {',
    '  query: Cabinet',
    '  mutation: Write',
    '}',
    'extend schema { subscription: Changes }',
    'directive @doc(category: String!) on OBJECT | FIELD_DEFINITION',
    'type Query { decoy: Int }  # conventional name excluded by schema',
    'type Cabinet implements & Ids & Archive @doc(category: "图书") {',
    '  """A fake member fake: Thing',
    '  \\""" end of fake member } # still description',
    '  """',
    '  item(',
    '    "ignore: Text" where: Filter = { codes: [1, 0, -2.5e+4], flags: [{active: true}] }',
    '  ): [[Record!]!]! @policy(scope: {category: "hidden"})',
    '  check: Boolean @doc(category: "审核") @deprecated(reason: "use item")',
    '}',
    'type Record { nested: String }',
    'type Write { item: Record }',
    'extend type Cabinet { search(term: String): [Record] }',
    'type Changes { accepted: Boolean }',
    'query Names($input: Filter = {codes: [1]}) { item(where:$input) { nested } }',
    'fragment Keys on Record { nested }',
  ].join('\r\n');
  const [rows] = read(t, {[file]:'\ufeff'+source, 'api/implementation.py':
    'raise RuntimeError("source must stay inert")\ndef resolve_item(): pass\n'}, [file]);
  assert.deepEqual(rows.map(r => [r.kind, r.name, r.line, r.schema.line, r.group]), [
    ['query', 'item', 12, 2, '图书'],
    ['query', 'check', 15, 2, '审核'],
    ['mutation', 'item', 18, 3, undefined],
    ['query', 'search', 19, 2, '图书'],
    ['subscription', 'accepted', 20, 5, undefined],
  ]);
  for (const row of rows) {
    assert.equal(row.file, file);
    assert.equal(row.schema.file, file);
    assert.equal(row.target, '');
    assert.equal(row.role, 'unresolved');
    assert.equal(row.origin, 'sdl');
    assert.ok(row.evidence.every(e => e.file === file && e.line > 0));
    assert.deepEqual(row.evidence.find(e => e.kind === 'field'), {file, line:row.line, kind:'field'});
  }
  assert.deepEqual(rows[3].evidence.map(e => [e.kind, e.line]), [
    ['schema',2], ['type',8], ['extension',19], ['field',19], ['group',8],
  ]);
});

check('SDL separates implicit roots from inputs, members, comments, descriptions and operations', t => {
  const [rows, clients, models] = read(t, {
    'api.gql': [
      '# type Query { nope: String }',
      'extend type Query { earlier: Int }',
      'type Mutation { send: Int reset: Boolean }',
      'type Query { a: ID b: String @doc(category: PICK) }',
      'type Subscription { news: String }',
      'input Filter { q: String = "type Query { wrong: Int }" }',
      'interface Base { a: ID }',
      'enum Color { RED GREEN BLUE }',
      'union View = | Book | Film',
      'type Book { author: String } type Film { director: String }',
      'scalar Date',
      'directive @x(values: [Int!]! = [1 2]) repeatable on | FIELD | OBJECT',
    ].join('\r'),
    'app.graphql': [
      '{ item { id } }',
      'query Find($where: In = {p: [1, 2]}) @trace(text: "type Query { no: Int }") { item { name } }',
      'mutation Send { a:save { ...Doc } }',
      'subscription Updates { news }',
      'fragment Doc on Item { name }',
    ].join('\n'),
    'objects.graphqls': 'type Object { query: String mutation: Boolean subscription: String }',
  });
  assert.deepEqual(rows.map(r => [r.kind, r.name, r.line, r.schema.line]), [
    ['query','earlier',2,4], ['mutation','send',3,3], ['mutation','reset',3,3],
    ['query','a',4,4], ['query','b',4,4], ['subscription','news',5,5],
  ]);
  assert.ok(rows.every(r => !('group' in r)));
  assert.deepEqual(clients, []);
  assert.deepEqual(models, []);
});

check('SDL rejects incomplete, conflicting and multiply declared roots without leaking partial rows', t => {
  const invalid = [
    'type Query { a: Int } type Query { b: Int }',
    'type Query { a: Int } extend type Query { a: Int }',
    'schema { query: A query: B } type A { a:Int } type B { b:Int }',
    'schema { query: A } schema { mutation: B } type A { a:Int } type B { b:Int }',
    'type Query { a: Int } extend schema { query: B } type B { b:Int }',
    'schema { query: A mutation: A } type A { a: Int }',
    'schema { query: Missing } type Query { wrong: Int }',
    'schema { query: Root } input Root { wrong: Int }',
    'schema { stream: Root } type Root { wrong: Int }',
    'extend type Query { a: ID }',
    'type Query { ok: ID broken: }',
    'type Query { ok: ID } type Book {',
    'type Query { broken(x Int): String }',
    'type Query { list: [ID Int] }',
    'type Query { broken: [] }',
    'type Query { broken: Int @doc(category:) }',
    'type Query { broken: Int @doc(category:"x", category:"y") }',
    'type Query { broken: Int @other(x:{nested:[1 2}) }',
    'type Query { broken: Int } """unfinished',
    'query Wrong { demo] } type Query { ok: Int }',
  ];
  const results = read(t, Object.fromEntries(invalid.map((value,i) => [i+'.graphql', value])));
  for (const [i,result] of results.entries())
    assert.match(result.error || '', /Invalid GraphQL SDL/, invalid[i]);
});

check('SDL retains explicit groups only and handles long escaped descriptions as data', t => {
  const [rows] = read(t, {'root.gql': [
    '"'+('x'.repeat(250000))+'\\"}"',
    'type Query @doc(category: "Fallback") {',
    '  first: Int @doc(category: "A") @doc(category: "B")',
    '  second: Int @doc(category: ENUM)',
    '  third: Int @doc(category: "\\u03bc")',
    '  fourth: Int',
    '}',
  ].join('\n')});
  assert.deepEqual(rows.map(r => r.group), [undefined, undefined, 'μ', 'Fallback']);
});

check('SDL reads only one selected, bounded snapshot file', t => {
  const results = read(t, {'schema.graphql':'type Query { one: Int }', 'other.txt':'type Query { two: Int }'},
    ['other.txt', '../schema.graphql', '/schema.graphql', 'missing.gql', 'schema.graphql']);
  for (const result of results.slice(0, -1)) assert.match(result.error, /GraphQL SDL/);
  assert.deepEqual(results.at(-1).map(r => r.name), ['one']);
});
