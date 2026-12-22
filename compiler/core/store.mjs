import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { ensure, digest } from './util.mjs'

const tables = ['lang_facts','framework_facts','linked_facts']
const models = { facts:'l2_facts', model:'l1_models', projection:'l3_cache' }
const schema = [
  'CREATE TABLE generations(gen_id INTEGER PRIMARY KEY, snapshot_sha TEXT, plugins_sha TEXT, policy_sha TEXT, resolutions_sha TEXT, facts_sha TEXT, roots TEXT, committed_at TEXT)',
  'CREATE TABLE plugins(plugin_id TEXT PRIMARY KEY, record TEXT NOT NULL)',
  'CREATE TABLE policy_state(id INTEGER PRIMARY KEY CHECK(id=1), policy_json TEXT NOT NULL)',
  'CREATE TABLE files(file_path TEXT PRIMARY KEY, content_sha TEXT NOT NULL, content TEXT NOT NULL)',
  'CREATE TABLE file_deps(variant TEXT, from_file TEXT, to_file TEXT, PRIMARY KEY(variant,from_file,to_file)) WITHOUT ROWID',
  'CREATE TABLE link_index(variant TEXT, plugin_id TEXT, link_key TEXT, role TEXT, file_path TEXT, PRIMARY KEY(variant,plugin_id,link_key,role,file_path)) WITHOUT ROWID',
  ...tables.map(t => 'CREATE TABLE ' + t + '(variant TEXT, plugin_id TEXT, item TEXT, input_sha TEXT, exports_sha TEXT, payload_json TEXT, PRIMARY KEY(variant,plugin_id,item)) WITHOUT ROWID'),
  'CREATE TABLE resolutions(uncertainty_id TEXT PRIMARY KEY, record TEXT NOT NULL)',
  'CREATE TABLE resolution_history(seq INTEGER PRIMARY KEY, uncertainty_id TEXT, gen_id INTEGER, record TEXT NOT NULL)',
  'CREATE INDEX history_id ON resolution_history(uncertainty_id,seq)',
  ...Object.values(models).map(t => 'CREATE TABLE ' + t + '(variant TEXT PRIMARY KEY, gen_id INTEGER, payload_json TEXT NOT NULL)'),
  'PRAGMA user_version=3'
].join(';\n')

