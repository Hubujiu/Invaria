import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const scripts = join(root, 'skills/invaria-flow/scripts');
const script = join(scripts, 'schema_index.py');
const demo = join(root, 'vendor/saleor-demo.sqlite');
const postgres = join(root, 'vendor/saleor-postgres.json.gz');
const orm = join(root, 'vendor/saleor-entities.json.gz');
const python = [
  process.env.INVARIA_TEST_PYTHON,
  join(root, 'output/saleor-runtime/Scripts/python.exe'),
  join(root, 'output/saleor-runtime/bin/python'),
  'python3.12', 'python3', 'python',
].filter(Boolean).find(p => spawnSync(p, ['-B', '-c',
  'import sys;sys.exit(sys.version_info[:2] != (3,12))'
], { timeout: 5000, windowsHide: true }).status === 0);
const check = (name, fn) => test(name, { skip: python ? false : '需要 Python 3.12' }, fn);

function sandbox(t) {
  const dir = join(root, 'output/playwright');
  mkdirSync(dir, { recursive: true });
  const folder = mkdtempSync(join(dir, 'flow-schema-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 3 }));
  return folder;
}

function execute(args, fail = false) {
  const result = spawnSync(python, ['-B', '-X', 'utf8', ...args], {
    cwd: root, timeout: 30000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, fail ? 2 : 0, result.stderr);
  if (!fail) return result.stdout;
  assert.equal(result.stdout, '');
  assert.doesNotMatch(result.stderr, /Traceback/);
  return result.stderr;
}
const run = (...args) => execute([script, ...args]);
const reject = (...args) => execute([script, ...args], true);
const api = (code, ...args) => execute([
  '-c', `import sys;sys.path.insert(0, sys.argv.pop(1));import schema_index as si\n${code}`,
  scripts, ...args,
]);
function sql(path, ddl) {
  const db = new DatabaseSync(path);
  try { db.exec(ddl); } finally { db.close(); }
}

for (const [source, engine, tables, columns, keys, missing] of [
  [demo, 'sqlite', 137, 1270, 258, 0],
  [postgres, 'postgres', 138, 1287, 261, 3],
]) {
  check(`${engine} + Saleor ORM links are stable with one and four jobs`, () => {
    const text = run(source, '--orm', orm, '--jobs', '1');
    assert.ok(text === run(source, '--orm', orm, '--jobs', '4'), 'CLI output is byte-identical');
    const result = JSON.parse(text);
    assert.equal(result.engine, engine);
    assert.deepEqual(result.stats, {
      tables, columns, foreignKeys: keys, unresolvedForeignKeys: missing,
      indexes: engine === 'sqlite' ? 139 : null, models: 137, linkedTables: 137, linkedColumns: 1270,
    });
    assert.deepEqual(Object.keys(result.tables), Object.keys(result.tables).sort());
    const product = result.tables.product_product;
    assert.equal(product.model, 'Product');
    assert.equal(product.columns.name.maxLength, engine === 'sqlite' ? null : 250);
    assert.equal(product.columns.name.declaredLength, 250);
    const field = product.columns.name.modelFields[0];
    assert.deepEqual([field.field, field.max, field.file, field.line],
      ['name', 250, 'saleor/product/models.py', 187]);
    assert.deepEqual(result.tables.product_collection.modelRelations, [{
      model: 'Collection', field: 'products', through: 'CollectionProduct', targetTable: 'product_product',
    }]);
    assert.deepEqual(product.columns.category_id.references, { table: 'product_category', column: 'id' });
    const category = result.tables.product_category;
    assert.ok(category.referencedBy.some(ref => ref.table === 'product_product'
      && ref.columns[0] === 'category_id' && ref.targetColumns[0] === 'id'));
    assert.ok(category.columns.id.referencedBy.some(ref =>
      ref.table === 'product_product' && ref.column === 'category_id'));
    if (engine === 'postgres') {
      assert.ok(result.pin && result.pin === result.ormPin);
      assert.match(result.warnings.join('\n'), /3 个外键/);
    } else {
      assert.equal(result.pin, null);
      assert.match(result.warnings.join('\n'), /共同版本/);
    }
  });
}

check('SQLite handles compound constraints and quoted names without reading data, views or defaults', t => {
  const folder = sandbox(t);
  const file = join(folder, "metadata #% ' 中文.sqlite");
  sql(file, `
    CREATE TABLE "Pa'rent" (first TEXT, second INTEGER, PRIMARY KEY(second, first)) WITHOUT ROWID;
    CREATE TABLE "child table" (
      id INTEGER PRIMARY KEY,
      a INTEGER, b TEXT, label VARCHAR(50) DEFAULT 'PRIVATE_DEFAULT CHECK',
      code TEXT UNIQUE, amount REAL CHECK (amount > 0),
      size INTEGER GENERATED ALWAYS AS (length(label)) STORED,
      FOREIGN KEY(a,b) REFERENCES "PA'RENT" ON DELETE CASCADE,
      UNIQUE (label, amount)
    );
    CREATE VIEW hidden AS SELECT * FROM "child table";
    CREATE UNIQUE INDEX partial_i ON "child table" (label) WHERE label IS NOT NULL;
    CREATE UNIQUE INDEX expr_i ON "child table" (lower(label));
    INSERT INTO "child table"(label) VALUES ('PRIVATE_BUSINESS_ROW');
  `);
  const original = readFileSync(file);
  const text = api(String.raw`
import sqlite3, json
open_db = si._connect
def guarded(uri):
    db = open_db(uri)
    def authorize(kind, table, column, schema, context):
        if kind == sqlite3.SQLITE_READ and table in ("Pa'rent", "child table", "hidden"):
            return sqlite3.SQLITE_DENY
        return sqlite3.SQLITE_OK
    db.set_authorizer(authorize)
    assert db.execute("PRAGMA query_only").fetchone()[0] == 1
    return db
si._connect = guarded
print(json.dumps(si.analyze_schema(sys.argv[1]), ensure_ascii=False))
`, file);
  assert.doesNotMatch(text, /PRIVATE_|CREATE TABLE|hidden/);
  assert.deepEqual(readFileSync(file), original);
  assert.equal(readdirSync(folder).length, 1);
  const { tables, warnings } = JSON.parse(text);
  assert.deepEqual(Object.keys(tables), ["Pa'rent", 'child table']);
  const child = tables['child table'];
  assert.deepEqual(tables["Pa'rent"].primaryKey, ['second', 'first']);
  assert.deepEqual(child.foreignKeys, [{
    columns: ['a', 'b'], table: "Pa'rent", targetColumns: ['second', 'first'],
    onDelete: 'CASCADE', onUpdate: 'NO ACTION',
  }]);
  assert.equal(child.columns.a.references.column, 'second');
  assert.equal(child.columns.b.references.column, 'first');
  assert.equal(child.columns.label.unique, false);
  assert.equal(child.columns.label.hasDefault, true);
  assert.equal(child.columns.label.maxLength, null);
  assert.equal(child.columns.label.declaredLength, 50);
  assert.equal(child.columns.code.unique, true);
  assert.equal(child.columns.size.generated, 'stored');
  assert.deepEqual(child.constraints.find(c => c.kind === 'check'), { kind: 'check', count: 1 });
  assert.deepEqual(child.uniqueGroups, [['code'], ['label', 'amount']]);
  assert.ok(child.indexes.some(i => i.expression));
  assert.ok(child.indexes.some(i => i.partial));
  assert.match(warnings.join('\n'), /视图/);
});

check('WAL metadata includes committed DDL and refuses a detached WAL with missing shared memory', t => {
  const file = join(sandbox(t), 'wal.sqlite');
  api(String.raw`
from pathlib import Path
from contextlib import closing
import sqlite3
path = Path(sys.argv[1])
wal = Path(str(path) + "-wal")
with closing(sqlite3.connect(path)) as writer:
    assert writer.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
    writer.execute("CREATE TABLE sample(id INTEGER PRIMARY KEY)")
    writer.execute("ALTER TABLE sample ADD COLUMN title VARCHAR(20)")
    writer.commit()
    main, log = path.read_bytes(), wal.read_bytes()
    assert si.analyze_schema(path)["stats"]["columns"] == 2
    assert path.read_bytes() == main and wal.read_bytes() == log
    missing = path.with_name("detached.sqlite")
    missing.write_bytes(main)
    Path(str(missing)+"-wal").write_bytes(log)
    try:
        si.analyze_schema(missing)
        raise AssertionError("read an older main file instead of the WAL")
    except ValueError as e:
        assert "WAL" in str(e), str(e)
    assert not Path(str(missing)+"-shm").exists()
`, file);
});

check('workers run concurrently in bounded batches and abort a mixed SQLite snapshot', t => {
  const file = join(sandbox(t), 'many.sqlite');
  sql(file, 'BEGIN;' + Array.from({ length: 516 }, (_, i) =>
    `CREATE TABLE x${i} (a INTEGER PRIMARY KEY,b TEXT UNIQUE,c REAL);`).join('') + 'COMMIT;');
  api(String.raw`
import sqlite3, threading
from pathlib import Path
path = Path(sys.argv[1])
expected = si.analyze_schema(path, jobs=1)
barrier = threading.Barrier(4, timeout=5)
calls, groups = [], []
open_db, group = si._connect, si._sqlite_group
def indexed(uri):
    db = open_db(uri)
    db.set_trace_callback(lambda sql: calls.append(sql) if sql.startswith("WITH selected") else None)
    return db
def counted(uri, cookie, details, names):
    groups.append(names)
    barrier.wait()
    return group(uri, cookie, details, names)
si._connect, si._sqlite_group = indexed, counted
actual = si.analyze_schema(path, jobs=4)
assert expected == actual
assert sorted(len(names) for names in groups) == [129] * 4
assert len(calls) == 4 * 2 * 3, len(calls) # four workers, two batches, three PRAGMA queries each
si._connect, si._sqlite_group = open_db, group
schedule = si._schedule
def change_after_read(*args):
    out = schedule(*args)
    db = sqlite3.connect(path)
    db.execute("ALTER TABLE x0 ADD COLUMN moved INTEGER")
    db.close()
    return out
si._schedule = change_after_read
try:
    si.analyze_schema(path, jobs=1)
    raise AssertionError("DDL changed during scan")
except ValueError as e:
    assert "版本" in str(e), str(e)
`, file);
});

check('Workbench metadata accepts a complete single table and rejects mixed or truncated inputs', t => {
  const dir = sandbox(t);
  const file = join(dir, 'single.json');
  const stale = join(dir, 'old-orm.json');
  const raw = JSON.parse(gunzipSync(readFileSync(postgres)));
  const single = raw.tables.product_product;
  writeFileSync(file, JSON.stringify(single));
  const graph = JSON.parse(run(file));
  assert.equal(graph.stats.tables, 1);
  assert.equal(graph.stats.models, 0);
  assert.ok(graph.stats.unresolvedForeignKeys > 0);
  assert.equal(graph.tables.product_product.columns.name.maxLength, 250);
  for (const [mutate, pattern] of [
    [p => { p.truncated = true; }, /截断/],
    [p => { delete p.truncated; }, /完整性/],
    [p => { p.limit = 1; }, /上限/],
    [p => { p.rows[1].invaria_engine = 'mysql'; }, /不一致/],
    [p => { p.rows[1].table_name = 'other'; }, /不一致/],
    [p => { p.rows[1].data = 'PRIVATE_ROW'; }, /未知/],
    [p => { p.rows[1] = p.rows[0]; }, /重复列/],
    [p => { p.columns.push('data'); }, /元数据/],
  ]) {
    const copy = structuredClone(single);
    mutate(copy);
    writeFileSync(file, JSON.stringify(copy));
    const error = reject(file);
    assert.match(error, pattern);
    assert.doesNotMatch(error, /PRIVATE_ROW/);
  }
  for (const key of ['pin', 'queryHash']) {
    writeFileSync(file, JSON.stringify({
      [key]: 'v2', tables: { product_product: { ...single, [key]: 'v1' } },
    }));
    assert.match(reject(file), /版本/);
  }
  writeFileSync(file, '{"columns":[],"columns":[]}');
  assert.match(reject(file), /重复键/);
  writeFileSync(stale, '{"pin":"stale","entities":{}}');
  assert.match(reject(postgres, '--orm', stale), /版本不同/);
  writeFileSync(stale, '{"truncated":true,"entities":{}}');
  assert.match(reject(demo, '--orm', stale), /实体目录已截断/);
  writeFileSync(stale, '{"pin":"v1","entities":{"Product":{"fields":[],"pin":"v2"}}}');
  assert.match(reject(demo, '--orm', stale), /不同版本/);
  assert.match(reject(postgres, '--orm', demo), /模型输入必须为实体目录/);
});

check('only an explicit cache is used, keyed by DDL and ORM content, with corruption recovery', t => {
  const dir = sandbox(t);
  const file = join(dir, 'sample.sqlite');
  const models = join(dir, 'entities.json');
  const output = join(dir, 'result.json');
  const cache = join(dir, 'cache');
  const setModel = max => writeFileSync(models, JSON.stringify({
    entities: { Item: { table: 'item', fields: [
      { name: 'label', column: 'name', max, default: 'PRIVATE_DEFAULT', choices: ['PRIVATE_CHOICE'] },
    ] } },
  }));
  setModel(20);
  sql(file, "CREATE TABLE item(name TEXT DEFAULT 'PRIVATE_LITERAL');");
  const args = [file, '--orm', models, '--cache', cache];
  const first = run(...args);
  assert.equal(readdirSync(cache).length, 1);
  const entry = join(cache, readdirSync(cache)[0]);
  assert.doesNotMatch(first + readFileSync(entry, 'utf8'), /PRIVATE_/);
  sql(file, "INSERT INTO item VALUES ('PRIVATE_ROW');");
  api(String.raw`
from pathlib import Path
def on_miss(*args):
    raise AssertionError("data-only change invalidated a DDL cache")
si._sqlite_group = on_miss
result = si.analyze_schema(Path(sys.argv[1]), orm=sys.argv[2], jobs=1, cache=Path(sys.argv[3]))
assert result["stats"]["linkedColumns"] == 1
`, file, models, cache);
  writeFileSync(entry, 'malformed cache');
  assert.equal(run(...args, '--jobs', '1', '--output', output), '');
  assert.equal(readFileSync(output, 'utf8'), first);
  assert.doesNotMatch(readFileSync(entry, 'utf8'), /malformed cache/);
  setModel(80);
  const changed = JSON.parse(run(...args));
  assert.equal(changed.tables.item.columns.name.modelFields[0].max, 80);
  assert.equal(readdirSync(cache).length, 2);
  sql(file, 'ALTER TABLE item ADD COLUMN qty INTEGER;');
  const next = JSON.parse(run(...args));
  assert.equal(next.stats.columns, 2);
  assert.notEqual(next.schemaHash, changed.schemaHash);
  assert.equal(readdirSync(cache).length, 3);
  assert.match(reject(...args, '--output', file), /覆盖/);
  assert.match(reject(...args, '--output', models), /覆盖/);
  for (const jobs of ['0', '33']) assert.match(reject(file, '--jobs', jobs), /1 到 32/);
});
