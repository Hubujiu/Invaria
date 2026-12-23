import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { ensure, digest, hash } from './util.mjs'
import { requiresReviewer } from './approval.mjs'

const layers = ['lang_facts','framework_facts','linked_facts']
const tables = [...layers,'settings_facts']
const models = { facts:'l2_facts', model:'l1_models', projection:'l3_cache' }
const schema = [
  'CREATE TABLE generations(gen_id INTEGER PRIMARY KEY, snapshot_sha TEXT, plugins_sha TEXT, policy_sha TEXT, resolutions_sha TEXT, facts_sha TEXT, roots TEXT, committed_at TEXT)',
  'CREATE TABLE plugins(plugin_id TEXT PRIMARY KEY, record TEXT NOT NULL)',
  'CREATE TABLE policy_state(id INTEGER PRIMARY KEY CHECK(id=1), policy_json TEXT NOT NULL)',
  'CREATE TABLE files(file_path TEXT PRIMARY KEY, content_sha TEXT NOT NULL, content TEXT NOT NULL)',
  'CREATE TABLE file_deps(variant TEXT, from_file TEXT, to_file TEXT, PRIMARY KEY(variant,from_file,to_file)) WITHOUT ROWID',
  'CREATE TABLE link_index(variant TEXT, plugin_id TEXT, link_key TEXT, role TEXT, file_path TEXT, PRIMARY KEY(variant,plugin_id,link_key,role,file_path)) WITHOUT ROWID',
  ...layers.map(t => 'CREATE TABLE ' + t + '(variant TEXT, plugin_id TEXT, item TEXT, input_sha TEXT, exports_sha TEXT, payload_json TEXT, PRIMARY KEY(variant,plugin_id,item)) WITHOUT ROWID'),
  'CREATE TABLE resolutions(uncertainty_id TEXT PRIMARY KEY, record TEXT NOT NULL)',
  'CREATE TABLE resolution_history(seq INTEGER PRIMARY KEY, uncertainty_id TEXT, gen_id INTEGER, record TEXT NOT NULL)',
  'CREATE INDEX history_id ON resolution_history(uncertainty_id,seq)',
  ...Object.values(models).map(t => 'CREATE TABLE ' + t + '(variant TEXT PRIMARY KEY, gen_id INTEGER, payload_json TEXT NOT NULL)'),
  'PRAGMA user_version=3'
].join(';\n')