function connect(root, write) {
  const dir = path.join(root, '.invaria'), file = path.join(dir, 'state.sqlite')
  const stat = name=>fs.lstatSync(name,{throwIfNoEntry:false})
  const folder = stat(dir)
  ensure(!folder || folder.isDirectory(),'INVALID_STATE','Invalid state directory')
  if (!folder && write) fs.mkdirSync(dir,{recursive:true,mode:0o700})
  const exists = !!stat(file)
  for (const suffix of ['','-wal','-shm','-journal']) {
    const entry = stat(file+suffix)
    ensure(!entry || entry.isFile() && entry.nlink===1,'INVALID_STATE','Expected a private regular state file')
  }
  const fresh = !write && !exists
  const db = new DatabaseSync(fresh ? ':memory:' : file, { readOnly: !write && exists })
  try {
    db.exec('PRAGMA busy_timeout = 10000; PRAGMA trusted_schema = OFF')
    if (write) db.exec('PRAGMA journal_mode=WAL')
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    const version = db.prepare('PRAGMA user_version').get().user_version
    if (!version && (write || fresh)) db.exec(schema)
    else ensure(version === 3, 'STATE_VERSION', 'Unsupported state schema ' + version)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

// Navigation hot path for a persistent reader. At most one parsed projection
// is retained. The cache key comes from INSIDE this reader's WAL transaction.
let hot
function handles(db, root) {
  const statements = new Map()
  const sql = text => {
    if (!statements.has(text)) statements.set(text, db.prepare(text))
    return statements.get(text)
  }
  const records = (table, key) => sql('SELECT record FROM ' + table + ' ORDER BY ' + key).all().map(r => JSON.parse(r.record))
  function latest() {
    const row = sql('SELECT * FROM generations ORDER BY gen_id DESC LIMIT 1').get()
    if (!row) return { generationId:0 }
    return { generationId:row.gen_id, snapshotSha:row.snapshot_sha, factsSha:row.facts_sha,
      pluginsSha:row.plugins_sha, policySha:row.policy_sha, resolutionsSha:row.resolutions_sha,
      roots:JSON.parse(row.roots), committedAt:row.committed_at }
  }
  const read = Object.freeze({
    latest,
    plugins:() => records('plugins','plugin_id'),
    policy:() => JSON.parse(sql('SELECT policy_json FROM policy_state').get()?.policy_json ?? 'null'),
    resolutions:() => records('resolutions','uncertainty_id'),
    history:id => sql('SELECT gen_id,record FROM resolution_history WHERE uncertainty_id=? ORDER BY seq').all(id)
      .map(r => ({ ...JSON.parse(r.record), generationId:r.gen_id })),
    files:() => new Map(sql('SELECT file_path,content_sha FROM files ORDER BY file_path').all().map(r => [r.file_path,r.content_sha])),
    source:file => sql('SELECT content FROM files WHERE file_path=?').get(file)?.content,
    sources:() => Object.fromEntries(sql('SELECT * FROM files ORDER BY file_path').all().map(r => [r.file_path,r.content])),
    dependencies:variant => sql('SELECT from_file,to_file FROM file_deps WHERE variant=?').all(variant),
    variants:() => sql('SELECT variant FROM l3_cache ORDER BY variant').all().map(r => r.variant),
    view(kind, variant = 'default') {
      ensure(Object.hasOwn(models,kind), 'UNKNOWN_VIEW', kind)
      const row = sql('SELECT payload_json FROM ' + models[kind] + ' WHERE variant=?').get(variant)
      ensure(row, 'NO_GENERATION','No committed ' + variant + ' build. Run sync first.')
      return JSON.parse(row.payload_json)
    },
    navigation(variant='default') {
      const key = JSON.stringify([root,variant,latest()])
      if (hot?.key !== key) hot = {key,projection:read.view('projection',variant)}
      return hot.projection
    },
    cache(table, variant) {
      ensure(tables.includes(table), 'UNKNOWN_TABLE', table)
      return sql('SELECT * FROM ' + table + ' WHERE variant=?').all(variant)
    }
  })

  function checkpoint(table, variant, rows) {
    ensure(tables.includes(table), 'UNKNOWN_TABLE', table)
    const upsert = sql('INSERT OR REPLACE INTO ' + table + ' VALUES(?,?,?,?,?,?)')
    const remove = sql('DELETE FROM ' + table + ' WHERE variant=? AND plugin_id=? AND item=?')
    const dependencies = table === 'lang_facts', links = table === 'linked_facts'
    for (const { plugin, item, inputSha, exportsSha, payload, deleted, index } of rows) {
      if (dependencies) sql('DELETE FROM file_deps WHERE variant=? AND from_file=?').run(variant,item)
      if (links) sql('DELETE FROM link_index WHERE variant=? AND plugin_id=? AND link_key=?').run(variant,plugin,item)
      if (deleted) { remove.run(variant,plugin,item); continue }
      upsert.run(variant,plugin,item,inputSha,exportsSha ?? null,JSON.stringify(payload))
      if (dependencies) for (const dep of payload.ir.dependencies ?? [])
        sql('INSERT OR IGNORE INTO file_deps VALUES(?,?,?)').run(variant,item,dep)
      if (links) for (const [role, file] of index)
        sql('INSERT OR IGNORE INTO link_index VALUES(?,?,?,?,?)').run(variant,plugin,item,role,file)
    }
  }

  const write = Object.freeze({ ...read, checkpoint,
    plugin(id, record) {
      if (record) sql('INSERT OR REPLACE INTO plugins VALUES(?,?)').run(id,JSON.stringify(record))
      else sql('DELETE FROM plugins WHERE plugin_id=?').run(id)
    },
    setPolicy(value) { sql('INSERT OR REPLACE INTO policy_state VALUES(1,?)').run(JSON.stringify(value)) },
    resolution(row) {
      const id = row.uncertaintyId, encoded = JSON.stringify(row)
      if (row.status === 'archived') sql('DELETE FROM resolutions WHERE uncertainty_id=?').run(id)
      else sql('INSERT OR REPLACE INTO resolutions VALUES(?,?)').run(id, encoded)
      sql('INSERT INTO resolution_history(uncertainty_id,gen_id,record) VALUES(?,?,?)').run(id,latest().generationId + 1,encoded)
    },
    saveFiles({ sources, hashes }, { changed, removed }) {
      for (const file of removed) sql('DELETE FROM files WHERE file_path=?').run(file)
      for (const file of changed)
        sql('INSERT OR REPLACE INTO files VALUES(?,?,?)').run(file,hashes[file],sources[file])
    },
    commitGeneration({ snapshotSha, pluginsSha, roots, factsSha, builds }) {
      const next = latest().generationId + 1
      const policySha = digest(read.policy()), resolutionsSha = digest(read.resolutions())
      sql('INSERT INTO generations VALUES(?,?,?,?,?,?,?,?)').run(next,snapshotSha,pluginsSha,policySha,
        resolutionsSha,factsSha,JSON.stringify(roots),new Date().toISOString())
      // Only the current derived views are addressable. Readers retain their
      // preceding WAL snapshot until their own transaction finishes.
      for (const variant of read.variants()) if (!builds.some(b => b.variant === variant))
        for (const t of [...tables,...Object.values(models),'file_deps','link_index'])
          sql('DELETE FROM ' + t + ' WHERE variant=?').run(variant)
      for (const build of builds) for (const [kind,t] of Object.entries(models)) {
        if (kind === 'facts' && !build.facts) continue // policy and resolution changes never touch L2
        sql('INSERT OR REPLACE INTO ' + t + ' VALUES(?,?,?)').run(build.variant,next,JSON.stringify(build[kind]))
      }
      return latest()
    }
  })
  return { read, write }
}

// One connection per command. Serialise writers in-process without blocking the
// event loop while an earlier async plugin still owns the write transaction.
const writers = new Map()
export async function transaction(root, mode, task) {
  root = fs.realpathSync(root)
  async function run() {
    const db = connect(root, mode === 'write')
    try {
      const { read, write } = handles(db,root)
      const value = await task({ root, read, ...(mode === 'write' && { write }) })
      db.exec('COMMIT')
      return value
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    } finally { db.close() }
  }
  if (mode === 'read') return run()
  ensure(mode === 'write','INVALID_MODE', mode)
  const result = (writers.get(root) ?? Promise.resolve()).then(run, run)
  writers.set(root,result)
  try { return await result }
  finally { if (writers.get(root) === result) writers.delete(root) }
}
