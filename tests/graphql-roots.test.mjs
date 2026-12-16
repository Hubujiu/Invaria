import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {python} from './python.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const coffee = join(root, 'examples/rough-graphql');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const receipt = json(join(coffee, 'observations.json'));
const check = (name, fn) => test(name, {skip: !python && '需要 Python 3.12'}, fn);
const options = {cwd: root, windowsHide: true, timeout: 30000, encoding: 'utf8', stdio: 'pipe'};

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'invaria-graphql-'));
  t.after(() => rmSync(dir, {recursive: true, force: true, maxRetries: 3}));
  return dir;
}

function analyze(t, repo, ...flags) {
  const args = ['-B', '-E', '-s', '-X', 'utf8', 'skills/invaria-flow/scripts/analyze.py',
    repo, '--engine', 'native', '--facts-only', ...flags];
  const out = join(temp(t), 'report');
  execFileSync(python, [...args, '--out', out], options);
  const {graphqlFields: fields, functions, sources} = json(join(out, 'analysis.json'));
  assert.equal(new Set(fields.map(f => f.id)).size, fields.length);
  for (const field of fields) {
    const anchored = ({file, line}, kind) => field.evidence.some(e =>
      e.file === file && e.line === line && (!kind || e.kind === kind));
    assert.ok(anchored(field.schema) && anchored(field, 'field'), field.id);
    for (const e of field.evidence) {
      assert.ok(e.kind && sources[e.file]);
      assert.ok(readFileSync(join(repo, e.file), 'utf8').split(/\r?\n/)[e.line - 1]?.trim(), field.id);
    }
    if (field.target) {
      const fn = functions.find(f => f.id === field.target);
      assert.ok(fn && anchored(fn), field.id);
    } else assert.equal(field.role, 'unresolved');
  }
  return {fields, sources, verify: () => execFileSync(python, [...args, '--verify', out], options)};
}

function rows(fields) {
  return fields.map(f => [f.kind, f.name, f.file, f.line, f.role, f.target]).sort();
}

test('Coffee receipt pins nine files, two inventories, two lot counts and the weigh boundary', () => {
  assert.equal(Object.keys(receipt.pins).length, 9);
  for (const [file, digest] of Object.entries(receipt.pins))
    assert.equal(createHash('sha256').update(readFileSync(join(coffee, file))).digest('hex'), digest, file);
  const {requests} = receipt;
  for (const r of requests) {
    for (const {target, firstLine} of r.calls) {
      const [file, symbol] = target.split('::');
      const lines = readFileSync(join(coffee, file), 'utf8').split(/\r?\n/).slice(firstLine - 1);
      const line = lines[0].trim() === '@staticmethod' ? lines[1] : lines[0];
      assert.ok(line.trim().startsWith('def ' + symbol.split('.').at(-1) + '('), target);
    }
  }
  assert.equal(requests.length, 12);
  for (const [name, inventory] of Object.entries(receipt.schemas)) {
    const schema = requests.find(r => r.schema === name && r.data?.__schema).data.__schema;
    for (const key of ['queryType', 'mutationType'])
      assert.deepEqual(schema[key].fields.map(f => f.name).sort(), inventory[key]);
  }
  assert.deepEqual(requests.filter(r => r.data?.lotCount != null).map(r => [r.schema, r.data]), [
    ['retail', {lotCount: 12, origin: 'counter', gramsLeft: 450, labelOnBag: 'sample', detail: null}],
    ['archive', {lotCount: -1, supplierCost: null}],
  ]);
  assert.deepEqual(requests.filter(r => r.data?.weigh).map(r =>
    [Number(/grams: (-?\d+)/.exec(r.text)[1]), r.data.weigh.accepted]), [[25, true], [0, false], [-7, false]]);
  assert.deepEqual(requests.filter(r => r.errors.length).map(r => [r.schema, r.text, r.calls]), [
    ['retail', 'query { supplierCost }', []], ['archive', 'query { gramsLeft }', []],
    ['retail', 'mutation { eraseRoasts }', []], ['retail', 'query { cupLabel }', []],
  ]);
});

check('Graphene roots follow the declaring field and the observed implementation per schema', t => {
  execFileSync(python, ['-I', '-B', 'scripts/replay-roast.py'], options); // Hashes only.
  const {fields, sources} = analyze(t, coffee);
  assert.deepEqual(sources, receipt.pins);
  const gateway = 'roastery/gateway.py', archive = 'roastery/archive.py';
  const catalog = 'roastery/desk/catalog.py', counter = 'roastery/desk/counter.py';
  assert.equal(fields.length, 9);
  for (const [name, file, line] of [['retail', gateway, 19], ['archive', archive, 16]]) {
    const items = fields.filter(f => f.origin === 'graphene' && f.schema.file === file && f.schema.line === line);
    for (const kind of ['query', 'mutation']) {
      assert.deepEqual(items.filter(f => f.kind === kind).map(f => f.name).sort(), receipt.schemas[name][kind + 'Type']);
    }
    const calls = receipt.requests.filter(r => r.schema === name).flatMap(r => r.calls.map(c => c.target));
    assert.deepEqual(new Set(items.map(f => f.target).filter(Boolean)), new Set(calls));
    assert.deepEqual(rows(items), (name === 'retail' ? [
      ['query', 'lotCount', catalog, 12, 'resolver', gateway + '::TastingDesk.resolve_lot_count'],
      ['query', 'labelOnBag', catalog, 13, 'resolver', catalog + '::Lots.resolve_cup_label'],
      ['query', 'detail', catalog, 15, 'unresolved', ''],
      ['query', 'origin', counter, 6, 'resolver', counter + '::Prices.resolve_origin'],
      ['query', 'gramsLeft', counter, 7, 'resolver', 'roastery/selectors.py::available'],
      ['mutation', 'weigh', gateway, 13, 'mutate', 'roastery/commands.py::Weigh.mutate'],
    ] : [
      ['query', 'lotCount', archive, 6, 'resolver', archive + '::Query.resolve_lot_count'],
      ['query', 'supplierCost', archive, 5, 'unresolved', ''],
      ['mutation', 'eraseRoasts', archive, 13, 'unresolved', ''],
    ]).sort());
  }
});