// Additive migration for existing v3 stores. Older read-only stores keep
// working without opening a writer or creating a partial migration.
const extensions = `
  CREATE TABLE IF NOT EXISTS settings_facts(variant TEXT,plugin_id TEXT,item TEXT,input_sha TEXT,
    exports_sha TEXT,payload_json TEXT,PRIMARY KEY(variant,plugin_id,item)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS durability(variant TEXT PRIMARY KEY,high TEXT NOT NULL,medium TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS query_reads(
    variant TEXT,stage TEXT,plugin_id TEXT,item TEXT,kind TEXT,input_key TEXT,durability TEXT NOT NULL,
    PRIMARY KEY(variant,stage,plugin_id,item,kind,input_key)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS reverse_reads ON query_reads(variant,kind,input_key,stage);
  CREATE TABLE IF NOT EXISTS analysis_state(id INTEGER PRIMARY KEY CHECK(id=1), profile TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS bindings_state(id INTEGER PRIMARY KEY CHECK(id=1), content TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS analysis_receipts(
    uncertainty_id TEXT PRIMARY KEY, variant TEXT NOT NULL, record TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS analysis_receipt_versions(
    uncertainty_id TEXT PRIMARY KEY, revision INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS bump_receipt_version AFTER INSERT ON analysis_receipts
    BEGIN
      INSERT INTO analysis_receipt_versions VALUES(NEW.uncertainty_id,1)
        ON CONFLICT(uncertainty_id) DO UPDATE SET revision=revision+1;
    END;
  CREATE TABLE IF NOT EXISTS op_log(
    seq INTEGER PRIMARY KEY, command_id INTEGER NOT NULL, gen_id INTEGER NOT NULL,
    command TEXT NOT NULL, op_id TEXT NOT NULL, actor TEXT NOT NULL, input TEXT NOT NULL,
    before_sha TEXT NOT NULL, after_sha TEXT NOT NULL, recorded_at TEXT NOT NULL,
    inverse TEXT, undo_of INTEGER UNIQUE
  );
  CREATE INDEX IF NOT EXISTS log_command ON op_log(command_id,seq);
  CREATE TRIGGER IF NOT EXISTS immutable_replace BEFORE INSERT ON op_log
    WHEN EXISTS(SELECT 1 FROM op_log WHERE seq=NEW.seq OR undo_of=NEW.undo_of)
    BEGIN SELECT RAISE(ABORT,'Append-only operation log'); END;
  CREATE TRIGGER IF NOT EXISTS immutable_update BEFORE UPDATE ON op_log
    BEGIN SELECT RAISE(ABORT,'Append-only operation log'); END;
  CREATE TRIGGER IF NOT EXISTS immutable_delete BEFORE DELETE ON op_log
    BEGIN SELECT RAISE(ABORT,'Append-only operation log'); END;
`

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
  let db = new DatabaseSync(fresh ? ':memory:' : file, { readOnly: !write && exists })
  try {
    db.exec('PRAGMA busy_timeout = 10000; PRAGMA trusted_schema = OFF')
    if (write) db.exec('PRAGMA journal_mode=WAL')
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    const version = db.prepare('PRAGMA user_version').get().user_version
    if (!version) {
      // SQLite can leave an empty version-zero file after the first writer
      // rolls back. A concurrent reader can also see this empty snapshot
      // while the first writer is still working. Never unlink a live WAL.
      ensure(!db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get(),
        'STATE_VERSION','Unsupported nonempty state schema 0')
      if (!write && !fresh) {
        db.close()
        db = new DatabaseSync(':memory:')
        db.exec('PRAGMA trusted_schema = OFF; BEGIN')
      }
      db.exec(schema)
    } else ensure(version === 3, 'STATE_VERSION', 'Unsupported state schema ' + version)
    if (write || !version) db.exec(extensions)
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
  const exists = name => !!sql('SELECT 1 FROM sqlite_schema WHERE type=? AND name=?').get('table',name)
  const read = Object.freeze({
    profile:() => JSON.parse(sql('SELECT profile FROM analysis_state').get()?.profile ?? '{}'),
    bindingsText:() => exists('bindings_state') ? sql('SELECT content FROM bindings_state').get()?.content ?? null : null,
    // v3 receipts before this extension start at revision zero. INSERT OR
    // REPLACE increments even for an identical opinion or an A → B → A retry.
    reviewVersion(id) {
      if (!exists('analysis_receipt_versions')) return 0
      return sql('SELECT revision FROM analysis_receipt_versions WHERE uncertainty_id=?').get(id)?.revision ?? 0
    },
    reviewInputs(citations=false) {
      if (!exists('analysis_receipts')) return new Map()
      return new Map(sql(`SELECT uncertainty_id,record->>'status' AS status,
          record->>'published' AS published,record->>'inputDigest' AS inputDigest,
          record->>'basisDigest' AS basisDigest,record->>'declarationDigest' AS declarationDigest
          ${citations ? ",record->'$.proposal.evidence' AS proposal,record->'$.review.evidence' AS review" : ''}
          FROM analysis_receipts`).all().map(row=>{
        if (citations) for (const key of ['proposal','review']) {
          if (row[key]) row[key]={evidence:JSON.parse(row[key])}
        }
        return [row.uncertainty_id,row]
      }))
    },
    reviews({id=null,variant=null,limit=12,offset=0}) {
      if (!exists('analysis_receipts')) return {offset,total:0,items:[]}
      const where = ' WHERE (? IS NULL OR uncertainty_id=?) AND (? IS NULL OR variant=?)'
      const args = [id,id,variant,variant]
      const total = sql('SELECT count(*) AS n FROM analysis_receipts'+where).get(...args).n
      const rows = sql('SELECT record FROM analysis_receipts'+where+' ORDER BY uncertainty_id LIMIT ? OFFSET ?')
        .all(...args,limit,offset)
      return {offset,total,items:rows.map(row=>JSON.parse(row.record)),...(offset+limit<total && {nextOffset:offset+limit})}
    },
    lexical(variant,file) {
      const row = sql("SELECT json_extract(payload_json,'$.ir.syntax.dependencies') AS deps FROM lang_facts WHERE variant=? AND item=?").get(variant,file)
      return row?.deps ? JSON.parse(row.deps) : undefined
    },
    operations({limit=12,offset=0}) {
      if (!exists('op_log')) return {items:[],offset,total:0}
      const total = sql('SELECT count(DISTINCT command_id) AS n FROM op_log').get().n
      const rows = sql(`SELECT l.seq,l.command_id,l.gen_id,l.command,l.actor,l.input,l.recorded_at,l.op_id,
        l.before_sha,l.after_sha,l.undo_of,l.inverse IS NOT NULL AS reversible,u.command_id AS undone_by
        FROM op_log l LEFT JOIN op_log u ON u.undo_of=l.command_id
        WHERE l.command_id IN (SELECT DISTINCT command_id FROM op_log ORDER BY command_id DESC LIMIT ? OFFSET ?)
        ORDER BY l.command_id DESC, l.seq`).all(limit,offset)
      const items = []
      for (const row of rows) {
        if (items.at(-1)?.id!==row.command_id) items.push({
          id:row.command_id,command:row.command,generationId:row.gen_id,actor:row.actor,
          input:JSON.parse(row.input),recordedAt:row.recorded_at,beforeSha:row.before_sha,
          reversible:!!row.reversible,...(row.undone_by && {undoneBy:row.undone_by}),
          ...(row.undo_of && {undoOf:row.undo_of}),steps:[]
        })
        const item = items.at(-1)
        item.afterSha = row.after_sha
        item.steps.push({seq:row.seq,opId:row.op_id,beforeSha:row.before_sha,afterSha:row.after_sha})
      }
      return {items,total,offset,...(offset+items.length<total && {nextOffset:offset+items.length})}
    },
    latest,
    // Only per-build inputs enter this relation. In particular PR sides and
    // uncommitted overlays never consult the last generation's graph. UNION
    // (distinct) bounds recursion even when the call graph contains cycles.
    upstream(calls,seeds) {
      if (!seeds.length) return []
      return sql(`WITH RECURSIVE
        edges(callee,caller) AS MATERIALIZED (
          SELECT value->>0,value->>1 FROM json_each(?)
        ),
        reachable(symbol,entity) AS (
          SELECT value->>0,value->>1 FROM json_each(?)
          UNION
          SELECT caller,entity FROM reachable JOIN edges ON callee=symbol
        )
        SELECT symbol,entity FROM reachable ORDER BY symbol,entity`)
        .all(JSON.stringify(calls.map(c=>[c.to,c.from])),JSON.stringify(seeds))
    },
    plugins:() => records('plugins','plugin_id'),
    policy:() => JSON.parse(sql('SELECT policy_json FROM policy_state').get()?.policy_json ?? 'null'),
    resolutions:() => records('resolutions','uncertainty_id'),
    archivedPrior(id) {
      const [last,prior] = sql('SELECT record FROM resolution_history WHERE uncertainty_id=? ORDER BY seq DESC LIMIT 2')
        .all(id).map(r=>JSON.parse(r.record))
      if (last?.status==='archived' && !last.undoOf) return prior
    },
    history:id => sql('SELECT gen_id,record FROM resolution_history WHERE uncertainty_id=? ORDER BY seq').all(id)
      .map(r => ({ ...JSON.parse(r.record), generationId:r.gen_id })),
    files:() => new Map(sql('SELECT file_path,content_sha FROM files ORDER BY file_path').all().map(r => [r.file_path,r.content_sha])),
    source:file => sql('SELECT content FROM files WHERE file_path=?').get(file)?.content,
    sources:() => Object.fromEntries(sql('SELECT * FROM files ORDER BY file_path').all().map(r => [r.file_path,r.content])),
    readersOf:(variant,stage,plugin,kind,name) => sql(`SELECT item FROM query_reads
      WHERE variant=? AND stage=? AND plugin_id=? AND kind=? AND input_key=?`).all(variant,stage,plugin,kind,name),
    affected:(variant,stage,kind,keys) => sql(`SELECT DISTINCT item FROM json_each(?) AS changed
      CROSS JOIN query_reads AS q INDEXED BY reverse_reads ON q.input_key=changed.value
      WHERE q.variant=? AND q.stage=? AND q.kind=?`).all(JSON.stringify(keys),variant,stage,kind).map(r=>r.item),
    readers:(variant,stage) => sql('SELECT item,kind,input_key,durability,plugin_id FROM query_reads WHERE variant=? AND stage=?').all(variant,stage),
    durability:variant => sql('SELECT high,medium FROM durability WHERE variant=?').get(variant),
    // Same order as capture, which hashes [default, ...sorted variants].
    variants:() => sql("SELECT variant FROM l3_cache ORDER BY variant='default' DESC, variant").all().map(r => r.variant),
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
    const forget = sql('DELETE FROM query_reads WHERE variant=? AND stage=? AND plugin_id=? AND item=?')
    const remember = sql('INSERT OR IGNORE INTO query_reads VALUES(?,?,?,?,?,?,?)')
    for (const { plugin, item, inputSha, exportsSha, payload, deleted, index, reads } of rows) {
      forget.run(variant,table,plugin,item)
      if (dependencies) sql('DELETE FROM file_deps WHERE variant=? AND from_file=?').run(variant,item)
      if (links) sql('DELETE FROM link_index WHERE variant=? AND plugin_id=? AND link_key=?').run(variant,plugin,item)
      if (deleted) { remove.run(variant,plugin,item); continue }
      upsert.run(variant,plugin,item,inputSha,exportsSha ?? null,JSON.stringify(payload))
      for (const {kind,name,durability} of reads) remember.run(variant,table,plugin,item,kind,name,durability)
      if (dependencies) for (const dep of payload.ir.dependencies ?? [])
        sql('INSERT OR IGNORE INTO file_deps VALUES(?,?,?)').run(variant,item,dep)
      if (links) for (const [role, file] of index)
        sql('INSERT OR IGNORE INTO link_index VALUES(?,?,?,?,?)').run(variant,plugin,item,role,file)
    }
  }

  let undoOf
  const write = Object.freeze({ ...read, checkpoint,
    undo({id,generationId},actor) {
      ensure(generationId===undefined || generationId===latest().generationId,
        'GENERATION_CHANGED','The inspected generation has changed')
      const row = sql(`SELECT command_id, command, actor, inverse FROM op_log l
        WHERE inverse IS NOT NULL AND NOT EXISTS (SELECT 1 FROM op_log u WHERE u.undo_of=l.command_id)
        ORDER BY seq DESC LIMIT 1`).get()
      ensure(row,'NOTHING_TO_UNDO','No reversible change')
      ensure(!id || id===row.command_id,'HISTORY_CHANGED','Undo the latest outstanding change first')
      ensure(actor!=='ai' || row.actor==='ai','HUMAN_REQUIRED','A human must undo a human change')
      const inverse = JSON.parse(row.inverse)
      if (actor==='ai' && inverse.resolutions?.length) {
        const active = new Map(read.resolutions().map(r=>[r.uncertaintyId,r]))
        for (const {id} of inverse.resolutions)
          ensure(!requiresReviewer(active.get(id) ?? read.archivedPrior(id)),'HUMAN_REQUIRED','A human must undo the hold on '+id)
      }
      if ('policy' in inverse) write.setPolicy(inverse.policy)
      let retired, unregistered
      if (inverse.plugin) {
        const {id,before} = inverse.plugin
        const current = read.plugins().find(p=>p.id===id)
        if (!before?.enabled) retired = current?.source
        if (!before && current && !current.builtin)
          unregistered = {id,optionsKey:current.manifest.optionsKey ?? id}
        write.plugin(id,before)
      }
      for (const {id,before} of inverse.resolutions ?? []) {
        if (before) write.resolution(before,row.command_id)
        else {
          const current = read.resolutions().find(r=>r.uncertaintyId===id)
          if (current) write.resolution({...current,status:'archived',previousStatus:current.status,undoOf:row.command_id})
        }
      }
      undoOf = row.command_id
      return {undoOf,command:row.command,rebuild:!!inverse.plugin,
        ...(retired && {retired}),...(unregistered && {unregistered})}
    },
    plugin(id, record) {
      if (record) sql('INSERT OR REPLACE INTO plugins VALUES(?,?)').run(id,JSON.stringify(record))
      else sql('DELETE FROM plugins WHERE plugin_id=?').run(id)
    },
    setPolicy(value) {
      if (value===null) sql('DELETE FROM policy_state').run()
      else sql('INSERT OR REPLACE INTO policy_state VALUES(1,?)').run(JSON.stringify(value))
    },
    resolution(row,undoOf) {
      const id = row.uncertaintyId, encoded = JSON.stringify(row)
      if (row.status === 'archived') sql('DELETE FROM resolutions WHERE uncertainty_id=?').run(id)
      else sql('INSERT OR REPLACE INTO resolutions VALUES(?,?)').run(id, encoded)
      sql('INSERT INTO resolution_history(uncertainty_id,gen_id,record) VALUES(?,?,?)').run(id,latest().generationId + 1,
        undoOf ? JSON.stringify({...row,undoOf}) : encoded)
    },
    receipt(row) {
      sql('INSERT OR REPLACE INTO analysis_receipts VALUES(?,?,?)').run(row.id,row.variant,JSON.stringify(row))
    },
    saveDurability(variant,{high,medium}) {
      sql('INSERT OR REPLACE INTO durability VALUES(?,?,?)').run(variant,high,medium)
    },
    saveFiles({ sources, hashes, profile, bindingsText }, { changed, removed }) {
      sql('INSERT OR REPLACE INTO analysis_state VALUES(1,?)').run(JSON.stringify(profile ?? {}))
      if (bindingsText == null) sql('DELETE FROM bindings_state').run()
      else sql('INSERT OR REPLACE INTO bindings_state VALUES(1,?)').run(bindingsText)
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
        for (const t of [...tables,...Object.values(models),'file_deps','link_index','query_reads','durability'])
          sql('DELETE FROM ' + t + ' WHERE variant=?').run(variant)
      for (const build of builds) for (const [kind,t] of Object.entries(models)) {
        if (kind === 'facts' && !build.facts) continue // policy and resolution changes never touch L2
        sql('INSERT OR REPLACE INTO ' + t + ' VALUES(?,?,?)').run(build.variant,next,JSON.stringify(build[kind]))
      }
      // A temporary branch switch or a disabled variant can remove and
      // restore the same ID. Retain its last review, including objections
      // that must still block an older draft or decision archive.
      return latest()
    }
  })
  // The caller's input is the public command request. Do not serialize
  // intermediate IR, source text, executable hooks or entire old generations.
  function audit(command,actor,input) {
    const state = () => ({head:latest(),policy:read.policy(),plugins:read.plugins(),resolutions:read.resolutions()})
    const before = state(), steps = [], expired = new Set()
    let decisionsBeforeImport
    // Records are selected in key order. Preserve order inside them too:
    // swapping two path patterns can change which declaration gets bound.
    const stamp = snapshot=>hash(JSON.stringify(snapshot))
    let previous = stamp(before)
    return {
      step(id,work) {
        const current = state()
        // bindings import first synchronizes the sources. Undo may withdraw
        // its approvals, but must never undo automatic expiry or archival.
        if (command==='bindings import' && id==='uncertainty.revalidateStale')
          decisionsBeforeImport = current.resolutions
        // A policy or another reviewed edge can invalidate an older AI
        // decision. Keep the expiry in history, never in the inverse of
        // the unrelated command that exposed the protected path.
        if (id==='generation.commit')
          for (const row of work.expiredApprovals ?? []) expired.add(row.uncertaintyId)
        // L2 can already have replaced files in this transaction before
        // generation.commit publishes the corresponding generation.
        if (id==='l2.commitFacts' || id==='uncertainty.revalidateStale') {
          current.snapshotSha = work.snapshotSha
          current.factsSha = work.factsSha
        }
        const after = stamp(current)
        steps.push({id,before:previous,after})
        previous = after
      },
      finish() {
        if (!steps.length) return
        const after = state()
        const inverse = {}
        if (command!=='undo') {
          if (JSON.stringify(before.policy)!==JSON.stringify(after.policy)) inverse.policy = before.policy
          if (command.startsWith('plugin ')) {
            const plugins = changes(before.plugins,after.plugins,'id')
            if (plugins.length) inverse.plugin = plugins[0]
          }
          if (command.startsWith('uncertainty ') || command==='bindings import' || command==='resolutions import' || inverse.plugin) {
            const decisions = changes(decisionsBeforeImport ?? before.resolutions,after.resolutions,'uncertaintyId')
              .filter(({id})=>!expired.has(id))
            if (decisions.length) inverse.resolutions = decisions
          }
        }
        const id = sql('SELECT coalesce(max(command_id),0)+1 AS next FROM op_log').get().next
        const timestamp = new Date().toISOString()
        const insert = sql(`INSERT INTO op_log(command_id,gen_id,command,op_id,actor,input,
          before_sha,after_sha,recorded_at,inverse,undo_of) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        for (const [i,step] of steps.entries()) insert.run(id,after.head.generationId,command,step.id,actor,
          JSON.stringify(input),step.before,step.after,timestamp,
          i===0 && Object.keys(inverse).length ? JSON.stringify(inverse) : null,i===0 ? undoOf ?? null : null)
      }
    }
  }
  return { read, write, audit }
}

function changes(before,after,key) {
  const prior = new Map(before.map(r=>[r[key],r])), next = new Map(after.map(r=>[r[key],r]))
  const out = []
  for (const id of new Set([...prior.keys(),...next.keys()])) {
    if (JSON.stringify(prior.get(id))!==JSON.stringify(next.get(id))) out.push({id,before:prior.get(id) ?? null})
  }
  return out
}

// One connection per command. Serialise writers in-process without blocking the
// event loop while an earlier async plugin still owns the write transaction.
const writers = new Map()
export async function transaction(root, mode, task) {
  root = fs.realpathSync(root)
  async function run() {
    const db = connect(root, mode === 'write')
    try {
      const { read, write, audit } = handles(db,root)
      const value = await task({ root, read, ...(mode === 'write' && { write,audit }) })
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