check('An opted-in SDL contract remains independent of identical Python field names', t => {
  const dir = temp(t);
  writeFileSync(join(dir, 'urls.py'), `import graphene
from django.urls import path
from graphene_django.views import GraphQLView
from printers import format_title, select_mode


class OperatorPanel(graphene.ObjectType):
    ink_level = graphene.Int()
    headline = graphene.Field(graphene.String, name="job_title", resolver=format_title)
    paper_kind = graphene.Field(graphene.String, source="paper")
    ink_mode = graphene.Field(graphene.String, resolver=select_mode())

    def resolve_ink_level(parent, info):
        return 94

    def resolve_headline(parent, info):
        return "not selected"

    def resolve_paper_kind(parent, info):
        return "not selected"

    def resolve_ink_mode(parent, info):
        return "not selected"


class Submit(graphene.Mutation):
    queued = graphene.Boolean()

    @staticmethod
    def mutate(parent, info):
        return Submit(queued=True)


class Changes(graphene.ObjectType):
    submit_job = Submit.Field()


published = graphene.Schema(query=OperatorPanel, mutation=Changes, auto_camelcase=False)
urlpatterns = [path("print/", GraphQLView.as_view(schema=published))]
`);
  writeFileSync(join(dir, 'printers.py'), `from datetime import date


def format_title(parent, info):
    return "proof"


def color(parent, info):
    return "CMYK"


def mono(parent, info):
    return "K"


def select_mode():
    return color if date.today().day % 2 else mono
`);
  writeFileSync(join(dir, 'schema.graphql'), `schema {
  query: OperatorPanel
  mutation: Changes
}

type OperatorPanel {
  ink_level: Int
  job_title: String
  paper_kind: String
  ink_mode: String
}

type Changes {
  submit_job: Submit
}

type Submit {
  queued: Boolean
}
`);
  const implicit = analyze(t, dir);
  assert.ok(!('schema.graphql' in implicit.sources));
  const {fields, verify} = analyze(t, dir, '--graphql-schema', 'schema.graphql');
  const native = fields.filter(f => f.origin === 'graphene');
  assert.equal(fields.length, 10);
  assert.deepEqual(rows(native), rows(implicit.fields));
  assert.deepEqual(rows(native), [
    ['query', 'ink_level', 'urls.py', 8, 'resolver', 'urls.py::OperatorPanel.resolve_ink_level'],
    ['query', 'job_title', 'urls.py', 9, 'resolver', 'printers.py::format_title'],
    ['query', 'paper_kind', 'urls.py', 10, 'unresolved', ''],
    ['query', 'ink_mode', 'urls.py', 11, 'unresolved', ''],
    ['mutation', 'submit_job', 'urls.py', 35, 'mutate', 'urls.py::Submit.mutate'],
  ].sort());
  for (const f of native) assert.deepEqual(f.schema, {file: 'urls.py', line: 38});
  const contract = fields.filter(f => f.origin === 'sdl');
  const lines = {ink_level: 7, job_title: 8, paper_kind: 9, ink_mode: 10, submit_job: 14};
  assert.deepEqual(rows(contract), native.map(f =>
    [f.kind, f.name, 'schema.graphql', lines[f.name], 'unresolved', '']).sort());
  for (const f of contract) {
    assert.deepEqual(f.schema, {file: 'schema.graphql', line: f.kind === 'query' ? 2 : 3});
    assert.ok(f.evidence.every(e => e.file === f.file));
  }
  verify();
  writeFileSync(join(dir, 'schema.graphql'), 'type Query { changed: Int }\n');
  assert.throws(verify, /Stale or modified output:.*inputs \[schema\.graphql\]/);
});

check('A shadowed resolver stays unknown and a decorated declaration retains the wrapper evidence', t => {
  const dir = temp(t);
  writeFileSync(join(dir, 'api.py'), `import graphene as g
from datetime import date

def current(root, info): return "now"
def choose(fn): return fn if date.today().day % 2 else current

class Base(g.ObjectType):
    inherited = g.String()
    swapped = g.String()
    wrapped = g.String()
    def resolve_inherited(root, info): return "base"
    def resolve_swapped(root, info): return "base"

class Public(Base):
    resolve_inherited = None
    @choose
    def resolve_wrapped(root, info): return "maybe"

Public.resolve_swapped = current
schema = g.Schema(query=Public)
`);
  writeFileSync(join(dir, 'other.py'), `import graphene as g
class Query(g.ObjectType):
    hidden = g.String()
    def resolve_hidden(root, info): return "not exposed"
class Fake:
    @staticmethod
    def Schema(query): return query
g = Fake
schema = g.Schema(query=Query)
`);
  const {fields} = analyze(t, dir);
  assert.deepEqual(rows(fields), [
    ['query', 'inherited', 'api.py', 8, 'unresolved', ''],
    ['query', 'swapped', 'api.py', 9, 'unresolved', ''],
    ['query', 'wrapped', 'api.py', 10, 'resolver', 'api.py::Public.resolve_wrapped'],
  ]);
  const wrapped = fields.find(f => f.name === 'wrapped');
  assert.equal(wrapped.wrapped, true);
  assert.ok(wrapped.evidence.some(e => e.kind === 'decorator' && e.file === 'api.py' && e.line === 16));
});
